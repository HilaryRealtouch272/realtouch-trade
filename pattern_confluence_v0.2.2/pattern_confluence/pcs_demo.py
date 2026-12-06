"""Isolated daily PCS demo runner. Never consumes MAIN/VTB signals."""
import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
import math
from pathlib import Path
import sqlite3
import ssl
import sys
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent / "src"))
from data import coinbase_universe, yahoo_universe
from scanner import run_scan

UTC = timezone.utc
LOG = logging.getLogger("pcs")


def verify_account(mt, config):
    account = mt.account_info()
    terminal = mt.terminal_info()
    if (account is None or terminal is None or not terminal.connected
            or account.trade_mode != mt.ACCOUNT_TRADE_MODE_DEMO
            or account.margin_mode != mt.ACCOUNT_MARGIN_MODE_RETAIL_HEDGING
            or "exness" not in account.company.lower()
            or account.login != config["demoLogin"]
            or account.server != config["demoServer"]):
        raise RuntimeError("Configured Exness hedging demo account is not connected")
    return account, terminal


def connect(config):
    import MetaTrader5 as mt
    if not mt.initialize(config["terminalPath"], portable=config.get("terminalPortable", True), timeout=10000):
        raise RuntimeError("Cannot connect to the configured demo terminal")
    return mt


def emit(config, text):
    request = Request(
        "https://api.telegram.org/bot" + config["botToken"] + "/sendMessage",
        data=json.dumps({"chat_id": config["chatId"], "text": "🧪 TEST MODE · PCS DEMO\n" + text},
                        ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    context = ssl.create_default_context(cafile=config.get("caBundle"))
    with urlopen(request, timeout=15, context=context) as response:
        result = json.load(response)
    return result.get("ok") and str(result["result"]["chat"]["id"]) == str(config["chatId"])


def alert(db, config, identity, event, text):
    # An ambiguous HTTP result is recorded and never blindly resent.
    with db:
        claimed = db.execute("INSERT OR IGNORE INTO notices VALUES (?,?,?)",
                             (identity, event, "Attempted")).rowcount
    if claimed:
        try:
            if emit(config, text):
                with db:
                    db.execute("UPDATE notices SET status='Delivered' WHERE id=? AND event=?",
                               (identity, event))
        except Exception:
            LOG.warning("PCS Telegram delivery could not be confirmed for %s", identity)


def set_status(db, row, status, **fields):
    row.update(status=status, **fields)
    with db:
        db.execute("UPDATE ledger SET payload=? WHERE id=?", (json.dumps(row, allow_nan=False), row["id"]))


def submit(db, mt, config, row, now):
    account, terminal = verify_account(mt, config)
    if not (account.trade_allowed and account.trade_expert and terminal.trade_allowed):
        return set_status(db, row, "Skipped · demo algorithmic trading disabled")
    symbol = config["symbols"].get(row["marketKey"])
    if not symbol or not mt.symbol_select(symbol, True):
        return set_status(db, row, "Skipped · no verified demo symbol mapping")
    info, tick = mt.symbol_info(symbol), mt.symbol_info_tick(symbol)
    if info is None or tick is None or abs(now.timestamp() - tick.time) > 30:
        return set_status(db, row, "Skipped · no fresh broker quote")
    positions, orders = mt.positions_get(), mt.orders_get()
    if positions is None or orders is None or any(p.symbol == symbol for p in (*positions, *orders)):
        return set_status(db, row, "Skipped · existing exposure or unavailable broker state")
    if sum(p.comment.startswith("PCS-") for p in positions) >= config.get("maxOpenPositions", 3):
        return set_status(db, row, "Skipped · PCS demo position limit")
    long = row["side"] == "LONG"
    direction = 1 if long else -1
    price, closing_price = (tick.ask, tick.bid) if long else (tick.bid, tick.ask)
    grid = info.trade_tick_size
    if grid <= 0 or info.volume_step <= 0 or not info.filling_mode & 1 or not 0 < tick.bid <= tick.ask:
        return set_status(db, row, "Skipped · broker order settings unavailable")
    stop = round(round(row["stop"] / grid) * grid, info.digits)
    target = round(round((price + direction * abs(row["target"] - row["ref_entry"])) / grid) * grid, info.digits)
    distance = max(grid, info.trade_stops_level * info.point)
    if direction * (closing_price - stop) < distance or direction * (target - closing_price) < distance:
        return set_status(db, row, "Skipped · broker quote outside stop/target range")
    action = mt.ORDER_TYPE_BUY if long else mt.ORDER_TYPE_SELL
    loss = mt.order_calc_profit(action, symbol, 1.0, price, stop)
    if loss is None or not math.isfinite(loss) or loss >= 0:
        return set_status(db, row, "Skipped · cannot calculate broker risk")
    budget = account.equity * config.get("riskPercent", .25) / 100
    volume = round(math.floor(budget / abs(loss) / info.volume_step) * info.volume_step, 8)
    if not info.volume_min <= volume <= info.volume_max:
        return set_status(db, row, "Skipped · broker size would exceed demo risk budget")
    digest = hashlib.sha256(row["id"].encode()).hexdigest()
    magic = (int(digest[:8], 16) & 0x0fffffff) | 0x60000000
    request = dict(action=mt.TRADE_ACTION_DEAL, symbol=symbol, volume=volume, type=action,
                   price=price, sl=stop, tp=target, deviation=10, magic=magic,
                   comment="PCS-" + digest[:20], type_filling=mt.ORDER_FILLING_FOK,
                   type_time=mt.ORDER_TIME_GTC)
    checked = mt.order_check(request)
    if checked is None or checked.retcode != 0:
        return set_status(db, row, "Skipped · broker preflight rejected")
    verify_account(mt, config)
    # Persist the attempt before submission. Interrupted submissions are never replayed.
    set_status(db, row, "Awaiting broker confirmation", brokerSymbol=symbol, magic=magic,
               orderComment=request["comment"], submittedAtUtc=now.isoformat(), stop=stop, target=target)
    result = mt.order_send(request)
    if result and getattr(result, "deal", 0):
        set_status(db, row, "Awaiting broker confirmation", deal=int(result.deal))


def reconcile(db, mt, config, row, now):
    verify_account(mt, config)
    start = datetime.fromisoformat(row["submittedAtUtc"])
    history = mt.history_deals_get(start - timedelta(seconds=5), now)
    entries = [d for d in history or () if d.entry == mt.DEAL_ENTRY_IN
               and d.magic == row["magic"] and d.symbol == row["brokerSymbol"]
               and (d.comment == row["orderComment"] or d.ticket == row.get("deal"))]
    if len({d.position_id for d in entries}) != 1:
        return
    volume = sum(d.volume for d in entries)
    if volume <= 0:
        return
    price = sum(d.price * d.volume for d in entries) / volume
    position_id = entries[0].position_id
    position_deals = mt.history_deals_get(position=position_id)
    exits = [d for d in position_deals or () if d.entry in (mt.DEAL_ENTRY_OUT, mt.DEAL_ENTRY_OUT_BY)]
    closed = sum(d.volume for d in exits) >= volume - 1e-8
    set_status(db, row, "Demo closed" if closed else "Demo filled",
               fillPrice=price, lots=volume, positionId=int(position_id))
    label = f"{row['market']} · {row['side']} · {row['pattern']}"
    alert(db, config, row["id"], "fill", f"{label}\nDemo fill: {volume:g} lots at {price:.8g}\n"
          f"Stop {row['stop']:.8g} · Target {row['target']:.8g}")
    if closed:
        pnl = sum(d.profit + d.swap + d.commission + d.fee for d in position_deals)
        alert(db, config, row["id"], "close", f"{label}\nDemo position closed · P/L {pnl:+.2f}")


def expire(db, mt, config, row, bars, max_hold, now):
    if row["status"] != "Demo filled" or row.get("expiryAttempted"):
        return
    submitted = datetime.fromisoformat(row["submittedAtUtc"]).date()
    if sum(bars["t"].dt.date >= submitted) <= max_hold:
        return
    account, terminal = verify_account(mt, config)
    if not (account.trade_allowed and account.trade_expert and terminal.trade_allowed):
        return
    position = next((p for p in mt.positions_get(symbol=row["brokerSymbol"]) or ()
                     if p.identifier == row["positionId"] and p.magic == row["magic"]), None)
    if position is None:
        return
    info, tick = mt.symbol_info(position.symbol), mt.symbol_info_tick(position.symbol)
    if info is None or tick is None or not info.filling_mode & 1 or abs(now.timestamp() - tick.time) > 30:
        return
    long = position.type == mt.POSITION_TYPE_BUY
    request = dict(action=mt.TRADE_ACTION_DEAL, position=position.ticket, symbol=position.symbol,
                   volume=position.volume, type=mt.ORDER_TYPE_SELL if long else mt.ORDER_TYPE_BUY,
                   price=tick.bid if long else tick.ask, deviation=10, magic=row["magic"],
                   comment="PCS time exit", type_filling=mt.ORDER_FILLING_FOK, type_time=mt.ORDER_TIME_GTC)
    checked = mt.order_check(request)
    if checked is None or checked.retcode != 0:
        return
    verify_account(mt, config)
    set_status(db, row, row["status"], expiryAttempted=True)
    mt.order_send(request)


def rows(db):
    return [json.loads(payload) for (payload,) in db.execute("SELECT payload FROM ledger ORDER BY rowid DESC")]


def snapshot(db, directory):
    scan = db.execute("SELECT value FROM settings WHERE key='scan'").fetchone()
    if scan is None:
        return
    public_fields = ("signal_bar", "market", "side", "pattern", "ref_entry", "fillPrice", "stop", "target", "status")
    data = dict(mode="test", **json.loads(scan[0]),
                rows=[{key: row[key] for key in public_fields if key in row} for row in rows(db)])
    temporary = directory / "pcs-ledger.tmp"
    temporary.write_text(json.dumps(data, allow_nan=False), encoding="utf-8")
    temporary.replace(directory / "pcs-ledger.json")


def cycle(db, config, directory):
    mt = None
    try:
        now = datetime.now(UTC)
        existing = rows(db)
        active = [row for row in existing if row.get("submittedAtUtc") and row["status"] != "Demo closed"]
        if active or config.get("demoEntriesEnabled") is True:
            try:
                mt = connect(config)
                verify_account(mt, config)
            except Exception:
                if mt is not None:
                    mt.shutdown()
                mt = None
                LOG.warning("PCS demo terminal unavailable or account binding failed")
            if mt is not None:
                for row in active:
                    reconcile(db, mt, config, row, now)
        last = db.execute("SELECT value FROM settings WHERE key='scan'").fetchone()
        if last and datetime.fromisoformat(json.loads(last[0])["generatedAtUtc"]).date() == now.date():
            return
        if now.hour == 0 and now.minute < 20:
            return  # Give providers time to publish the preceding UTC daily bar.
        cfg = json.loads(Path(__file__).with_name("config.json").read_text(encoding="utf-8"))
        markets = [*coinbase_universe(cfg, now=now).items(), *yahoo_universe(cfg, now=now).items()]
        universe = {f"{kind}:{name}": (kind, bars) for name, (kind, bars) in markets}
        if not universe:
            raise RuntimeError("PCS providers returned no eligible markets")
        signals, _, scanned = run_scan(universe, cfg)
        if mt is not None:
            for row in active:
                if row["marketKey"] in universe:
                    expire(db, mt, config, row, universe[row["marketKey"]][1],
                           cfg["exit"]["max_hold_bars"], datetime.now(UTC))
        for signal in signals:
            if signal["signal_bar"] != (now.date() - timedelta(days=1)).isoformat():
                continue
            if not all(math.isfinite(signal[key]) for key in ("ref_entry", "stop", "target")):
                continue
            row = {key: signal[key] for key in ("market", "side", "pattern", "signal_bar",
                                               "ref_entry", "stop", "target")}
            row.update(id="|".join(row[k] for k in ("market", "side", "pattern", "signal_bar")),
                       marketKey=row["market"],
                       status="Signal logged" if signal["tradable"] else "Shadow · no demo order")
            row["market"] = row["marketKey"].split(":", 1)[1]
            with db:
                added = db.execute("INSERT OR IGNORE INTO ledger VALUES (?,?)",
                                   (row["id"], json.dumps(row, default=float, allow_nan=False))).rowcount
            if not added or not signal["tradable"]:
                continue
            alert(db, config, row["id"], "signal", f"{row['market']} · {row['side']} · {row['pattern']}\n"
                  f"Reference {row['ref_entry']:.8g} · Stop {row['stop']:.8g} · Target {row['target']:.8g}")
            if config.get("demoEntriesEnabled") is True:
                order_time = datetime.now(UTC)
                if mt is None:
                    set_status(db, row, "Skipped · demo terminal unavailable")
                elif order_time.date() != now.date():
                    set_status(db, row, "Skipped · scan finished after the signal date")
                else:
                    submit(db, mt, config, row, order_time)
                if row["status"].startswith("Skipped"):
                    alert(db, config, row["id"], "skip", f"{row['market']} · {row['status']}")
        report = dict(generatedAtUtc=now.isoformat(), marketsScanned=len(scanned))
        with db:
            db.execute("INSERT OR REPLACE INTO settings VALUES ('scan',?)", (json.dumps(report),))
    finally:
        if mt is not None:
            mt.shutdown()
        snapshot(db, directory)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--settings", required=True, type=Path)
    p.add_argument("--check", action="store_true")
    a = p.parse_args()
    config = json.loads(a.settings.read_text(encoding="utf-8-sig"))
    if (type(config["demoLogin"]) is not int or config["demoLogin"] <= 0
            or not config["demoServer"].startswith("Exness-MT5Trial")
            or not 0 < config.get("riskPercent", .25) <= .25
            or not 1 <= config.get("maxOpenPositions", 3) <= 3):
        raise SystemExit("An Exness demo account binding and demo risk up to 0.25% are required")
    if a.check:
        mt = connect(config)
        try:
            account, terminal = verify_account(mt, config)
            print(json.dumps(dict(demoLogin=account.login, demoServer=account.server,
                                  terminalAlgo=terminal.trade_allowed, accountTrading=account.trade_allowed,
                                  accountAlgo=account.trade_expert)))
        finally:
            mt.shutdown()
        return
    directory = a.settings.resolve().parent
    import msvcrt
    with (directory / "pcs.lock").open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        with closing(sqlite3.connect(directory / "pcs.sqlite3")) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS ledger(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS notices(id TEXT, event TEXT, status TEXT, PRIMARY KEY(id,event));
            """)
            binding = f"{config['demoLogin']}@{config['demoServer']}"
            with db:
                db.execute("INSERT OR IGNORE INTO settings VALUES ('account',?)", (binding,))
                recorded = db.execute("SELECT value FROM settings WHERE key='account'").fetchone()[0]
                if binding != recorded:
                    raise SystemExit("This PCS ledger belongs to a different demo account")
            cycle(db, config, directory)
        if config.get("snapshotBucket"):
            import boto3
            snapshot_path = directory / "pcs-ledger.json"
            if snapshot_path.is_file():
                boto3.client("s3", region_name="us-east-1").upload_file(
                    str(snapshot_path), config["snapshotBucket"], "market-data/pcs-ledger.json",
                    ExtraArgs={"ContentType": "application/json"})


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    main()
