from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from gate_beta import cfd_events, futures_events, publish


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


if __name__ == "__main__":
    unittest.main()
