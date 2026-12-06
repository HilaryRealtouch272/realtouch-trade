"""Chart-pattern engine (daily bars, no look-ahead).

Pivots come from an ATR zigzag: a swing high/low is only CONFIRMED once price has reversed by
zz_atr x ATR from it, so at bar t we only ever use information available at the close of t.
Six patterns are recognised from the last confirmed pivots; a setup fires on the first CLOSE
beyond the neckline. Entry is assumed at the NEXT bar's open (see simulate()).
"""
import numpy as np, pandas as pd

DEFAULTS = dict(
    zz_atr=2.5,          # swing size that confirms a pivot, in ATR units
    level_zz_atr=3.5,    # swing size for the "key level" pivots
    atr_n=14,
    db_tol=0.25,         # double top/bottom: the two extremes must be within this fraction of pattern height
    db_min_bars=8, db_max_bars=150,
    hs_shoulder_tol=0.6, hs_min_depth=0.25, hs_sym=(0.4, 2.5), hs_max_bars=220,
    cup_depth_pct=(0.10, 0.70), cup_rim_tol=0.18, cup_bars=(20, 200), cup_r2=0.45, cup_handle_max=0.5,
    expire=40,           # bars a formed pattern stays live waiting for the neckline break
    cooldown=10,         # bars between setups, same market and direction
    stop_buf_atr=0.25,
    min_stop_atr=0.5, max_stop_atr=8.0,
)

def atr_series(h, l, c, n=14):
    pc = np.r_[np.nan, c[:-1]]
    tr = np.nanmax(np.c_[h - l, np.abs(h - pc), np.abs(l - pc)], axis=1)
    tr[0] = h[0] - l[0]
    a = pd.Series(tr).rolling(n).mean().to_numpy()
    return a

def zigzag_pivots(h, l, atr, k):
    """Full pass; returns arrays (idx, price, type 1=high -1=low, conf_idx). Causal by construction."""
    P = []
    n = len(h); d = 0; hi = h[0]; hi_i = 0; lo = l[0]; lo_i = 0
    for t in range(n):
        thr = k * atr[t]
        if np.isnan(thr):
            if h[t] > hi: hi, hi_i = h[t], t
            if l[t] < lo: lo, lo_i = l[t], t
            continue
        if d == 0:
            if h[t] > hi: hi, hi_i = h[t], t
            if l[t] < lo: lo, lo_i = l[t], t
            if hi - l[t] >= thr and hi_i <= t:
                P.append((hi_i, hi, 1, t)); d = -1; lo, lo_i = l[t], t
            elif h[t] - lo >= thr:
                P.append((lo_i, lo, -1, t)); d = 1; hi, hi_i = h[t], t
        elif d == 1:
            if h[t] > hi: hi, hi_i = h[t], t
            elif hi - l[t] >= thr:
                P.append((hi_i, hi, 1, t)); d = -1; lo, lo_i = l[t], t
        else:
            if l[t] < lo: lo, lo_i = l[t], t
            elif h[t] - lo >= thr:
                P.append((lo_i, lo, -1, t)); d = 1; hi, hi_i = h[t], t
    return P

def _round_step(p):
    return 10 ** (np.floor(np.log10(max(p, 1e-12))) - 1)

def _r2_cup(c, i0, i1, up=True):
    y = c[i0:i1 + 1]
    if len(y) < 8: return 0.0, 0.0
    x = np.linspace(-1, 1, len(y))
    co = np.polyfit(x, y, 2)
    fit = np.polyval(co, x)
    ss = ((y - y.mean()) ** 2).sum()
    r2 = 1 - ((y - fit) ** 2).sum() / ss if ss > 0 else 0
    curv = co[0] if up else -co[0]
    return r2, curv

def detect(df, cfg=None, scales=(2.5,), return_watch=False):
    """df: columns t, open, high, low, close, volume. Returns DataFrame of setups (one row per fired setup)."""
    cfg = {**DEFAULTS, **(cfg or {})}
    t_ = df["t"].to_numpy(); o = df["open"].to_numpy(float); h = df["high"].to_numpy(float)
    l = df["low"].to_numpy(float); c = df["close"].to_numpy(float)
    v = df["volume"].to_numpy(float) if "volume" in df and df["volume"].notna().any() else np.zeros(len(df))
    n = len(df)
    atr = atr_series(h, l, c, cfg["atr_n"])
    sma200 = pd.Series(c).rolling(200).mean().to_numpy()
    vol20 = pd.Series(v).rolling(20).mean().shift(1).to_numpy()
    hi252 = pd.Series(h).rolling(252).max().shift(1).to_numpy()
    lo252 = pd.Series(l).rolling(252).min().shift(1).to_numpy()
    lvl = zigzag_pivots(h, l, atr, cfg["level_zz_atr"])
    lvl_idx = np.array([p[0] for p in lvl]); lvl_px = np.array([p[1] for p in lvl]); lvl_conf = np.array([p[3] for p in lvl])
    def row(t, s, neck, k):
        a = atr[t]; npx = neck
        m = (lvl_conf <= t) & (lvl_idx < s["start"]) & (lvl_idx >= t - 300)
        touches = int((np.abs(lvl_px[m] - npx) <= 0.75 * a).sum()) if m.any() else 0
        step = _round_step(npx)
        rd = min(abs(npx - round(npx / step) * step), abs(npx - round(npx / (step * 5)) * step * 5)) / a
        ext = (npx - hi252[t]) / a if s["dir"] == 1 else (lo252[t] - npx) / a
        p0 = max(s["start"] - 60, 0)
        return dict(
            idx=t, t=t_[t], kind=s["kind"], dir=s["dir"], scale=k, neck=float(npx), stop=float(s["stop"]),
            height=float(s["height"]), atr=float(a), close=float(c[t]),
            stop_atr=abs(c[t] - s["stop"]) / a, height_atr=s["height"] / a, bars_pat=t - s["start"], bars_wait=t - s["t0"],
            touches=touches, round_atr=rd, ext_atr=float(ext) if not np.isnan(ext) else np.nan,
            sma_side=(1 if c[t] > sma200[t] else -1) if not np.isnan(sma200[t]) else 0,
            sma_slope=float((sma200[t] - sma200[t - 20]) / a) if t >= 220 and not np.isnan(sma200[t - 20]) else 0.0,
            vol_ratio=float(v[t] / vol20[t]) if vol20[t] and not np.isnan(vol20[t]) and vol20[t] > 0 else np.nan,
            prior_trend=float((c[s["start"]] - c[p0]) / a), neck_slope=float((s["n2"] - s["n1"]) / max(s["i2"] - s["i1"], 1) / a),
            break_atr=float((c[t] - neck) / a * s["dir"]),
        )
    out = []; watch = []
    for k in scales:
        P = []        # confirmed pivots so far (idx, price, type, conf)
        pending = []
        last_fire = {1: -999, -1: -999}
        d = 0; hi = h[0]; hi_i = 0; lo = l[0]; lo_i = 0
        for t in range(n):
            a = atr[t]
            thr = k * a if not np.isnan(a) else np.nan
            newp = None
            if np.isnan(thr):
                if h[t] > hi: hi, hi_i = h[t], t
                if l[t] < lo: lo, lo_i = l[t], t
            elif d == 0:
                if h[t] > hi: hi, hi_i = h[t], t
                if l[t] < lo: lo, lo_i = l[t], t
                if hi - l[t] >= thr: newp = (hi_i, hi, 1, t); d = -1; lo, lo_i = l[t], t
                elif h[t] - lo >= thr: newp = (lo_i, lo, -1, t); d = 1; hi, hi_i = h[t], t
            elif d == 1:
                if h[t] > hi: hi, hi_i = h[t], t
                elif hi - l[t] >= thr: newp = (hi_i, hi, 1, t); d = -1; lo, lo_i = l[t], t
            else:
                if l[t] < lo: lo, lo_i = l[t], t
                elif h[t] - lo >= thr: newp = (lo_i, lo, -1, t); d = 1; hi, hi_i = h[t], t
            if newp is not None:
                P.append(newp)
                _form(P, c, atr, t, cfg, pending, k)
            # triggers
            keep = []
            for s in pending:
                if t <= s["t0"]:
                    keep.append(s); continue
                if t - s["t0"] > cfg["expire"]:
                    continue
                neck = s["n1"] + (s["n2"] - s["n1"]) * (t - s["i1"]) / max(s["i2"] - s["i1"], 1) if s["i2"] != s["i1"] else s["n1"]
                if s["dir"] == 1:
                    if c[t] < s["stop_ref"]: continue          # invalidated: closed beyond the pattern low
                    fired = c[t] > neck
                else:
                    if c[t] > s["stop_ref"]: continue
                    fired = c[t] < neck
                if not fired:
                    keep.append(s); continue
                if t - last_fire[s["dir"]] < cfg["cooldown"] or np.isnan(a):
                    continue
                stop = s["stop"]; dist = abs(c[t] - stop)
                if not (cfg["min_stop_atr"] * a <= dist <= cfg["max_stop_atr"] * a):
                    continue
                last_fire[s["dir"]] = t
                out.append(row(t, s, neck, k))
            pending = keep
        if return_watch and n > 5 and not np.isnan(atr[n - 1]):
            tl = n - 1
            for s in pending:
                if tl - s["t0"] > cfg["expire"]: continue
                neck = s["n1"] + (s["n2"] - s["n1"]) * (tl - s["i1"]) / max(s["i2"] - s["i1"], 1) if s["i2"] != s["i1"] else s["n1"]
                if s["dir"] == 1 and c[tl] < s["stop_ref"]: continue
                if s["dir"] == -1 and c[tl] > s["stop_ref"]: continue
                r = row(tl, s, neck, k); r["dist_atr"] = abs(neck - c[tl]) / atr[tl]
                watch.append(r)
    if return_watch:
        return pd.DataFrame(out), pd.DataFrame(watch)
    return pd.DataFrame(out)

def _form(P, c, atr, t, cfg, pending, k):
    """A pivot was just confirmed at bar t: register any pattern that now exists (not yet broken)."""
    n = len(P)
    last = P[-1]; ty = last[2]
    a = atr[t]
    buf = cfg["stop_buf_atr"] * a
    def add(kind, dr, i1, n1, i2, n2, stop, stop_ref, height, start):
        # skip if already through the neckline
        neck_now = n1 + (n2 - n1) * (t - i1) / max(i2 - i1, 1) if i2 != i1 else n1
        if (dr == 1 and c[t] > neck_now) or (dr == -1 and c[t] < neck_now): return
        if height <= 0: return
        pending.append(dict(kind=kind, dir=dr, i1=i1, n1=n1, i2=i2, n2=n2, stop=stop, stop_ref=stop_ref,
                            height=height, start=start, t0=t))
    if ty == -1:   # last pivot is a LOW -> bullish candidates
        if n >= 3:   # double bottom L,H,L
            (i1, p1, t1, _), (im, pm, tm, _), (i2, p2, t2, _) = P[-3], P[-2], P[-1]
            if t1 == -1 and tm == 1:
                ht = pm - min(p1, p2)
                if abs(p1 - p2) <= cfg["db_tol"] * ht and cfg["db_min_bars"] <= i2 - i1 <= cfg["db_max_bars"]:
                    add("double_bottom", 1, im, pm, im, pm, min(p1, p2) - buf, min(p1, p2) - buf, ht, i1)
        if n >= 5:   # inverse H&S  L,H,L(head),H,L
            (i1, p1, *_), (ih1, ph1, *_), (ih, ph, *_), (ih2, ph2, *_), (i3, p3, *_) = P[-5], P[-4], P[-3], P[-2], P[-1]
            if P[-5][2] == -1 and P[-4][2] == 1:
                neck_h = ph1 + (ph2 - ph1) * (ih - ih1) / max(ih2 - ih1, 1)
                depth = neck_h - ph
                if depth >= cfg["hs_min_depth"] * 4 * a and ph < p1 - cfg["hs_min_depth"] * depth and ph < p3 - cfg["hs_min_depth"] * depth \
                        and abs(p1 - p3) <= cfg["hs_shoulder_tol"] * depth and i3 - i1 <= cfg["hs_max_bars"]:
                    r = (ih - i1) / max(i3 - ih, 1)
                    if cfg["hs_sym"][0] <= r <= cfg["hs_sym"][1]:
                        add("inverse_hs", 1, ih1, ph1, ih2, ph2, p3 - buf, ph - buf, depth, i1)
        if n >= 4:   # cup & handle H,L,H,L(handle)
            (i1, p1, t1, _), (ib, pb, tb, _), (i2, p2, t2, _), (ih, ph, th, _) = P[-4], P[-3], P[-2], P[-1]
            if t1 == 1 and tb == -1:
                rim = max(p1, p2); depth = min(p1, p2) - pb
                dur = i2 - i1
                if depth > 0 and cfg["cup_depth_pct"][0] <= depth / min(p1, p2) <= cfg["cup_depth_pct"][1] \
                        and abs(p1 - p2) <= cfg["cup_rim_tol"] * depth and cfg["cup_bars"][0] <= dur <= cfg["cup_bars"][1] \
                        and 0.25 <= (ib - i1) / dur <= 0.75 \
                        and ph >= pb + (1 - cfg["cup_handle_max"]) * depth and (ih - i2) <= 0.5 * dur and ph < p2:
                    r2, cv = _r2_cup(c, i1, i2, True)
                    if r2 >= cfg["cup_r2"] and cv > 0:
                        add("cup_handle", 1, i2, rim, i2, rim, ph - buf, ph - buf, rim - pb, i1)
    else:          # last pivot is a HIGH -> bearish candidates
        if n >= 3:
            (i1, p1, t1, _), (im, pm, tm, _), (i2, p2, t2, _) = P[-3], P[-2], P[-1]
            if t1 == 1 and tm == -1:
                ht = max(p1, p2) - pm
                if abs(p1 - p2) <= cfg["db_tol"] * ht and cfg["db_min_bars"] <= i2 - i1 <= cfg["db_max_bars"]:
                    add("double_top", -1, im, pm, im, pm, max(p1, p2) + buf, max(p1, p2) + buf, ht, i1)
        if n >= 5:
            (i1, p1, *_), (il1, pl1, *_), (ih, ph, *_), (il2, pl2, *_), (i3, p3, *_) = P[-5], P[-4], P[-3], P[-2], P[-1]
            if P[-5][2] == 1 and P[-4][2] == -1:
                neck_h = pl1 + (pl2 - pl1) * (ih - il1) / max(il2 - il1, 1)
                depth = ph - neck_h
                if depth >= cfg["hs_min_depth"] * 4 * a and ph > p1 + cfg["hs_min_depth"] * depth and ph > p3 + cfg["hs_min_depth"] * depth \
                        and abs(p1 - p3) <= cfg["hs_shoulder_tol"] * depth and i3 - i1 <= cfg["hs_max_bars"]:
                    r = (ih - i1) / max(i3 - ih, 1)
                    if cfg["hs_sym"][0] <= r <= cfg["hs_sym"][1]:
                        add("head_shoulders", -1, il1, pl1, il2, pl2, p3 + buf, ph + buf, depth, i1)
        if n >= 4:   # inverse cup L,H,L,H(handle)
            (i1, p1, t1, _), (ib, pb, tb, _), (i2, p2, t2, _), (ih, ph, th, _) = P[-4], P[-3], P[-2], P[-1]
            if t1 == -1 and tb == 1:
                rim = min(p1, p2); depth = pb - max(p1, p2)
                dur = i2 - i1
                if depth > 0 and cfg["cup_depth_pct"][0] <= depth / pb <= cfg["cup_depth_pct"][1] \
                        and abs(p1 - p2) <= cfg["cup_rim_tol"] * depth and cfg["cup_bars"][0] <= dur <= cfg["cup_bars"][1] \
                        and 0.25 <= (ib - i1) / dur <= 0.75 \
                        and ph <= pb - (1 - cfg["cup_handle_max"]) * depth and (ih - i2) <= 0.5 * dur and ph > p2:
                    r2, cv = _r2_cup(c, i1, i2, False)
                    if r2 >= cfg["cup_r2"] and cv > 0:
                        add("inverse_cup", -1, i2, rim, i2, rim, ph + buf, ph + buf, pb - rim, i1)

# ---------------------------------------------------------------- trade simulation
def simulate(df, setups, cost_pct, target_mode="measured", rr=2.0, max_hold=40, target_cap_r=None):
    """Next-open entry. Stop checked before target inside a bar (conservative). Returns setups + r_gross, r_net, exit info."""
    if setups.empty: return setups
    o = df["open"].to_numpy(float); h = df["high"].to_numpy(float); l = df["low"].to_numpy(float); c = df["close"].to_numpy(float)
    n = len(df); rows = []
    for s in setups.itertuples():
        e = s.idx + 1
        if e >= n: continue
        entry = o[e]; d = s.dir; stop = s.stop
        risk = (entry - stop) * d
        if risk <= 0: continue
        if target_mode == "measured": tgt_dist = s.height
        else: tgt_dist = rr * risk
        if target_cap_r is not None: tgt_dist = min(tgt_dist, target_cap_r * risk)
        tgt = entry + d * tgt_dist
        exit_px = None; why = "time"; bars = 0
        last = min(e + max_hold, n - 1)
        for j in range(e, last + 1):
            bars = j - e
            if d == 1:
                if o[j] <= stop: exit_px, why = o[j], "stop"; break
                if l[j] <= stop: exit_px, why = stop, "stop"; break
                if o[j] >= tgt: exit_px, why = o[j], "target"; break
                if h[j] >= tgt: exit_px, why = tgt, "target"; break
            else:
                if o[j] >= stop: exit_px, why = o[j], "stop"; break
                if h[j] >= stop: exit_px, why = stop, "stop"; break
                if o[j] <= tgt: exit_px, why = o[j], "target"; break
                if l[j] <= tgt: exit_px, why = tgt, "target"; break
        if exit_px is None: exit_px = c[last]
        rg = (exit_px - entry) * d / risk
        cost_r = cost_pct / 100.0 * entry / risk
        r = s._asdict(); r.update(entry=entry, exit=exit_px, why=why, hold=bars, risk_pct=risk / entry * 100,
                                  rr_plan=tgt_dist / risk, r_gross=rg, r_net=rg - cost_r)
        rows.append(r)
    return pd.DataFrame(rows).drop(columns=["Index"], errors="ignore")
