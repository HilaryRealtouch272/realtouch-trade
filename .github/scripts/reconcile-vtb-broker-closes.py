"""Apply verified real-account exits before the scanner loads its ledgers."""
import argparse
import json
from datetime import datetime, timezone
from pathlib import Path


def apply_closes(ledger, closes, main=False):
    if not ledger or not ledger.is_file() or not closes:
        return 0
    rows = json.loads(ledger.read_text(encoding="utf-8"))
    open_statuses = ("Open", "Tp1Hit", "Tp2Hit") if main else ("Open",)
    now = datetime.now(timezone.utc)
    changed = 0
    for row in rows:
        close = closes.get(row.get("EntryNotificationId" if main else "Id"))
        if (not main and row["Status"] not in open_statuses) or close is None or close["symbol"] != row["Symbol"]:
            continue
        exited = datetime.fromisoformat(close["closedAtUtc"].replace("Z", "+00:00"))
        entered_at = row["QualifiedAtUtc"] if main else (row.get("ConfirmedAtUtc") or row["EntryTimeUtc"])
        entered = datetime.fromisoformat(entered_at.replace("Z", "+00:00"))
        if not entered <= exited <= now:
            continue
        if main:
            if row.get("BrokerClosedAtUtc") == close["closedAtUtc"]:
                continue
            row["BrokerClosedAtUtc"] = close["closedAtUtc"]
        else:
            row.update(Status="Closed", ExitTimeUtc=close["closedAtUtc"], ExitReason="BrokerClosed",
                       Exit=None, R=None, OpenAlertPending=False, OutcomeAlertPending=False)
        changed += 1
    if changed:
        temp = ledger.with_suffix(".tmp")
        temp.write_text(json.dumps(rows, indent=2), encoding="utf-8")
        temp.replace(ledger)
    return changed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("vtb_ledger", type=Path)
    parser.add_argument("--main-ledger", type=Path)
    args = parser.parse_args()
    report = json.loads(args.snapshot.read_text(encoding="utf-8"))
    if report.get("version") != 1 or report.get("verifiedAccounts") != [224261755, 482184079]:
        raise ValueError("Both expected real accounts must be verified")
    vtb = apply_closes(args.vtb_ledger, report["closed"])
    main = apply_closes(args.main_ledger, report.get("mainClosed"), main=True)
    print(f"Reconciled broker-confirmed closes: {vtb} VTB, {main} MAIN.")


if __name__ == "__main__":
    main()
