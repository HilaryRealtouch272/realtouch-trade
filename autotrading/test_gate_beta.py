from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from gate_beta import cfd_events, cfd_fallback_events, futures_events, publish


class GateBetaTests(unittest.TestCase):
    def test_futures_uses_confirmed_fills_and_labels_close_quantity(self):
        client = Mock()
        client.request.return_value = [
            {"create_time": 99, "size": "1", "close_size": "0", "contract": "SOL_USDT",
             "price": "60", "id": 1, "order_id": 10},
            {"create_time": 101, "size": "-0.1", "close_size": "0.1", "contract": "SOL_USDT",
             "price": "61", "id": 2, "order_id": 20},
        ]
        event, = list(futures_events(client, 100))
        self.assertEqual("futures:SOL_USDT:2:close", event[0])
        self.assertIn("EXIT FILL", event[1])
        self.assertIn("0.1 contracts at 61", event[1])

    def test_cfd_uses_confirmed_position_and_close_history(self):
        client = Mock()
        client.request.side_effect = [
            {"data": {"list": []}},
            {"data": {"total_page": 1, "list": [
                {"time_create": "101", "time_close": "102", "volume": "0.02", "volume_closed": "0.02",
                 "position_id": 12, "symbol": "XAUUSD", "position_dir": "Long", "price_open": "3000",
                 "close_price": "3010", "realized_pnl": "9"},
            ]}},
        ]
        events = list(cfd_events(client, 100))
        self.assertEqual(2, len(events))
        self.assertIn("EXIT", events[0][1])
        self.assertIn("ENTRY FILL", events[1][1])

    def test_receipt_prevents_redelivery(self):
        with TemporaryDirectory() as directory:
            file = Path(directory) / "receipts.sqlite3"
            send = Mock(return_value=991)
            self.assertEqual(1, publish(file, [("trade", "message")], send))
            self.assertEqual(0, publish(file, [("trade", "message")], send))
            send.assert_called_once_with("message")

    def test_fallback_labels_only_matching_broker_fills(self):
        client = Mock()
        client.request.return_value = [{"create_time": 101, "size": "1", "close_size": "0", "contract": "SOL_USDT",
                                        "price": "59.50", "id": 1, "order_id": 10}]
        confirmed = {}
        matching = {("SOL_USDT", "10"): {"id": "main:sol", "target": "59.10"}}
        event, = list(futures_events(client, 100, matching, confirmed))
        self.assertEqual("futures:SOL_USDT:1:open", event[0])
        self.assertIn("FALLBACK EXECUTION", event[1])
        self.assertIn("59.10", event[1])
        self.assertEqual({"main:sol": 101}, confirmed)

    def test_cfd_acknowledgment_is_not_reported_as_a_fallback_fill(self):
        client = Mock()
        order = {"order_log_id": "12", "contract": "GBPUSD", "id": "main:gbp", "target": "1.27175"}
        response = {"data": {"log_id": 12, "symbol": "GBPUSD", "state": 1, "price": "1.27241", "order_id": 42}}
        client.request.return_value = response
        confirmed = {}
        self.assertEqual([], list(cfd_fallback_events(client, [order], confirmed, 100)))
        self.assertEqual({}, confirmed)
        response["data"]["state"] = 4
        event, = list(cfd_fallback_events(client, [order], confirmed, 101))
        self.assertEqual("cfd-fallback:12", event[0])
        self.assertIn("Fallback TP2 1.27175", event[1])
        self.assertEqual({"main:gbp": 101}, confirmed)


if __name__ == "__main__":
    unittest.main()
