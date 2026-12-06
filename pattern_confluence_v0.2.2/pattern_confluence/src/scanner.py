"""Live scan: new confluence setups on the last closed bar, plus a watchlist of patterns waiting for their breakout."""
import json, os, numpy as np, pandas as pd
from patterns import detect, simulate, DEFAULTS

def tighten_stop(row, cfg):
    """Stop = neckline -/+ K ATR, but never wider than the pattern stop. Returns the row with new stop and stop_atr (or None if invalid)."""
    k = cfg["exit"]["stop_neck_atr"]; d = row["dir"]
    tight = row["neck"] - d * k * row["atr"]
    stop = max(row["stop"], tight) if d == 1 else min(row["stop"], tight)
    if (row["close"] - stop) * d <= 0: return None
    r = dict(row); r["stop"] = float(stop); r["stop_atr"] = abs(row["close"] - stop) / row["atr"]
    return r

def passes(row, rule):
    if row["touches"] < rule["min_prior_level_touches"]: return False
    if rule["require_with_200sma"] and row["sma_side"] != row["dir"]: return False
    if rule.get("require_prior_opposite_trend") and not (row["prior_trend"] * row["dir"] < 0): return False
    return rule["min_stop_atr"] <= row["stop_atr"] <= rule["max_stop_atr"]

def tradable(row, rule):
    """Traditional markets (forex, commodities, indices): long only. Shorts there are logged as shadow trades."""
    return not (rule.get("traditional_long_only") and row["cls"] != "crypto" and row["dir"] == -1)

def scan_market(name, cls, df, cfg):
    s, w = detect(df, scales=tuple(cfg["scales_atr"]), return_watch=True)
    n = len(df); new = []; watch = []
    if len(s):
        for r in s[s.idx == n - 1].sort_values("scale").to_dict("records"):
            r["cls"] = cls; r = tighten_stop(r, cfg)
            if r is not None and passes(r, cfg["rule"]): new.append(r)
    if len(w):
        for r in w.to_dict("records"):
            r["cls"] = cls; r = tighten_stop(r, cfg)
            if r is None or not passes(r, cfg["rule"]) or r["dist_atr"] > 3.0: continue
            watch.append(r)
    def dedupe(rows):
        seen = {};
        for r in rows:
            k = (r["dir"], r["kind"])
            if k not in seen: seen[k] = r
        return list(seen.values())
    for r in new + watch: r["market"] = name; r["cls"] = cls; r["tradable"] = tradable(r, cfg["rule"])
    return dedupe(new), dedupe(watch), df["t"].iloc[-1]

def size(equity, risk_pct, entry, stop, dir_, cfg):
    risk = abs(entry - stop)
    mult = cfg["risk"]["shorts_risk_multiplier"] if dir_ == -1 else 1.0
    return equity * risk_pct / 100.0 * mult / risk

def to_signal(r, cfg, equity):
    d = r["dir"]; entry = r["close"]                     # reference; real fill is the NEXT bar's open
    tgt = entry + d * r["height"] * cfg["exit"]["target_multiple"]
    risk = abs(entry - r["stop"])
    return dict(market=r["market"], class_=r["cls"], side="LONG" if d == 1 else "SHORT", pattern=r["kind"], scale_atr=r["scale"],
                signal_bar=(str(pd.Timestamp(r["t"]).date()) if cfg.get("tf", "1d") == "1d" else pd.Timestamp(r["t"]).strftime("%Y-%m-%d %H:%M")), tradable=bool(r.get("tradable", True)), ref_entry=r["close"], neckline=r["neck"], stop=r["stop"], target=tgt,
                rr_planned=abs(tgt - entry) / risk, stop_atr=round(r["stop_atr"], 2), touches=r["touches"],
                vol_ratio=None if pd.isna(r["vol_ratio"]) else round(r["vol_ratio"], 2),
                units=size(equity, cfg["risk"]["risk_pct_per_trade"], entry, r["stop"], d, cfg),
                time_exit_bars=cfg["exit"]["max_hold_bars"])

def run_scan(universe, cfg, equity=10000.0):
    sig, watch, last = [], [], {}
    for name, (cls, df) in universe.items():
        try:
            n_, w_, lt = scan_market(name, cls, df, cfg)
        except Exception as e:
            print("scan error", name, repr(e)[:80]); continue
        sig += n_; watch += w_; last[name] = lt
    sigs = [to_signal(r, cfg, equity) for r in sig]
    wl = []
    for r in watch:
        if not r.get("tradable", True): continue
        wl.append(dict(market=r["market"], class_=r["cls"], side="LONG" if r["dir"] == 1 else "SHORT", pattern=r["kind"],
                       trigger=("close above " if r["dir"] == 1 else "close below ") + f"{r['neck']:.6g}", neckline=r["neck"], stop=r["stop"],
                       dist_atr=round(r["dist_atr"], 2), touches=r["touches"], stop_atr=round(r["stop_atr"], 2)))
    wl.sort(key=lambda x: x["dist_atr"])
    return sigs, wl, last
