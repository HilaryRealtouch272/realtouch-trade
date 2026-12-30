"""Independent Gate execution worker for the scanner's signed Gate stream."""
import argparse
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
import hashlib
import hmac
import json
import os
from pathlib import Path
import sqlite3
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, build_opener

from signal_feed import EXPECTED_URL, FeedError, NoRedirect, SignedSignalFeed, timestamp


FUTURES = "/futures/usdt"
HIGHER_TIMEFRAME_CFD_MARKETS = {
    "BRENT/USD": "XBRUSD", "XAG/USD": "XAGUSD", "WTI/USD": "XTIUSD", "SPX/USD": "US500",
}
MARKETS = {
    "BTC/USDT": "BTC_USDT", "ETH/USDT": "ETH_USDT", "SOL/USDT": "SOL_USDT",
    "CAKE/USDT": "CAKE_USDT", "EUR/USD": "EURUSD", "GBP/USD": "GBPUSD",
    "GBP/JPY": "GBPJPY", "XAU/USD": "XAUUSD",
    **HIGHER_TIMEFRAME_CFD_MARKETS,
}


class GateError(Exception):
    pass


def num(value):
    result = Decimal(str(value))
    if not result.is_finite():
        raise GateError("Non-finite number")
    return result


def wire(value):
    return format(value, "f")


class GateClient:
    def __init__(self, key, secret):
        if not key or not secret:
            raise GateError("Set GATE_API_KEY and GATE_API_SECRET in the worker environment")
        self.key, self.secret = key, secret
        self.opener = build_opener(NoRedirect())

    def request(self, path, query=None, body=None, private=False):
        method = "GET" if body is None else "POST"
        path = "/api/v4" + path
        query_pairs = list((query or {}).items())
        query_string = urlencode(query_pairs)
        signing_query = "&".join(f"{key}={value}" for key, value in query_pairs)
        data = b"" if body is None else json.dumps(body, separators=(",", ":")).encode()
        headers = {"Accept": "application/json", "Content-Type": "application/json",
                   "X-Gate-Size-Decimal": "1"}
        if private:
            stamp = str(int(time.time()))
            message = "\n".join((method, path, signing_query, hashlib.sha512(data).hexdigest(), stamp))
            signature = hmac.new(self.secret.encode(), message.encode(), hashlib.sha512).hexdigest()
            headers.update(KEY=self.key, SIGN=signature, Timestamp=stamp)
        url = "https://api.gateio.ws" + path + (("?" + query_string) if query_string else "")
        request = Request(url, data=data if body is not None else None, headers=headers, method=method)
        try:
            with self.opener.open(request, timeout=10) as response:
                result = json.load(response)
        except HTTPError as exc:
            raise GateError(f"Gate {method} {path} returned HTTP {exc.code}") from None
        if isinstance(result, dict) and result.get("label"):
            raise GateError(f"Gate {method} {path} returned an API error")
        return result

    def check(self):
        futures = self.request(FUTURES + "/accounts", private=True)
        cfd = self.request("/tradfi/users/assets", private=True)["data"]
        return {"futuresAccountReadable": isinstance(futures, dict) and "available" in futures,
                "cfdAccountReadable": isinstance(cfd, dict) and "margin_free" in cfd}


def validate_intent(signal, now, start):
    flow = signal["flow"]
    symbol = signal["symbol"]
    if flow not in ("main", "vtb") or symbol not in MARKETS:
        raise GateError("Unsupported flow or market")
    if symbol == "CAKE/USDT" or (symbol in HIGHER_TIMEFRAME_CFD_MARKETS and
                                (flow != "main" or signal.get("timeframe") not in ("Daily", "Weekly"))):
        raise GateError("Market is excluded from Gate live execution")
    lagos_day = (now + timedelta(hours=1)).weekday()
    fx_closed = now.weekday() == 5 or (now.weekday() == 4 and now.hour >= 22) or (
        now.weekday() == 6 and now.hour < 22)
    if lagos_day == 6 or (not symbol.endswith("/USDT") and (lagos_day == 5 or fx_closed)):
        raise GateError("Entry session is closed")
    if not signal["id"].startswith(flow + ":") or signal["side"] not in ("Long", "Short"):
        raise GateError("Invalid intent identity or side")
    confirmed = timestamp(signal["qualifiedAtUtc"])
    deadline = timestamp(signal["entryDeadlineUtc"])
    if not start <= confirmed <= now < deadline < timestamp(signal["closeByUtc"]):
        raise GateError("Signal is outside the entry window")
    notification = signal.get("notificationId")
    delivered = signal.get("telegramDeliveredAtUtc")
    if not isinstance(notification, str) or not notification.strip() or not isinstance(delivered, str):
        raise GateError("Gate entry requires confirmed Telegram delivery")
    try:
        delivery_time = timestamp(delivered)
    except (ValueError, FeedError) as exc:
        raise GateError("Gate entry has an invalid Telegram delivery time") from exc
    if not confirmed <= delivery_time <= now:
        raise GateError("Telegram delivery is outside the signal's entry window")
    if (deadline - confirmed).total_seconds() > (300 if flow == "main" else 900):
        raise GateError("Entry window exceeds the scanner policy")
    targets = signal["targets"]
    if len(targets) != (3 if flow == "main" else 1):
        raise GateError("Unexpected target count")
    entry, stop, target = (num(value) for value in
                           (signal["entry"], signal["stop"], targets[1 if flow == "main" else 0]))
    is_long = signal["side"] == "Long"
    if min(entry, stop, target) <= 0 or not (stop < entry < target if is_long else target < entry < stop):
        raise GateError("Invalid stop and target geometry")
    return entry, stop, target, is_long


def check_price(quote, entry, stop, target, is_long, drift_bps):
    if quote <= 0 or abs(quote - entry) * 10000 > entry * drift_bps:
        raise GateError("Gate quote exceeds the configured entry drift")
    if not (stop < quote < target if is_long else target < quote < stop):
        raise GateError("Gate quote has reached the stop or target")


def main_fallback_protection(quote, entry, stop, target, is_long, tick):
    direction = 1 if is_long else -1
    if direction * (quote - stop) < tick:
        stop = quote + (stop - entry)
    target = quote + (target - entry)
    stop_rounding = ROUND_CEILING if is_long else ROUND_FLOOR
    target_rounding = ROUND_FLOOR if is_long else ROUND_CEILING
    stop = (stop / tick).to_integral_value(rounding=stop_rounding) * tick
    target = (target / tick).to_integral_value(rounding=target_rounding) * tick
    if min(stop, target, quote) <= 0 or not (stop < quote < target if is_long else target < quote < stop):
        raise GateError("TP2 or stop distance cannot form a protected Gate fallback")
    return stop, target


def compliant_main_entry(signal, quote, stop, target, is_long):
    minimum = signal.get("minimumRewardRisk")
    if signal["flow"] != "main" or minimum is None:
        return
    minimum = num(minimum)
    if minimum <= 0:
        raise GateError("Invalid MAIN reward-to-risk minimum")
    direction = 1 if is_long else -1
    risk = direction * (quote - stop)
    reward = direction * (target - quote)
    if risk <= 0 or reward < risk * minimum:
        ratio = reward / risk if risk > 0 else 0
        raise GateError(f"Gate TP2 reward-to-risk {ratio:.2f}R is below the {minimum:g}R minimum")


def plan(client, config, signal, now, start):
    entry, stop, target, is_long = validate_intent(signal, now, start)
    symbol = signal["symbol"]
    settings = config["markets"][symbol]
    multiplier = num(signal["riskMultiplier"])
    minimum_fallback = settings.get("sizePolicy") == "minimum_or_fixed"
    size = num(settings["size"]) * (1 if minimum_fallback else multiplier)
    drift_bps = num(config["maxEntryDriftBps"])
    main = signal["flow"] == "main"
    if size <= 0 or not 0 < multiplier <= 1 or not 0 < drift_bps <= 100:
        raise GateError("Invalid size, risk multiplier or entry drift")
    contract = MARKETS[symbol]
    fallback = False
    if symbol.endswith("/USDT"):
        meta = client.request(FUTURES + "/contracts/" + contract)
        if meta.get("in_delisting"):
            raise GateError("Gate contract is in delisting")
        tick = num(meta["order_price_round"])
        if tick <= 0:
            raise GateError("Invalid Gate price tick")
        book = client.request(FUTURES + "/order_book", {"contract": contract, "limit": 1})
        quote = num(book["asks" if is_long else "bids"][0]["p"])
        original_stop, original_target = stop, target
        if not main:
            check_price(quote, entry, stop, target, is_long, drift_bps)
        limit = entry * (1 + drift_bps / 10000 if is_long else 1 - drift_bps / 10000)
        rounding = ROUND_FLOOR if is_long else ROUND_CEILING
        limit = (limit / tick).to_integral_value(rounding=rounding) * tick
        stop = (stop / tick).to_integral_value(rounding=ROUND_CEILING if is_long else ROUND_FLOOR) * tick
        target = (target / tick).to_integral_value(rounding=rounding) * tick
        protected = stop < quote <= limit < target if is_long else target < limit <= quote < stop
        if main and (not protected or abs(quote - entry) * 10000 > entry * drift_bps):
            fallback = True
            stop, target = main_fallback_protection(quote, entry, original_stop, original_target, is_long, tick)
            # Keep the fallback marketable at the observed quote with no worse-price allowance.
            limit = quote
        elif not protected:
            raise GateError("Rounded Gate prices cannot form a protected IOC order")
        compliant_main_entry(signal, quote, stop, target, is_long)
        if limit != quote:
            try:
                compliant_main_entry(signal, limit, stop, target, is_long)
            except GateError:
                limit = quote
        minimum = num(meta["order_size_min"])
        if minimum <= 0:
            raise GateError("Invalid Gate contract minimum")
        step = Decimal(1)
        if minimum_fallback and meta.get("enable_decimal") is True:
            step = step.scaleb(min(0, minimum.normalize().as_tuple().exponent))
        size = (size / step).to_integral_value(rounding=ROUND_FLOOR) * step
        if minimum_fallback:
            size = max(size, minimum)
        if size <= 0 or not minimum <= size <= num(meta["order_size_max"]):
            raise GateError("Gate contract size is outside the venue limits")
        client_id = "t-" + hashlib.sha256(signal["id"].encode()).hexdigest()[:24]
        return FUTURES + "/orders", {"contract": contract, "size": wire(size if is_long else -size),
                                     "price": wire(limit), "tif": "ioc", "text": client_id,
                                     "tpsl_sl_trigger_price": wire(stop), "tpsl_tp_trigger_price": wire(target)}, fallback

    contract += config["cfdSymbolSuffix"]
    details = client.request("/tradfi/symbols/detail", {"symbols": contract}, private=True)["data"]["list"]
    meta = next(item for item in details if item["symbol"] == contract)
    ticker = client.request(f"/tradfi/symbols/{contract}/tickers")["data"]
    if ticker["status"] != "open":
        raise GateError("Gate CFD is closed")
    quote = num(ticker["ask_price" if is_long else "bid_price"])
    original_stop, original_target = stop, target
    size_step = num(settings["sizeStep"])
    if size_step <= 0:
        raise GateError("Invalid CFD size step")
    size = (size / size_step).to_integral_value(rounding=ROUND_FLOOR) * size_step
    minimum = num(meta["min_order_volume"])
    if minimum <= 0:
        raise GateError("Invalid Gate CFD minimum")
    if minimum_fallback:
        size = max(size, minimum)
    if size <= 0 or not minimum <= size <= num(meta["max_order_volume"]):
        raise GateError("Gate CFD size is outside the venue limits")
    tick = Decimal(1).scaleb(-int(meta["price_precision"]))
    stop = stop.quantize(tick, rounding=ROUND_CEILING if is_long else ROUND_FLOOR)
    target = target.quantize(tick, rounding=ROUND_FLOOR if is_long else ROUND_CEILING)
    try:
        check_price(quote, entry, stop, target, is_long, drift_bps)
    except GateError:
        if not main:
            raise
        fallback = True
        stop, target = main_fallback_protection(quote, entry, original_stop, original_target, is_long, tick)
    compliant_main_entry(signal, quote, stop, target, is_long)
    return "/tradfi/orders", {"symbol": contract, "side": 2 if is_long else 1,
                              "price_type": "market", "price": wire(quote), "volume": wire(size),
                              "price_tp": wire(target), "price_sl": wire(stop)}, fallback


def check_symbol_available(client, path, body):
    if path == FUTURES + "/orders":
        contract = body["contract"]
        positions = client.request(FUTURES + "/positions", private=True)
        orders = client.request(path, {"contract": contract, "status": "open"}, private=True)
        triggers = client.request(FUTURES + "/price_orders", {"contract": contract, "status": "open"}, private=True)
        if orders or triggers or any(p["contract"] == contract and num(p["size"]) != 0 for p in positions):
            raise GateError("Gate Futures symbol already has a position or order")
    else:
        for endpoint in ("/tradfi/positions", "/tradfi/orders"):
            result = client.request(endpoint, {"page_size": 100}, private=True)["data"]
            if int(result.get("total_page", 1)) > 1:
                raise GateError("Cannot verify all active Gate CFD positions or orders")
            if any(item["symbol"] == body["symbol"] for item in result["list"]):
                raise GateError("Gate CFD symbol already has a position or order")


def scan(client, config, directory, execute):
    start = timestamp(config["acceptSignalsFromUtc"])
    feed = SignedSignalFeed({"remoteFeedUrl": EXPECTED_URL, "remoteFeedKey": os.environ["REALTOUCH_FEED_KEY"]},
                            directory / "feed-status.json")
    snapshot = feed.fetch(datetime.now(timezone.utc))
    if snapshot["stale"] or not isinstance(snapshot.get("gateSignals"), list):
        raise GateError("Fresh Gate instructions are unavailable")
    if len(snapshot["gateSignals"]) > 512:
        raise GateError("Too many Gate instructions")
    if execute and config.get("executeLive") is not True:
        raise GateError("Live Gate execution is disabled in its separate configuration")
    directory.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(directory / "gate-execution.sqlite3") as journal:
        journal.execute("""CREATE TABLE IF NOT EXISTS attempts(
            id TEXT PRIMARY KEY, symbol TEXT NOT NULL, state TEXT NOT NULL, reference TEXT,
            submitted_at INTEGER NOT NULL)""")
        journal.execute("""CREATE TABLE IF NOT EXISTS fallback_orders(
            id TEXT PRIMARY KEY, contract TEXT NOT NULL, target TEXT NOT NULL,
            order_log_id TEXT, confirmed_at INTEGER)""")
        for signal in snapshot["gateSignals"]:
            identity, symbol = signal["id"], signal["symbol"]
            if symbol not in config["markets"]:
                continue
            settle_before = int(time.time()) - 120
            if journal.execute("""SELECT 1 FROM attempts WHERE id = ? OR
                (symbol = ? AND (state != 'acknowledged' OR submitted_at > ?))""",
                               (identity, symbol, settle_before)).fetchone():
                continue
            try:
                path, body, fallback = plan(client, config, signal, datetime.now(timezone.utc), start)
                if not execute:
                    print(json.dumps({"id": identity, "venue": path, "preview": body}))
                    continue
                check_symbol_available(client, path, body)
                validate_intent(signal, datetime.now(timezone.utc), start)
            except GateError as exc:
                print(json.dumps({"id": identity, "skipped": str(exc)}))
                continue
            # Commit before making a non-idempotent API request. An ambiguous result stays blocked.
            with journal:
                journal.execute("BEGIN IMMEDIATE")
                reserved = journal.execute("""INSERT OR IGNORE INTO attempts
                    SELECT ?, ?, 'submitting', NULL, ? WHERE NOT EXISTS
                    (SELECT 1 FROM attempts WHERE symbol = ? AND (state != 'acknowledged' OR submitted_at > ?))""",
                    (identity, symbol, int(time.time()), symbol, settle_before)).rowcount
                if reserved and fallback:
                    contract = body.get("contract") or body["symbol"]
                    target = body.get("tpsl_tp_trigger_price") or body["price_tp"]
                    journal.execute("INSERT INTO fallback_orders(id, contract, target) VALUES (?, ?, ?)",
                                    (identity, contract, target))
            if not reserved:
                continue
            result = client.request(path, body=body, private=True)
            reply = result if path == FUTURES + "/orders" else result["data"]
            reference = reply.get("order_id") or reply.get("id") or reply.get("log_id")
            if not reference:
                raise GateError("Gate response has no order reference. Check the broker before retrying.")
            with journal:
                journal.execute("UPDATE attempts SET state = 'acknowledged', reference = ? WHERE id = ?",
                                (str(reference), identity))
                if fallback and path != FUTURES + "/orders":
                    log_id = reply.get("log_id") or reply.get("id")
                    if log_id:
                        journal.execute("UPDATE fallback_orders SET order_log_id = ? WHERE id = ?",
                                        (str(log_id), identity))
            print(json.dumps({"id": identity, "gateReference": str(reference), "state": "acknowledged"}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, help="Separate Gate JSON config for preview or execution")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="Read live Gate account permissions and balances")
    mode.add_argument("--preview", action="store_true", help="Build orders without submitting")
    mode.add_argument("--execute", action="store_true", help="Process one signed snapshot with real Gate orders")
    args = parser.parse_args()
    try:
        client = GateClient(os.getenv("GATE_API_KEY"), os.getenv("GATE_API_SECRET"))
        if args.check:
            result = client.check()
            print(json.dumps(result))
            return 0 if all(result.values()) else 1
        if args.config is None:
            raise GateError("--config is required")
        config = json.loads(args.config.read_text(encoding="utf-8-sig"))
        if config["cfdSymbolSuffix"] not in ("", ".s"):
            raise GateError("CFD symbol suffix must be empty for ECN or .s for Zero-Fee")
        scan(client, config, args.config.parent / "gate-state", args.execute)
        return 0
    except (GateError, FeedError, KeyError, ValueError, TypeError, IndexError, StopIteration, OSError, sqlite3.Error) as exc:
        # Avoid printing configuration, server responses or authentication material.
        print(str(exc) if isinstance(exc, (GateError, FeedError)) else f"Gate worker stopped ({type(exc).__name__})")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
