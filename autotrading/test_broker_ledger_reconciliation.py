from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from report_real_manual_exits import confirmed_signal_closes


class BrokerLedgerReconciliationTests(unittest.TestCase):
    def test_broker_evidence_distinguishes_full_exits_from_partial_or_pending(self):
        def leg(identity, status, position, magic, timestamp=None):
            return (identity, "XAU/USD", status, position, None, magic, timestamp,
                    "Confirmed from broker deals; exit reason 4" if timestamp else "")

        rows = [leg("main:closed", "Closed", 1, 10, 120),
                leg("main:closed", "Closed", 2, 20, 130),
                leg("main:closed", "Cancelled", None, 30),
                leg("main:partial", "Closed", 3, 40, 130),
                leg("main:partial", "Open", 4, 50),
                leg("main:still-live", "Closed", 5, 60, 140),
                leg("main:pending-broker", "Closed", 7, 70, 140),
                leg("main:unproven", "Closed", 6, 80)]
        candidates, active = confirmed_signal_closes(
            rows, {4, 5}, {70}, datetime.fromtimestamp(100, timezone.utc))
        self.assertEqual({"main:closed"}, candidates.keys() - active)
        self.assertEqual("1970-01-01T00:02:10+00:00", candidates["main:closed"]["closedAtUtc"])
        self.assertEqual({"main:partial", "main:still-live", "main:pending-broker", "main:unproven"}, active)

    def test_scanner_reconciles_exact_main_signal_and_preserves_vtb_support(self):
        qualified = "2025-01-01T01:00:00Z"
        closed = "2025-01-01T02:00:00Z"
        main_row = {"Id": "unique-ledger-id", "EntryNotificationId": "matched", "QualifiedAtUtc": qualified,
                    "Status": "Tp1Hit", "Symbol": "XAU/USD", "RealizedR": None}
        rows = [main_row, dict(main_row, EntryNotificationId="newer", Status="Open"),
                dict(main_row, EntryNotificationId="already-finished", Status="Tp3Hit", RealizedR=3),
                dict(main_row, EntryNotificationId="wrong-market", Symbol="GBP/USD"),
                dict(main_row, EntryNotificationId="premature", QualifiedAtUtc="2025-01-01T03:00:00Z"),
                dict(main_row, Id="gate-ledger-id", EntryNotificationId="gate-alert")]
        report = {"version": 1, "verifiedAccounts": [224261755, 482184079],
                  "closed": {"vtb-row": {"symbol": "ETH/USDT", "closedAtUtc": closed}},
                  "mainClosed": {key: {"symbol": "XAU/USD", "closedAtUtc": closed}
                                 for key in ("matched", "already-finished", "wrong-market", "premature")},
                  "fallbackFills": [
                      {"signalId": "matched", "symbol": "XAU/USD", "venue": "Exness", "filledAtUtc": closed},
                      {"signalId": "gate-ledger-id", "symbol": "XAU/USD", "venue": "Gate", "filledAtUtc": closed},
                      {"signalId": "newer", "symbol": "GBP/USD", "venue": "Exness", "filledAtUtc": closed},
                  ]}
        script = Path(__file__).resolve().parents[1] / ".github/scripts/reconcile-vtb-broker-closes.py"
        with tempfile.TemporaryDirectory() as directory:
            snapshot, main, vtb = (Path(directory) / name for name in ("snapshot.json", "main.json", "vtb.json"))
            snapshot.write_text(json.dumps(report), encoding="utf-8")
            main.write_text(json.dumps(rows), encoding="utf-8")
            vtb.write_text(json.dumps([{"Id": "vtb-row", "Symbol": "ETH/USDT", "Status": "Open",
                                        "EntryTimeUtc": qualified}]), encoding="utf-8")
            command = [sys.executable, str(script), str(snapshot), str(vtb), "--main-ledger", str(main)]
            subprocess.run(command, check=True, capture_output=True)
            result = json.loads(main.read_text(encoding="utf-8"))
            self.assertEqual(dict(main_row, BrokerClosedAtUtc=closed, FallbackExecutionVenues=["Exness"]), result[0])
            self.assertEqual(dict(rows[2], BrokerClosedAtUtc=closed), result[2])
            self.assertEqual([rows[1], *rows[3:5]], [result[1], *result[3:5]])
            self.assertEqual(dict(rows[5], FallbackExecutionVenues=["Gate"]), result[5])
            self.assertEqual("BrokerClosed", json.loads(vtb.read_text(encoding="utf-8"))[0]["ExitReason"])
            retry = subprocess.run(command, check=True, capture_output=True, text=True)
            self.assertIn("0 VTB, 0 MAIN", retry.stdout)
            self.assertEqual(result, json.loads(main.read_text(encoding="utf-8")))


if __name__ == "__main__":
    unittest.main()
