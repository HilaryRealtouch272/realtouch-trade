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


def futures_exit_details(client, row, size, triggers):
    contract = row["contract"]
    side = "long" if size < 0 else "short"
    outcome = "Exit reason unconfirmed"
    source = row.get("text") or ""
    if source in ("liquidation", "pm_liquidate", "comb_margin_liquidate", "scm_liquidate") or source.startswith(("liq-", "hedge-liq-")):
        outcome = "Liquidation"
    elif source == "auto_deleveraging":
        outcome = "Auto-deleveraging"
    else:
        try:
            if contract not in triggers:
                triggers[contract] = client.request(FUTURES + "/price_orders",
                    {"status": "finished", "contract": contract, "limit": PAGE_SIZE}, private=True)
            for order in triggers[contract]:
                if (order.get("finish_as") != "succeeded" or str(order.get("trade_id")) != str(row["order_id"])
                        or order.get("initial", {}).get("contract") != contract
                        or order.get("order_type") not in {f"close-{side}-order",
                            f"close-{side}-position", f"plan-close-{side}-position"}):
                    continue
                trigger = order.get("trigger", {})
                rule = str(trigger.get("rule"))
                if str(trigger.get("strategy_type")) == "0" and rule in ("1", "2"):
                    take_profit = (side == "long") == (rule == "1")
                    outcome = "Take Profit" if take_profit else "Stop Loss"
                    if trigger.get("price"):
                        outcome += f" (trigger {trigger['price']})"
                break
        except (GateError, OSError, AttributeError, TypeError, ValueError):
            pass  # The confirmed fill remains reportable if trigger metadata is unavailable.

    pnl = "Realized P/L unavailable"
    try:
        at = int(num(row["create_time"]))
        entries = client.request(FUTURES + "/account_book",
            {"contract": contract, "type": "pnl", "from": at - 30, "to": at + 30, "limit": PAGE_SIZE},
            private=True)
        amounts = [num(entry["change"]) for entry in entries
            if entry.get("contract") == contract and entry.get("type") == "pnl"
            and str(entry.get("trade_id")) == str(row["id"])]
        if amounts:
            realized = sum(amounts)
            result = "Profit" if realized > 0 else "Loss" if realized < 0 else "Flat"
            pnl = f"{result} | Realized P/L {wire(realized)} USDT before fees"
    except (GateError, OSError, ArithmeticError, AttributeError, KeyError, TypeError, ValueError):
        pass
    return outcome, pnl


def futures_events(client, since, fallback_orders=None, confirmed=None, reported_exits=()):
    triggers = {}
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
            if closed and key + ":close" not in reported_exits:
                outcome, pnl = futures_exit_details(client, row, size, triggers)
                yield key + ":close", (f"GATE FUTURES EXIT FILL | {row['contract']} | {outcome} | "
                    f"{wire(closed)} contracts at {row['price']} | {pnl} | Order {row['order_id']}")
            opened = abs(size) - closed
            if opened:
                fallback = (fallback_orders or {}).get((row["contract"], str(row["order_id"])))
                label = "GATE FUTURES ENTRY FILL"
                target = ""
                if fallback:
                    label += " · FALLBACK EXECUTION"
                    target = f" | Fallback TP2 {fallback['target']}"
                    confirmed[fallback["id"]] = int(num(row["create_time"]))
                yield key + ":open", (f"{label} | {row['contract']} | {direction} | "
                                      f"{wire(opened)} contracts at {row['price']} | Order {row['order_id']}{target}")
        if len(rows) < PAGE_SIZE or any(num(row["create_time"]) < since for row in rows):
            return
    raise GateError("Gate Futures reporting exceeded the history page limit")


def fallback_orders(journal, since):
    if not journal.is_file():
        return []
    with closing(sqlite3.connect(journal.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name = 'fallback_orders'").fetchone():
            return []
        return db.execute("""SELECT f.*, a.reference FROM fallback_orders f JOIN attempts a ON a.id = f.id
            WHERE a.state = 'acknowledged' AND a.submitted_at >= ?""", (since,)).fetchall()


def cfd_fallback_events(client, orders, confirmed, now):
    for order in orders:
        log_id = order["order_log_id"]
        if not log_id or not log_id.isascii() or not log_id.isdecimal():
            continue
        row = client.request(f"/tradfi/orders/log/{log_id}", private=True)["data"]
        if (str(row.get("log_id")) != log_id or row.get("symbol") != order["contract"]
                or int(row.get("state") or 0) not in (3, 4) or num(row.get("price") or 0) <= 0
                or not row.get("order_id")):
            continue
        confirmed[order["id"]] = now
        yield f"cfd-fallback:{log_id}", (f"GATE CFD FALLBACK EXECUTION | {row['symbol']} | "
              f"Broker fill at {row['price']} | Fallback TP2 {order['target']} | Order {row['order_id']}")


def record_fallback_fills(journal, confirmed):
    if confirmed:
        with closing(sqlite3.connect(journal, timeout=15)) as db, db:
            db.executemany("UPDATE fallback_orders SET confirmed_at = ? WHERE id = ? AND confirmed_at IS NULL",
                           ((stamp, identity) for identity, stamp in confirmed.items()))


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


def reported_futures_exits(database):
    if not database.is_file():
        return set()
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=15)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'delivered'").fetchone():
            return set()
        return {key for (key,) in db.execute("SELECT id FROM delivered WHERE id LIKE 'futures:%:close'")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--since", required=True, help="Earliest broker timestamp to report")
    parser.add_argument("--receipts", required=True, type=Path)
    parser.add_argument("--order-journal", type=Path,
                        default=Path(__file__).resolve().parent / "gate-state" / "gate-execution.sqlite3")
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
        try:
            orders = fallback_orders(args.order_journal, since)
        except sqlite3.Error:
            orders = []
            failed.append("Fallback journal")
        futures = {(o["contract"], o["reference"]): o for o in orders if not o["order_log_id"]}
        confirmed = {}
        for name, discover in (
            ("Futures", lambda: futures_events(client, since, futures, confirmed, reported_futures_exits(args.receipts))),
            ("CFD", lambda: cfd_events(client, since)),
            ("CFD fallback", lambda: cfd_fallback_events(client, orders, confirmed, now)),
        ):
            try:
                events = list(discover())
                events.sort(key=lambda event: "ENTRY FILL" not in event[1])
                delivered += publish(args.receipts, events, send)
            except (GateError, OSError, ValueError, KeyError, TypeError, sqlite3.Error):
                failed.append(name)
        record_fallback_fills(args.order_journal, confirmed)
        print(json.dumps({"betaDelivered": delivered, "failedProducts": failed}))
        return int(bool(failed))
    except (GateError, KeyError, ValueError, OSError, sqlite3.Error) as exc:
        print(f"Gate Beta check stopped ({type(exc).__name__})")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
