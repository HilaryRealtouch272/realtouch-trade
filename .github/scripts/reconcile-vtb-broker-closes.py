"""Apply verified real-account exits to matching VTB strategy rows."""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path


snapshot, ledger = map(Path, sys.argv[1:])
report = json.loads(snapshot.read_text(encoding="utf-8"))
if report.get("version") != 1 or report.get("verifiedAccounts") != [224261755, 482184079]:
    raise ValueError("Both expected real accounts must be verified")
closes = report["closed"]
rows = json.loads(ledger.read_text(encoding="utf-8"))
changed = 0
for row in rows:
    close = closes.get(row["Id"])
    if row["Status"] != "Open" or close is None or close["symbol"] != row["Symbol"]:
        continue
    exited = datetime.fromisoformat(close["closedAtUtc"].replace("Z", "+00:00"))
    entered = datetime.fromisoformat((row.get("ConfirmedAtUtc") or row["EntryTimeUtc"]).replace("Z", "+00:00"))
    if not entered <= exited <= datetime.now(timezone.utc):
        continue
    row.update(Status="Closed", ExitTimeUtc=close["closedAtUtc"], ExitReason="BrokerClosed",
               Exit=None, R=None, OpenAlertPending=False, OutcomeAlertPending=False)
    changed += 1
if changed:
    temp = ledger.with_suffix(".tmp")
    temp.write_text(json.dumps(rows, indent=2), encoding="utf-8")
    temp.replace(ledger)
print(f"Reconciled {changed} broker-confirmed VTB closes.")
