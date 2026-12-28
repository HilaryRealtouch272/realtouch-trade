"""Report confirmed live Gate account activity to the Beta Telegram chat."""
import argparse
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
from urllib.request import Request, build_opener

from gate_worker import FUTURES, GateClient, GateError, num, wire
from signal_feed import NoRedirect, timestamp

BETA_CHAT = "-5446001871"
PAGE_SIZE = 100


def futures_events(client, since):
    for page in range(20):
        rows = client.request(FUTURES + "/my_trades", {"limit": PAGE_SIZE, "offset": page * PAGE_SIZE},
                              private=True)
        for row in rows:
            if num(row["create_time"]) < since:
                continue
            size, closed = num(row["size"]), abs(num(row["close_size"]))
            if size == 0 or closed > abs(size):
                continue
            direction = "BUY" if size > 0 else "SELL"
            key = f"futures:{row['contract']}:{row['id']}"
            if closed:
                yield key + ":close", (f"GATE FUTURES EXIT FILL | {row['contract']} | "
                                       f"{wire(closed)} contracts at {row['price']} | Order {row['order_id']}")
            opened = abs(size) - closed
            if opened:
                yield key + ":open", (f"GATE FUTURES ENTRY FILL | {row['contract']} | {direction} | "
                                      f"{wire(opened)} contracts at {row['price']} | Order {row['order_id']}")
        if len(rows) < PAGE_SIZE or any(num(row["create_time"]) < since for row in rows):
            return
    raise GateError("Gate Futures reporting exceeded the history page limit")


def cfd_events(client, since):
    positions = client.request("/tradfi/positions", private=True)["data"]["list"]
    for page in range(1, 21):
        data = client.request("/tradfi/positions/history",
                              {"page": page, "page_size": PAGE_SIZE, "begin_time": since}, private=True)["data"]
        for row in data["list"]:
            if int(row["time_close"]) >= since and num(row["volume_closed"]) > 0 and num(row["close_price"]) > 0:
                yield f"cfd:{row['position_id']}:{row['time_close']}:{row['volume_closed']}", (
                    f"GATE CFD EXIT | {row['symbol']} | {row['position_dir']} | "
                    f"{row['volume_closed']} lots at {row['close_price']} | "
                    f"P/L {row['realized_pnl']} USDx | Position {row['position_id']}")
            positions.append(row)
        if page >= int(data.get("total_page", 1)):
            break
    else:
        raise GateError("Gate CFD reporting exceeded the history page limit")
    for row in positions:
        if int(row["time_create"]) >= since and num(row["volume"]) > 0 and num(row["price_open"]) > 0:
            yield f"cfd:{row['position_id']}:open", (
                f"GATE CFD ENTRY FILL | {row['symbol']} | {row['position_dir']} | "
                f"{row['volume']} lots at {row['price_open']} | Position {row['position_id']}")


def publish(database, events, send):
    delivered = 0
    with closing(sqlite3.connect(database, timeout=15)) as db:
        db.execute("CREATE TABLE IF NOT EXISTS delivered (id TEXT PRIMARY KEY, message_id INTEGER NOT NULL)")
        for key, message in events:
            with db:
                db.execute("BEGIN IMMEDIATE")
                if db.execute("SELECT 1 FROM delivered WHERE id = ?", (key,)).fetchone():
                    continue
                message_id = send(message)
                db.execute("INSERT INTO delivered VALUES (?, ?)", (key, message_id))
                delivered += 1
    return delivered


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--since", required=True, help="Earliest broker timestamp to report")
    parser.add_argument("--receipts", required=True, type=Path)
    args = parser.parse_args()
    try:
        client = GateClient(os.getenv("GATE_API_KEY"), os.getenv("GATE_API_SECRET"))
        token = os.environ["GATE_BETA_BOT_TOKEN"]
        if not token or os.environ.get("GATE_BETA_CHAT") != BETA_CHAT:
            raise GateError("Beta destination is missing or does not match the existing Beta chat")
        since = int(timestamp(args.since).timestamp())
        now = int(datetime.now(timezone.utc).timestamp())
        if since > now:
            raise GateError("Reporting start time is in the future")
        since = max(since, now - 7 * 86400)
        opener = build_opener(NoRedirect())

        def send(message):
            data = json.dumps({"chat_id": BETA_CHAT, "text": message}).encode()
            request = Request(f"https://api.telegram.org/bot{token}/sendMessage", data=data,
                              headers={"Content-Type": "application/json"})
            with opener.open(request, timeout=10) as response:
                result = json.load(response)
            if result.get("ok") is not True or str(result["result"]["chat"]["id"]) != BETA_CHAT:
                raise GateError("Telegram did not confirm delivery to Beta")
            return int(result["result"]["message_id"])

        delivered = 0
        failed = []
        for name, discover in (("Futures", futures_events), ("CFD", cfd_events)):
            try:
                events = list(discover(client, since))
                events.sort(key=lambda event: "ENTRY FILL" not in event[1])
                delivered += publish(args.receipts, events, send)
            except (GateError, OSError, ValueError, KeyError, TypeError, sqlite3.Error):
                failed.append(name)
        print(json.dumps({"betaDelivered": delivered, "failedProducts": failed}))
        return int(bool(failed))
    except (GateError, KeyError, ValueError, OSError) as exc:
        print(f"Gate Beta check stopped ({type(exc).__name__})")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
