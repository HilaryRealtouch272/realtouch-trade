"""Daily-bar loaders for the scan universe. Only CLOSED bars are returned (today's UTC bar is dropped)."""
import json, time, datetime as dt, urllib.request
import pandas as pd
from concurrent.futures import ThreadPoolExecutor

CB = "https://api.exchange.coinbase.com"
UA = {"User-Agent": "Mozilla/5.0"}
STABLE = {"USDT","USDC","DAI","PYUSD","EURC","GUSD","USDS","WBTC","CBETH","LSETH","GYEN","PAX","UST","FDUSD","RLUSD"}

def _get(url, tries=4, wait=2.0):
    for _ in range(tries):
        try:
            return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30))
        except Exception:
            time.sleep(wait)
    return None

def _closed(df, now=None):
    now = now or dt.datetime.now(dt.timezone.utc)
    today = pd.Timestamp(now.date(), tz="UTC")
    return df[df["t"] < today].reset_index(drop=True)

def coinbase_history(pid, days=1500, now=None):
    rows = []; end = now or dt.datetime.now(dt.timezone.utc)
    for _ in range(days // 299 + 1):
        start = end - dt.timedelta(days=299)
        r = _get(f"{CB}/products/{pid}/candles?granularity=86400&start={start:%Y-%m-%dT%H:%M:%SZ}&end={end:%Y-%m-%dT%H:%M:%SZ}")
        if not r: break
        rows += r; end = start - dt.timedelta(days=1)
        if len(r) < 250: break
        time.sleep(0.15)
    if len(rows) < 300: return None
    d = pd.DataFrame(rows, columns=["t","low","high","open","close","volume"])
    d["t"] = pd.to_datetime(d.t, unit="s", utc=True)
    return _closed(d.drop_duplicates("t").sort_values("t").reset_index(drop=True), now)

def coinbase_universe(cfg, workers=6, now=None):
    prods = _get(f"{CB}/products") or []
    ids = [p["id"] for p in prods if p["quote_currency"] == "USD" and p["status"] == "online" and not p.get("trading_disabled")
           and p["base_currency"] not in STABLE]
    out = {}
    with ThreadPoolExecutor(workers) as ex:
        for pid, d in zip(ids, ex.map(lambda x: coinbase_history(x, now=now), ids)):
            if d is None or len(d) < 500: continue
            adv = (d.close * d.volume).tail(30).mean()
            if adv < cfg["universe"]["crypto_min_avg_dollar_volume_30d"]: continue
            if d.close.std() / d.close.mean() < 0.02: continue      # pegged / stable-like
            out[pid.replace("-USD", "")] = ("crypto", d)
    return out

def yahoo_history(ticker, now=None, start=0):
    p2 = int((now or dt.datetime.now(dt.timezone.utc)).timestamp())
    j = _get(f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}?period1={start}&period2={p2}&interval=1d")
    try:
        r = j["chart"]["result"][0]; q = r["indicators"]["quote"][0]
        idx = pd.to_datetime(pd.Series(r["timestamp"]), unit="s", utc=True).dt.normalize()
        d = pd.DataFrame({"t": idx, "open": q["open"], "high": q["high"], "low": q["low"], "close": q["close"], "volume": q.get("volume")})
        d = d.dropna(subset=["open","high","low","close"]).drop_duplicates("t").sort_values("t").reset_index(drop=True)
        return _closed(d, now)
    except Exception:
        return None

def yahoo_universe(cfg, now=None):
    u = cfg["universe"]; out = {}
    items = [(s + "=X", s, "forex") for s in u["yahoo_forex"]] + \
            [(t, n, "commodity") for t, n in u["yahoo_commodity"].items()] + \
            [(t, n, "index") for t, n in u["yahoo_index"].items()]
    for tk, name, cls in items:
        d = yahoo_history(tk, now=now, start=int(time.time()) - 86400 * 365 * 8)
        if d is not None and len(d) > 500: out[name] = (cls, d)
    return out

def coinbase_4h_universe(cfg4, now=None, workers=5):
    """Experimental 4-hour crypto bars: top-N Coinbase USD coins by 30d dollar volume, hourly candles resampled to 4h, closed bars only."""
    now = now or dt.datetime.now(dt.timezone.utc)
    prods = _get(f"{CB}/products") or []
    ids = [p["id"] for p in prods if p["quote_currency"] == "USD" and p["status"] == "online" and not p.get("trading_disabled") and p["base_currency"] not in STABLE]
    def adv(pid):
        r = _get(f"{CB}/products/{pid}/candles?granularity=86400&start={(now - dt.timedelta(days=31)):%Y-%m-%dT%H:%M:%SZ}&end={now:%Y-%m-%dT%H:%M:%SZ}")
        return pid, (sum(x[4] * x[5] for x in r) / len(r) if r else 0)
    with ThreadPoolExecutor(workers) as ex: stats = list(ex.map(adv, ids))
    top = [p for p, _ in sorted(stats, key=lambda x: -x[1])[:cfg4["top_n_by_dollar_volume"]]]
    def hist(pid):
        rows = []; end = now.replace(minute=0, second=0, microsecond=0); stop = end - dt.timedelta(days=cfg4["history_days"])
        while end > stop:
            start = end - dt.timedelta(hours=299)
            r = _get(f"{CB}/products/{pid}/candles?granularity=3600&start={start:%Y-%m-%dT%H:%M:%SZ}&end={end:%Y-%m-%dT%H:%M:%SZ}")
            if not r: break
            rows += r; end = start - dt.timedelta(hours=1); time.sleep(0.1)
        if len(rows) < 1000: return None
        d = pd.DataFrame(rows, columns=["t","low","high","open","close","volume"]); d["t"] = pd.to_datetime(d.t, unit="s", utc=True)
        d = d.drop_duplicates("t").set_index("t").sort_index()
        x = d.resample("4h").agg({"open":"first","high":"max","low":"min","close":"last","volume":"sum"}).dropna(subset=["open","close"]).reset_index()
        return x[x["t"] + pd.Timedelta(hours=4) <= pd.Timestamp(now)].reset_index(drop=True)      # closed 4h bars only
    out = {}
    with ThreadPoolExecutor(workers) as ex:
        for pid, d in zip(top, ex.map(hist, top)):
            if d is not None and len(d) > 400: out[pid.replace("-USD", "")] = ("crypto", d)
    return out
