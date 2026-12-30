from datetime import datetime, timedelta, timezone
from decimal import Decimal
import unittest
from unittest.mock import Mock

from gate_worker import GateError, plan, validate_intent


class GateWorkerTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 28, 12, tzinfo=timezone.utc)
        self.signal = {
            "id": "main:signal", "flow": "main", "symbol": "SOL/USDT", "side": "Short",
            "qualifiedAtUtc": self.now.isoformat(),
            "entryDeadlineUtc": (self.now + timedelta(minutes=5)).isoformat(),
            "closeByUtc": (self.now + timedelta(hours=1)).isoformat(),
            "notificationId": "telegram-entry", "telegramDeliveredAtUtc": self.now.isoformat(),
            "entry": 60, "stop": 62, "targets": [59, 58, 57], "riskMultiplier": 1,
        }
        self.config = {"maxEntryDriftBps": 25, "cfdSymbolSuffix": "",
                       "markets": {"SOL/USDT": {"size": "2"}, "XAU/USD": {"size": "0.01", "sizeStep": "0.01"}}}
        self.client = Mock()

    def test_rejects_signals_before_activation_or_after_entry_deadline(self):
        with self.assertRaises(GateError):
            validate_intent(self.signal, self.now, self.now + timedelta(seconds=1))
        with self.assertRaises(GateError):
            validate_intent(self.signal, self.now + timedelta(minutes=5), self.now)

    def test_futures_short_has_bounded_ioc_and_native_protection(self):
        self.client.request.side_effect = [
            {"order_price_round": "0.01", "order_size_min": "1", "order_size_max": "100"},
            {"bids": [{"p": "59.92"}]},
        ]
        path, body, fallback = plan(self.client, self.config, self.signal, self.now, self.now)
        self.assertFalse(fallback)
        self.assertEqual("/futures/usdt/orders", path)
        self.assertEqual(("SOL_USDT", "-2", "ioc", "59.85"),
                         (body["contract"], body["size"], body["tif"], body["price"]))
        self.assertEqual((Decimal(62), Decimal(58)),
                         (Decimal(body["tpsl_sl_trigger_price"]), Decimal(body["tpsl_tp_trigger_price"])))

    def test_main_perpetual_fallback_uses_current_quote_and_original_tp2_distance(self):
        self.signal.update(entry="59.705", stop="60.04802", targets=["59.362", "59.30", "52.87"])
        self.client.request.side_effect = [
            {"order_price_round": "0.01", "order_size_min": "1", "order_size_max": "100"},
            {"bids": [{"p": "59.50"}]},
        ]
        _, body, fallback = plan(self.client, self.config, self.signal, self.now, self.now)
        self.assertTrue(fallback)
        self.assertEqual(("59.50", "60.04", "59.10"),
                         (body["price"], body["tpsl_sl_trigger_price"], body["tpsl_tp_trigger_price"]))

    def test_main_cfd_fallback_uses_current_quote_if_original_tp2_already_crossed(self):
        self.signal.update(symbol="GBP/USD", entry="1.27375", stop="1.27441",
                           targets=["1.27309248", "1.27309", "1.2717"])
        self.config["markets"]["GBP/USD"] = self.config["markets"]["XAU/USD"]
        self.client.request.side_effect = [
            {"data": {"list": [{"symbol": "GBPUSD", "price_precision": 5,
                                "min_order_volume": "0.01", "max_order_volume": "10"}]}},
            {"data": {"status": "open", "bid_price": "1.27241"}},
        ]
        _, body, fallback = plan(self.client, self.config, self.signal, self.now, self.now)
        self.assertTrue(fallback)
        self.assertEqual(("1.27241", "1.27441", "1.27175"),
                         (body["price"], body["price_sl"], body["price_tp"]))
        self.signal["minimumRewardRisk"] = 2
        self.client.request.side_effect = [
            {"data": {"list": [{"symbol": "GBPUSD", "price_precision": 5,
                                "min_order_volume": "0.01", "max_order_volume": "10"}]}},
            {"data": {"status": "open", "bid_price": "1.27241"}},
        ]
        with self.assertRaisesRegex(GateError, "0.33R is below the 2R minimum"):
            plan(self.client, self.config, self.signal, self.now, self.now)

    def test_ledger_only_or_unconfirmed_entries_never_reach_order_planning(self):
        for change in (
            {"symbol": "WTI/USD"},
            {"symbol": "SPX/USD"},
            {"symbol": "CAKE/USDT"},
            {"notificationId": None},
            {"telegramDeliveredAtUtc": None},
            {"telegramDeliveredAtUtc": (self.now - timedelta(seconds=1)).isoformat()},
            {"telegramDeliveredAtUtc": (self.now + timedelta(seconds=1)).isoformat()},
        ):
            with self.subTest(change=change), self.assertRaises(GateError):
                plan(self.client, self.config, self.signal | change, self.now, self.now)
        self.client.request.assert_not_called()

    def test_cfd_short_uses_sell_side_and_attaches_stop_and_target(self):
        self.signal["symbol"] = "XAU/USD"
        self.client.request.side_effect = [
            {"data": {"list": [{"symbol": "XAUUSD", "price_precision": 2,
                                "min_order_volume": "0.01", "max_order_volume": "10"}]}},
            {"data": {"status": "open", "bid_price": "60.01"}},
        ]
        path, body, fallback = plan(self.client, self.config, self.signal, self.now, self.now)
        self.assertEqual("/tradfi/orders", path)
        self.client.request.assert_any_call("/tradfi/symbols/detail", {"symbols": "XAUUSD"}, private=True)
        self.assertEqual(("XAUUSD", 1, "0.01", "62.00", "58.00"),
                         (body["symbol"], body["side"], body["volume"], body["price_sl"], body["price_tp"]))

    def test_new_cfd_markets_accept_only_daily_and_weekly_main_signals(self):
        for symbol, contract in {"BRENT/USD": "XBRUSD", "XAG/USD": "XAGUSD",
                                 "WTI/USD": "XTIUSD", "SPX/USD": "US500"}.items():
            self.config["markets"][symbol] = {"size": "0.02", "sizeStep": "0.01", "sizePolicy": "minimum_or_fixed"}
            for timeframe in ("Daily", "Weekly"):
                with self.subTest(symbol=symbol, timeframe=timeframe):
                    signal = self.signal | {"symbol": symbol, "timeframe": timeframe}
                    self.client.request.side_effect = [
                        {"data": {"list": [{"symbol": contract, "price_precision": 2,
                                            "min_order_volume": "0.03", "max_order_volume": "10"}]}},
                        {"data": {"status": "open", "bid_price": "60.01"}},
                    ]
                    path, body, fallback = plan(self.client, self.config, signal, self.now, self.now)
                    self.assertEqual(("/tradfi/orders", contract, "0.03", "58.00"),
                                     (path, body["symbol"], body["volume"], body["price_tp"]))
            for change in ({"timeframe": "4H"}, {"timeframe": "Daily", "flow": "vtb"}):
                with self.subTest(symbol=symbol, change=change), self.assertRaisesRegex(GateError, "excluded"):
                    validate_intent(self.signal | {"symbol": symbol} | change, self.now, self.now)

    def test_futures_does_not_round_position_size_up_to_broker_minimum(self):
        self.config["markets"]["SOL/USDT"]["size"] = "0.9"
        self.client.request.side_effect = [
            {"order_price_round": "0.01", "order_size_min": "1", "order_size_max": "100"},
            {"bids": [{"p": "59.92"}]},
        ]
        with self.assertRaisesRegex(GateError, "size"):
            plan(self.client, self.config, self.signal, self.now, self.now)

    def test_explicit_size_policy_uses_the_fractional_futures_minimum(self):
        self.config["markets"]["SOL/USDT"] = {"size": "0.02", "sizePolicy": "minimum_or_fixed"}
        self.client.request.side_effect = [
            {"order_price_round": "0.01", "order_size_min": "0.1", "order_size_max": "100",
             "enable_decimal": True},
            {"bids": [{"p": "59.92"}]},
        ]
        _, body, fallback = plan(self.client, self.config, self.signal, self.now, self.now)
        self.assertEqual("-0.1", body["size"])

    def test_explicit_cfd_size_policy_keeps_requested_lots_and_honors_higher_minimum(self):
        self.signal.update(symbol="XAU/USD", flow="vtb", id="vtb:signal", targets=[58], riskMultiplier="0.5")
        self.config["markets"]["XAU/USD"] = {"size": "0.02", "sizeStep": "0.01",
                                            "sizePolicy": "minimum_or_fixed"}
        for minimum, expected in (("0.01", "0.02"), ("0.03", "0.03")):
            with self.subTest(minimum=minimum):
                self.client.request.side_effect = [
                    {"data": {"list": [{"symbol": "XAUUSD", "price_precision": 2,
                                        "min_order_volume": minimum, "max_order_volume": "10"}]}},
                    {"data": {"status": "open", "bid_price": "60.01"}},
                ]
                _, body, fallback = plan(self.client, self.config, self.signal, self.now, self.now)
                self.assertEqual(expected, body["volume"])


if __name__ == "__main__":
    unittest.main()
