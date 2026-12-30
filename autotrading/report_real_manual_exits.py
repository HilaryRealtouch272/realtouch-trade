"""Report broker-confirmed manual exits that may be missing from the worker ledger."""
import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
import ssl
from urllib.request import Request, urlopen

from execution_reporter import Reporter


def read_json(path):
    return path.read_text(encoding="utf-8-sig")


def confirmed_signal_closes(rows, positions_open, orders_open, since):
    candidates = {}
    active = set()
    for signal, market, status, position, ticket, magic, closed_at, reason in rows:
        if (status not in ("Closed", "Cancelled") or (position or ticket) in positions_open
                or magic in orders_open):
            active.add(signal)
            continue
        if status == "Cancelled":
            continue
        if (not (position or ticket) or not closed_at
                or not reason.startswith("Confirmed from broker deals; exit reason ")):
            active.add(signal)
            continue
        stamp = datetime.fromtimestamp(closed_at, timezone.utc)
        if stamp < since:
            continue
        timestamp = stamp.isoformat()
        if signal not in candidates or timestamp > candidates[signal]["closedAtUtc"]:
            candidates[signal] = {"symbol": market, "closedAtUtc": timestamp}
    return candidates, active


def fallback_fills(rows, venue):
    return [dict(signalId=identity.removeprefix("main:"), symbol=symbol, venue=venue,
                 filledAtUtc=datetime.fromtimestamp(stamp, timezone.utc).isoformat())
            for identity, symbol, stamp in rows]


def gate_fallback_fills(since, journal=Path(r"C:\RealtouchGate\gate-state\gate-execution.sqlite3")):
    if not journal.is_file():
        return []
    with closing(sqlite3.connect(journal.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='fallback_orders'").fetchone():
            return []
        return fallback_fills(db.execute("""SELECT a.id, a.symbol, f.confirmed_at
            FROM fallback_orders f JOIN attempts a ON a.id=f.id
            WHERE f.confirmed_at >= ? AND a.id LIKE 'main:%'""", (since.timestamp(),)), "Gate")


def deliver_manual_alerts(settings_path, login, manual_exits, positions_open, by_position, latest):
    settings = json.loads(read_json(settings_path))
    if str(settings["chatId"]) != "-5446001871" or settings.get("accountLabel") != f"REAL {login}":
        raise RuntimeError("Telegram destination binding mismatch")
    context = ssl.create_default_context(cafile=settings["caBundle"])

    def send(message):
        payload = json.dumps({"chat_id": settings["chatId"], "text": message}).encode()
        request = Request("https://api.telegram.org/bot" + settings["botToken"] + "/sendMessage",
                          data=payload, headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=15, context=context) as reply:
            return json.load(reply)

    reporter = Reporter(settings["receiptDatabase"], settings["chatId"], send,
                        account_label=f"REAL {login}", execution_mode="live")
    delivered = 0
    try:
        for deal in manual_exits:
            leg = by_position.get(deal.position_id)
            final = deal.position_id not in positions_open and deal.ticket == latest[deal.position_id]
            key = leg + ":closed" if leg and final else f"manual-exit:{deal.ticket}"
            label = "MANUAL CLOSE" if final else "MANUAL PARTIAL CLOSE"
            text = (f"🏁 REAL {label} | {deal.symbol}\n"
                    f"Broker confirmed {deal.volume:g} lots closed at {deal.price:g}.\n"
                    f"Position {deal.position_id} · Deal {deal.ticket}")
            delivered += bool(reporter.notice(key, text))
    finally:
        reporter.db.close()
    return delivered


def report_account(root, login, since):
    import MetaTrader5 as mt

    code = root / "autotrading"
    config = json.loads(read_json(code / "config.local.json"))
    if config["mode"] != "live" or config["expectedLogin"] != login:
        raise RuntimeError("Account binding mismatch")
    try:
        if not mt.initialize(config["terminalPath"], portable=config.get("terminalPortable", True), timeout=8000):
            raise RuntimeError(f"MT5 initialization failed ({mt.last_error()[0]})")
        account, terminal = mt.account_info(), mt.terminal_info()
        if (not account or not terminal or not terminal.connected or account.login != login
                or account.trade_mode != mt.ACCOUNT_TRADE_MODE_REAL or account.server != config["expectedServer"]):
            raise RuntimeError("Connected real account identity mismatch")
        deals = mt.history_deals_get(since, datetime.now(timezone.utc))
        if deals is None:
            raise RuntimeError("Broker deal history unavailable")
        positions, orders = mt.positions_get(), mt.orders_get()
        if positions is None or orders is None:
            raise RuntimeError("Broker positions unavailable")
    finally:
        mt.shutdown()

    positions_open = {p.identifier for p in positions}
    database = Path(config["stateDatabase"]).resolve()
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        tracked = db.execute("SELECT id, position_id, ticket, symbol, status FROM legs").fetchall()
        signal_legs = db.execute("""SELECT legs.signal_id, json_extract(signals.payload, '$.symbol'),
                legs.status, legs.position_id, legs.ticket, legs.magic, legs.closed_at, legs.reason
            FROM legs JOIN signals ON signals.id = legs.signal_id
            WHERE legs.signal_id LIKE 'main:%'""").fetchall()
        pending = {row[0] for row in db.execute("SELECT id FROM signals WHERE status IN ('Pending','PendingEntry','PendingReversal')")}
        fallbacks = fallback_fills(db.execute("""SELECT legs.signal_id, json_extract(signals.payload, '$.symbol'), legs.opened_at
            FROM legs JOIN signals ON signals.id=legs.signal_id
            JOIN meta ON meta.key='fallback-entry:' || legs.id AND meta.value='1'
            WHERE legs.signal_id LIKE 'main:%' AND legs.ticket IS NOT NULL
              AND legs.entry_price > 0 AND legs.opened_at >= ?""", (since.timestamp(),)), "Exness")
    confirmed, active_signals = confirmed_signal_closes(
        signal_legs, positions_open, {order.magic for order in orders}, since)
    active_signals.update(pending)
    by_position = {position or ticket: leg for leg, position, ticket, _, _ in tracked if position or ticket}
    manual_reasons = (mt.DEAL_REASON_CLIENT, mt.DEAL_REASON_MOBILE, mt.DEAL_REASON_WEB)
    exits = sorted((d for d in deals if d.entry in (mt.DEAL_ENTRY_OUT, mt.DEAL_ENTRY_OUT_BY)),
                   key=lambda d: (d.time_msc, d.ticket))
    latest = {d.position_id: d.ticket for d in exits}
    manual_exits = [d for d in exits if d.reason in manual_reasons]
    candidates = {}
    brokers_to_markets = {broker: market for market, broker in config["symbols"].items()}
    for deal in exits:
        leg = by_position.get(deal.position_id)
        if (not leg or not leg.startswith("vtb:") or deal.position_id in positions_open
                or latest[deal.position_id] != deal.ticket):
            continue
        if deal.reason not in manual_reasons and deal.comment != "RT weekend exit":
            continue
        market = brokers_to_markets.get(deal.symbol)
        if not market:
            continue
        identity = leg.removeprefix("vtb:").rsplit(":", 1)[0]
        stamp = datetime.fromtimestamp(deal.time, timezone.utc).isoformat()
        if identity not in candidates or stamp > candidates[identity]["closedAtUtc"]:
            candidates[identity] = {"symbol": market, "closedAtUtc": stamp}
    busy = {brokers_to_markets[p.symbol] for p in (*positions, *orders) if p.symbol in brokers_to_markets}
    busy.update(brokers_to_markets[symbol] for _, _, _, symbol, status in tracked
                if status in ("Prepared", "Uncertain") and symbol in brokers_to_markets)
    summary = dict(login=login, manualDeals=len(manual_exits))
    try:
        summary["confirmedBetaReceipts"] = deliver_manual_alerts(
            code / "telegram.private.json", login, manual_exits, positions_open, by_position, latest)
    except Exception as error:
        summary["telegramError"] = type(error).__name__
    return summary, candidates, busy, confirmed, active_signals, fallbacks


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--since", required=True, type=datetime.fromisoformat)
    args = parser.parse_args()
    if args.since.tzinfo is None:
        parser.error("--since requires a timezone offset")
    since = max(args.since, datetime.now(timezone.utc) - timedelta(days=3))
    failed = False
    verified_accounts = []
    candidates = {}
    busy_markets = set()
    confirmed = {}
    active_signals = set()
    fallbacks = []
    for root, login in ((Path(r"C:\RealtouchManual"), 224261755),
                        (Path(r"C:\RealtouchReal482184079"), 482184079)):
        try:
            summary, closes, busy, signal_closes, active, account_fallbacks = report_account(root, login, since)
            print(json.dumps(summary), flush=True)
            verified_accounts.append(login)
            busy_markets.update(busy)
            active_signals.update(active)
            fallbacks.extend(account_fallbacks)
            for identity, close in closes.items():
                if identity not in candidates or close["closedAtUtc"] > candidates[identity]["closedAtUtc"]:
                    candidates[identity] = close
            for identity, close in signal_closes.items():
                if identity not in confirmed or close["closedAtUtc"] > confirmed[identity]["closedAtUtc"]:
                    confirmed[identity] = close
        except Exception as error:
            failed = True
            print(json.dumps({"login": login, "error": type(error).__name__}), flush=True)
    if not failed:
        import boto3
        try:
            fallbacks.extend(gate_fallback_fills(since))
        except sqlite3.Error:
            print("Gate fallback journal unavailable; publishing the existing Exness reconciliation.", flush=True)
        main_closed = {}
        for identity, close in confirmed.items():
            if identity in active_signals:
                continue
            main_closed[identity.removeprefix("main:")] = close
        closed = {key: event for key, event in candidates.items() if event["symbol"] not in busy_markets}
        boto3.client("s3", region_name="us-east-1").put_object(
            Bucket="realtouch-demo-bootstrap-271251458596", Key="market-data/vtb-broker-closes.json",
            Body=json.dumps(dict(version=1, verifiedAccounts=verified_accounts, closed=closed, mainClosed=main_closed,
                                 fallbackFills=fallbacks)).encode(),
            ContentType="application/json")
        print(json.dumps(dict(vtbBrokerCloses=len(closed), mainBrokerCloses=len(main_closed))), flush=True)
    raise SystemExit(int(failed))


if __name__ == "__main__":
    main()
