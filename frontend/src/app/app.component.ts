// @ts-nocheck
// Ported directly from the original static site's app.js, kept as plain
// imperative DOM code (not Angular templates/bindings) so behaviour and
// markup stay pixel-for-pixel identical. Live market data comes from the
// .NET backend's /api/signals/* endpoints (the real Strategy/ engine, not
// the old /api/setups v1 heuristic) - the backend holds the Bybit/Twelve
// Data calls and keys server-side, never exposed to the browser.
import { AfterViewInit, Component } from '@angular/core';
import { bindAppInstall } from './app-install';
import { bindAppNotifications } from './app-notifications';
import { bindSignalNotificationDetails } from './signal-notification-details';

const API_BASE = 'http://localhost:5266';

// One row per tradeable instrument. Mirrors backend/Models/SetupDefinition.cs's
// Instruments list exactly (same baseId, same timeframe suffixes) so ids match
// and live data hydrates onto the right card.
const instruments = [
  // The former separate BTC/USD & ETH/USD "Crypto Spot" rows were removed -
  // Coinbase (the real data source since Bybit got geo-blocked on GitHub
  // Actions, see backend/Models/SetupDefinition.cs) has no perpetual-futures
  // product, so those rows were pulling the exact same real feed as these
  // USDT ones: a genuine duplicate, not a second real instrument.
  { baseId: "btc-f", symbol: "BTC/USDT", name: "Bitcoin Perpetual", group: "Crypto Futures", icon: "₿", decimals: 0, tv: "BINANCE:BTCUSDT.P" },
  { baseId: "eth-f", symbol: "ETH/USDT", name: "Ether Perpetual", group: "Crypto Futures", icon: "Ξ", decimals: 0, tv: "BINANCE:ETHUSDT.P" },
  // Confirmed live and trading-enabled on Coinbase Exchange (CAKE-USD,
  // status "online") before adding.
  { baseId: "cake-f", symbol: "CAKE/USDT", name: "PancakeSwap Perpetual", group: "Crypto Futures", icon: "CAKE", decimals: 3, tv: "BINANCE:CAKEUSDT.P" },
  { baseId: "sol-f", symbol: "SOL/USDT", name: "Solana Perpetual", group: "Crypto Futures", icon: "◎", decimals: 2, tv: "BINANCE:SOLUSDT.P" },
  { baseId: "eurusd", symbol: "EUR/USD", name: "Euro / US Dollar", group: "FX", icon: "€", decimals: 4, tv: "OANDA:EURUSD" },
  { baseId: "gbpusd", symbol: "GBP/USD", name: "British Pound / US Dollar", group: "FX", icon: "£", decimals: 4, tv: "OANDA:GBPUSD" },
  { baseId: "gbpjpy", symbol: "GBP/JPY", name: "British Pound / Yen", group: "FX", icon: "¥", decimals: 2, tv: "OANDA:GBPJPY" },
  { baseId: "gold", symbol: "XAU/USD", name: "Gold Spot", group: "Metals", icon: "Au", decimals: 1, tv: "OANDA:XAUUSD" },
  { baseId: "silver", symbol: "XAG/USD", name: "Silver CFD", group: "Metals", icon: "Ag", decimals: 3, tv: "OANDA:XAGUSD" },
  { baseId: "wti", symbol: "WTI/USD", name: "WTI Crude CFD", group: "Energy", icon: "WTI", decimals: 2, tv: "TVC:USOIL" },
  { baseId: "brent", symbol: "BRENT/USD", name: "Brent Crude CFD", group: "Energy", icon: "BR", decimals: 2, tv: "TVC:UKOIL" },
  { baseId: "spx", symbol: "SPX/USD", name: "S&P 500 CFD", group: "Indices", icon: "SPX", decimals: 2, tv: "SP:SPX" },
];

// Must match backend/Models/SetupDefinition.cs's TimeframeSuffix mapping exactly.
const timeframes = [
  { label: "Weekly", suffix: "w" },
  { label: "Daily", suffix: "d" },
  { label: "4H", suffix: "4h" },
  { label: "1H", suffix: "1h" },
  { label: "15m", suffix: "15m" },
];

// Every instrument gets analysis under every timeframe. All quantitative
// fields start neutral/empty (never fabricated) - hydrateSignals() (below)
// replaces them with the REAL Strategy/ engine's output via /api/signals/*,
// or an honest failure reason, once the backend responds. Nothing here is
// invented "demo" analysis. `hydrated` distinguishes "never scanned yet"
// from "scanned, no qualifying setup" - both look quiet, but only one of
// them means the backend actually looked.
const setups = instruments.flatMap(inst => timeframes.map(tf => ({
  id: `${inst.baseId}-${tf.suffix}`,
  symbol: inst.symbol, name: inst.name, group: inst.group, icon: inst.icon,
  timeframe: tf.label, tvSymbol: inst.tv, decimals: inst.decimals,
  comingSoon: !!inst.comingSoon,
  hydrated: false, stale: false, cachedAtMs: 0, triggered: false,
  live: false, liveSource: null, liveError: null,
  direction: "Neutral", condition: inst.comingSoon ? "Coming soon" : "Not yet scanned",
  conditionFamily: "Unscanned", grade: null,
  score: 0, scoreThreshold: 100, rr: 0, price: 0,
  // Every model's own live score this scan, not just whichever one (if
  // any) actually qualified - section 9's diagnostics, surfaced in real
  // time rather than only ever visible after a full qualification.
  modelScores: [],
  scoreFloorNote: null,
  entry: 0, stop: 0, target: 0, tp1: 0, tp3: 0, updated: 0,
  levels: [["—", "—", "Awaiting live data"]],
  confluences: [],
  reasoning: inst.comingSoon
    ? "This market isn't live yet - it's waiting on a reliable free data source and will be enabled without changing its id or position once one is wired up."
    : "Awaiting live data…"
})));

const groupMeta = {
  "All Markets": { color: "#52d49c" },
  "Crypto Futures": { color: "#c78cff" },
  FX: { color: "#58d8ce" },
  Metals: { color: "#efb95d" },
  Energy: { color: "#ff8d6b" },
  Indices: { color: "#79aaff" }
};

// Watchlist/comparison are meaningful user choices, not disposable UI state -
// persisted so a page reload (a dev-server hot-reload, a real refresh, a
// closed tab) doesn't silently discard them.
function loadPersistedIds(key: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(raw) ? raw.filter(x => typeof x === "string") : [];
  } catch { return []; }
}
function savePersistedIds(key: string, ids: string[]) {
  try { localStorage.setItem(key, JSON.stringify(ids)); } catch { /* storage unavailable - state stays in-memory only */ }
}

// A refresh shouldn't dump you back on Weekly if you were looking at 4H -
// same reasoning as the watchlist/comparison persistence above.
const TIMEFRAME_LABELS = ["Weekly", "Daily", "4H", "1H", "15m"];
function loadPersistedTimeframe() {
  try {
    const saved = localStorage.getItem("rst_timeframe");
    return TIMEFRAME_LABELS.includes(saved) ? saved : "Weekly";
  } catch { return "Weekly"; }
}
function savePersistedTimeframe(timeframe) {
  try { localStorage.setItem("rst_timeframe", timeframe); } catch { /* storage unavailable - state stays in-memory only */ }
}

// Country -> IANA timezone, for the "your timezone" selector - covers the
// major trading-session regions plus a spread of common non-market
// countries so most viewers can find their own. Real IANA zone names only
// (never a fixed UTC offset), so DST is handled correctly by the browser's
// own Intl engine rather than being hardcoded and going stale twice a year.
const TIMEZONE_OPTIONS = [
  { label: "United Kingdom (London)", zone: "Europe/London" },
  { label: "United States - Eastern (New York)", zone: "America/New_York" },
  { label: "United States - Central (Chicago)", zone: "America/Chicago" },
  { label: "United States - Pacific (Los Angeles)", zone: "America/Los_Angeles" },
  { label: "Nigeria (Lagos)", zone: "Africa/Lagos" },
  { label: "South Africa (Johannesburg)", zone: "Africa/Johannesburg" },
  { label: "Ghana (Accra)", zone: "Africa/Accra" },
  { label: "Kenya (Nairobi)", zone: "Africa/Nairobi" },
  { label: "Egypt (Cairo)", zone: "Africa/Cairo" },
  { label: "United Arab Emirates (Dubai)", zone: "Asia/Dubai" },
  { label: "India (Mumbai/Delhi)", zone: "Asia/Kolkata" },
  { label: "Singapore", zone: "Asia/Singapore" },
  { label: "Japan (Tokyo)", zone: "Asia/Tokyo" },
  { label: "China (Shanghai)", zone: "Asia/Shanghai" },
  { label: "Australia (Sydney)", zone: "Australia/Sydney" },
  { label: "Germany (Berlin)", zone: "Europe/Berlin" },
  { label: "France (Paris)", zone: "Europe/Paris" },
  { label: "Canada - Eastern (Toronto)", zone: "America/Toronto" },
  { label: "Brazil (Sao Paulo)", zone: "America/Sao_Paulo" },
  { label: "UTC", zone: "Etc/UTC" }
];

function loadPersistedTimezone() {
  try {
    const saved = localStorage.getItem("rst_timezone");
    if (saved && TIMEZONE_OPTIONS.some(t => t.zone === saved)) return saved;
  } catch { /* storage unavailable */ }
  // Honest default: the browser's own detected zone if it's real, else UTC -
  // never silently assume a specific country.
  try {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return detected || "Etc/UTC";
  } catch { return "Etc/UTC"; }
}
function savePersistedTimezone(zone) {
  try { localStorage.setItem("rst_timezone", zone); } catch { /* storage unavailable - state stays in-memory only */ }
}

// Every ledger/qualification timestamp displayed to the user goes through
// this, so switching the selector immediately re-renders everything in the
// newly chosen zone rather than only affecting the personal clock readout.
function formatInUserTimezone(value) {
  try {
    return new Date(value).toLocaleString("en-GB", { timeZone: state.timezone });
  } catch {
    return new Date(value).toLocaleString("en-GB"); // unknown/unsupported zone - fall back to the browser's own
  }
}

const state = {
  market: "All Markets",
  timeframe: loadPersistedTimeframe(),
  timezone: loadPersistedTimezone(),
  condition: "all",
  search: "",
  sort: "score",
  selected: "gold-w",
  comparison: loadPersistedIds("rst_comparison"),
  watchlist: loadPersistedIds("rst_watchlist"),
  scenario: "Base",
  catalyst: "Unchecked",
  overlayVisible: true,
  // "all" = normal market/timeframe-filtered browsing; "watchlist"/"compare"
  // switch the setup list to show only starred/comparison-selected setups,
  // driven by the matching sidebar nav item.
  view: "all"
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function formatPrice(value, decimals) {
  return Number(value).toLocaleString("en-GB", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function directionClass(direction) { return direction.toLowerCase(); }
function scoreColor(score) { return score >= 80 ? "var(--green)" : score >= 70 ? "var(--amber)" : "var(--red)"; }

const tradingViewIntervals = { Weekly: "W", Daily: "D", "4H": "240", "1H": "60", "15m": "15" };

// --- Live data: the REAL Strategy/ engine via /api/signals/* (not the old
// v1 heuristic). The backend holds the Bybit / Twelve Data calls and keys
// server-side. Crypto (Bybit) has no daily quota, so it polls fast and
// scans all 5 timeframes in one call; Twelve Data's free tier caps at 800
// credits/key/day AND ~8 req/min/key, and the real engine can make up to 3
// sequential calls per (instrument, timeframe) evaluation (main candle +
// up to 2 HTF-context fetches, the latter cached), so FX/Metals polls one
// timeframe at a time on its own cadence via ?timeframe=, matching how fast
// that timeframe's candles actually close (e.g. 15m polls every 10 min, not
// every hour) instead of one blanket interval for everything. A localStorage
// guard also stops multiple open tabs from each polling independently and
// multiplying real request volume against that shared quota.
function shouldPoll(key: string, minIntervalMs: number): boolean {
  try {
    const last = Number(localStorage.getItem(key) || 0);
    if (Date.now() - last < minIntervalMs) return false;
    localStorage.setItem(key, String(Date.now()));
    return true;
  } catch {
    return true; // localStorage unavailable - fail open rather than never polling
  }
}

function markPolled(key: string) {
  try { localStorage.setItem(key, String(Date.now())); } catch { /* ignore */ }
}

// Grades come straight from Strategy/ConfluenceScore.cs's real 100-point
// model (A+ >=90, A >=85, B >=75, Tracking >=65, else "No setup") - "qualified"
// here means the same thing that model means by it, not an arbitrary frontend rule.
const QUALIFIED_GRADES = new Set(["A+", "A", "B"]);
// "No setup" and "Tracking" are lifecycle STATUSES, not letter grades - real
// QA finding: showing them under a field literally labeled "Grade" read as
// if the app were grading a setup that doesn't have a grade yet. Every
// letter grade happens to also be a qualified one right now, so this
// reuses QUALIFIED_GRADES rather than maintaining a second identical set.
function isLetterGrade(grade) { return QUALIFIED_GRADES.has(grade); }

// PascalCase enum names ("TrendingBullish") -> readable display text and a
// coarser family used for the Market Condition filter dropdown (whose options
// are Trending/Ranging/Breakout/Reversal - one family covers both the
// bullish and bearish variant of a condition).
function formatEnumName(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}
function conditionFamily(rawCondition: string): string {
  if (rawCondition.startsWith("Trending")) return "Trending";
  if (rawCondition.startsWith("Breakout")) return "Breakout";
  if (rawCondition === "ReversalDeveloping") return "Reversal";
  if (rawCondition === "Ranging") return "Ranging";
  return "Neutral";
}

function buildLevelRows(setup, signal) {
  const rows = [
    ["Entry", formatPrice(setup.entry, setup.decimals), "Real computed entry zone (preferred entry)"],
    ["Stop", formatPrice(setup.stop, setup.decimals), signal.invalidationConditions || "Computed stop"],
    ["TP1", formatPrice(setup.tp1, setup.decimals), "First partial-profit objective"],
    ["TP2 (R:R target)", formatPrice(setup.target, setup.decimals), "Reward-to-risk is quoted against this objective"],
    ["TP3", formatPrice(setup.tp3, setup.decimals), "Final extended objective"]
  ];
  for (const level of signal.keyLevels || []) {
    const value = level.upper === level.lower ? level.upper : (level.upper + level.lower) / 2;
    rows.push([
      formatEnumName(level.type),
      formatPrice(value, setup.decimals),
      `${level.timeframe} · ${level.mitigated ? "mitigated" : "unmitigated"}${level.invalidated ? " · invalidated" : ""} · ${level.reactionCount} reaction(s)`
    ]);
  }
  return rows;
}

// Only a small, known set of `reason` strings mean the engine actually ran
// on good data and honestly found nothing worth trading this scan (see
// SignalOrchestrator.cs's non-exception `return new OrchestratorResult(false, ...)`
// sites). Anything else - "Data unavailable or stale...", or an arbitrary
// caught-exception message - means the scan itself didn't really happen,
// so THAT is what should keep showing last-known data as stale, not an
// ordinary "no setup this time" outcome.
//
// Regression: the independent per-model evaluation rewrite's actual "no
// setup" reasons are "No model qualified this scan - closest was..." and
// "<StrategyId>: No valid entry/stop/target could be computed..." (the
// model name is PREPENDED) - neither is a prefix match against the plain
// "No valid entry/stop/target could be computed" string this list used to
// carry, and "No model qualified this scan" wasn't listed at all. Both
// silently fell into the "real fetch failure" branch instead, which kept
// showing a real STOPPED-OUT trade's entry/stop/grade as if it were still
// a live, pending setup - checked with `includes`, not `startsWith`, so
// the model-name prefix on the second string doesn't break the match.
const GENUINE_NO_SETUP_PREFIXES = [
  "No setup model's precondition is met",
  "No model qualified this scan",
  "Hard economic-calendar veto active",
  "No valid entry/stop/target could be computed"
];
function isGenuineNoSetupReason(reason) {
  return typeof reason === "string" && GENUINE_NO_SETUP_PREFIXES.some(p => reason.includes(p));
}

// AllEvaluations carries every one of the 4 setup models' own independent
// score this scan (section 4.7-4.8: qualified AND rejected candidates are
// both recorded) - present whenever the engine actually ran the model
// loop, regardless of whether any of them qualified. Surfacing all four,
// not just whichever one happened to qualify (or the single closest one),
// is what makes "how close" real-time rather than only visible after a
// full qualification.
function normalizeModelScores(allEvaluations) {
  return (allEvaluations || [])
    .map(e => ({
      model: e.strategyId, score: e.score, threshold: e.threshold, grade: e.grade,
      detected: e.detected, mandatoryGatesPassed: e.mandatoryGatesPassed,
      // e.candidate itself is withheld (null) by the backend whenever
      // mandatory gates failed - its entry/stop/target plan is never real
      // in that case. But e.direction is populated independently, the
      // moment a model detects anything at all, regardless of whether
      // gates or score later fail - the actual bias this score was
      // computed against. Reading from e.candidate.direction here used to
      // silently come back null for almost every near-miss, since gates
      // fail far more often than they pass.
      direction: e.direction || null,
      // The backend's own Grade is computed from points ALONE (GradeFor),
      // independent of MandatoryGatesPassed - a model can score 85 points
      // (a genuine "A" by the formula) while a real structural precondition
      // still fails, meaning it never actually qualified. Qualified mirrors
      // StrategyEvaluation.Qualified exactly: Detected && MandatoryGatesPassed
      // && Score >= Threshold - the only thing safe to treat as "this could
      // have been a live trade."
      qualified: e.detected && e.mandatoryGatesPassed && e.score >= e.threshold
    }))
    .sort((a, b) => b.score - a.score);
}

// One entry in the /api/signals/* response array: { success, signal, reason,
// instrumentSymbol, timeframe }. Matched back onto the local setups array by
// symbol + timeframe label (both catalogs are built from the same source of
// truth - backend/Models/SetupDefinition.cs - so the strings line up exactly).
function applySignalResult(result) {
  const setup = setups.find(s => s.symbol === result.instrumentSymbol && s.timeframe === result.timeframe);
  if (!setup) return;

  if (result.lastClosedCandleUtc) setup.lastClosedCandleUtc = result.lastClosedCandleUtc;
  if (result.success && result.signal) {
    const signal = result.signal;
    setup.hydrated = true;
    setup.stale = false;
    setup.live = true;
    setup.liveSource = result.candleProvider || signal.dataProvider;
    setup.liveError = null;
    setup.direction = signal.direction;
    setup.condition = formatEnumName(signal.condition);
    setup.conditionFamily = conditionFamily(signal.condition);
    setup.grade = signal.grade;
    setup.score = signal.setupQualityScore;
    setup.rr = Number(signal.rewardToRisk) || 0;
    setup.price = Number(signal.livePrice) || 0;
    setup.entry = Number(signal.preferredEntry) || 0;
    setup.triggered = signal.triggered === true;
    setup.stop = Number(signal.stop) || 0;
    setup.tp1 = Number(signal.tp1) || 0;
    setup.target = Number(signal.tp2) || 0; // R:R is quoted against TP2 - see EntryStopTarget.cs
    setup.tp3 = Number(signal.tp3) || 0;
    setup.confluences = (signal.confluenceFamilies || [])
      .filter(f => f.points > 0)
      .sort((a, b) => b.points - a.points)
      .map(f => `${f.family} (${f.points}/${f.maxPoints}): ${f.basis}`);
    setup.reasoning = signal.reasoningSummary || "No confirmed requirements to summarise yet.";
    setup.levels = buildLevelRows(setup, signal);
    setup.newsState = signal.newsState;
    setup.economicCalendarState = signal.economicCalendarState;
    setup.scoreThreshold = 100;
    setup.modelScores = normalizeModelScores(result.allEvaluations);
    // Set only when tradable through the 76+ score floor rather than the
    // model's own gates and threshold - says what was unconfirmed.
    setup.scoreFloorNote = signal.scoreFloorNote || null;
  } else if (result.livePrice == null && !isGenuineNoSetupReason(result.reason)) {
    // A real fetch/compute failure (bad data, an exception) on a setup that
    // previously had a genuine result - keep the last-known values rather
    // than wiping them to zero, but say plainly that this scan didn't
    // actually refresh them.
    setup.liveError = result.reason || "Scan failed";
    setup.stale = setup.hydrated;
    setup.live = false;
    return;
  } else {
    // The engine DID run this scan against good data and honestly found
    // nothing worth trading - that's a fresh, live result in its own right
    // (not a cache miss), so it fully replaces whatever was there before
    // instead of being mislabeled "last known"/stale just because a prior
    // scan happened to find something.
    setup.hydrated = true;
    setup.stale = false;
    setup.live = true;
    setup.liveSource = result.candleProvider || null;
    setup.liveError = null;
    setup.price = Number(result.livePrice) || 0;
    setup.condition = "No qualifying setup";
    setup.conditionFamily = "Neutral";
    setup.modelScores = normalizeModelScores(result.allEvaluations);
    setup.scoreFloorNote = null;
    // Show the real closest model's live score instead of flatlining to
    // 0/No setup every time. But NEVER surface its raw point-based Grade
    // here: GradeFor computes a letter grade (A+/A/B) from score alone,
    // completely independent of MandatoryGatesPassed - a model can score
    // 85 points (a genuine "A" by the formula) while a real structural
    // gate still fails, meaning StrategyEvaluation.Qualified is false and
    // this branch (nothing qualified this scan) is exactly why we're here.
    // Showing that raw "A" as setup.grade would flip isLetterGrade(grade)
    // true and wrongly show the Pending/Triggered tag and "not a live
    // position" banner for a setup that was never actually a live
    // candidate - only ever label this "Tracking", regardless of how high
    // the raw score climbs, since qualified is what "Tracking" or "No
    // setup" actually needs to mean here, not the point total alone.
    const closest = setup.modelScores[0];
    setup.grade = closest && closest.score > 0 ? "Tracking" : "No setup";
    setup.score = closest ? closest.score : 0;
    setup.scoreThreshold = closest ? closest.threshold : 100;
    // The score above came from evaluating one specific direction - showing
    // "Neutral" bias next to a real, nonzero score contradicted itself (a
    // score with no directional lean behind it makes no sense). Use the
    // closest candidate's own real direction when one was actually
    // detected; only fall back to Neutral when nothing was detected at all.
    setup.direction = closest && closest.direction ? closest.direction : "Neutral";
    setup.rr = 0;
    setup.triggered = false;
    // Entry/stop/targets must be zeroed too, not just rr - otherwise the
    // list correctly shows "0.0R" while the detail panel's scenario math
    // (scenarioData) computes a real-looking R:R off leftover nonzero
    // numbers from whatever setup was last found here, disagreeing with
    // the list for no real reason.
    setup.entry = 0;
    setup.stop = 0;
    setup.tp1 = 0;
    setup.target = 0;
    setup.tp3 = 0;
    setup.reasoning = result.reason || "No qualifying setup was found on this scan.";
    setup.levels = [["—", "—", "No qualifying setup on this scan"]];
    setup.confluences = [];
  }
  setup.cachedAtMs = Date.now();
}

// Persists the last real (or last-known-stale) values per setup id, restored
// on load BEFORE any network call resolves - so a page reload (including
// Angular's dev-server hot-reload) shows the last genuine analysis instead
// of resetting every card to zero/"Awaiting live data" for the several
// seconds it takes the FX poll (paced, sequential) to catch back up.
const SETUP_CACHE_KEY = "rst_setup_cache";
const CACHED_FIELDS = [
  "hydrated", "live", "liveSource", "liveError", "direction", "condition", "conditionFamily",
  "grade", "score", "scoreThreshold", "modelScores", "scoreFloorNote", "rr", "price", "entry", "stop", "tp1", "target", "tp3",
  "confluences", "reasoning", "levels", "newsState", "economicCalendarState", "cachedAtMs", "lastClosedCandleUtc"
];

function persistSetupCache() {
  try {
    const cache: Record<string, unknown> = {};
    for (const setup of setups) {
      if (!setup.hydrated) continue;
      const entry: Record<string, unknown> = {};
      for (const field of CACHED_FIELDS) entry[field] = setup[field];
      cache[setup.id] = entry;
    }
    localStorage.setItem(SETUP_CACHE_KEY, JSON.stringify(cache));
  } catch { /* storage unavailable or full - fall back to live-only state */ }
}

// How often THIS setup would normally get a fresh read, absent a reload -
// the yardstick for whether a restored cache entry still counts as current.
function expectedPollIntervalMs(timeframeLabel: string): number {
  return FX_POLL_MS_BY_TIMEFRAME[timeframeLabel] ?? CRYPTO_POLL_MS;
}

function restoreSetupCache() {
  try {
    const cache = JSON.parse(localStorage.getItem(SETUP_CACHE_KEY) || "{}");
    const now = Date.now();
    for (const setup of setups) {
      const cached = cache[setup.id];
      if (!cached) continue;
      Object.assign(setup, cached);
      // A reload doesn't make real data stale by itself - only flag it as
      // "last known" if it's actually older than this setup would normally
      // wait between polls. Otherwise a page refresh moments after a good
      // fetch would wrongly relabel perfectly current data as stale and
      // reset "No qualifying setup" placeholders that were never re-checked.
      const age = now - (cached.cachedAtMs || 0);
      if (age > expectedPollIntervalMs(setup.timeframe)) {
        setup.live = false;
        setup.stale = true;
      }
    }
  } catch { /* corrupt/absent cache - setups keep their honest zeroed defaults */ }
}

function timeAgo(ms: number): string {
  const minutes = Math.max(1, Math.round((Date.now() - ms) / 60000));
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

async function fetchSignals(path: string) {
  try {
    const response = await fetch(`${API_BASE}${path}`);
    if (!response.ok) throw new Error(`Backend API ${response.status}`);
    const results = await response.json();
    for (const result of results) applySignalResult(result);
    persistSetupCache();
  } catch (err) {
    // Batch fetch itself failed (network down, backend restarting) - leave
    // every setup exactly as it was rather than wiping them; the next poll
    // tries again on its own schedule.
    console.error(`Could not reach ${path}:`, err);
  }
  refresh();
}

const CRYPTO_POLL_MS = 5 * 60 * 1000; // Bybit: keyless/no quota, all 5 timeframes in one call

// Twelve Data: ~8 req/min/key and 800 credits/key/day. Each evaluation costs
// 1 call for its own candles plus up to 2 HTF-context calls (usually cache-hit
// after the first poll in a session - see SignalOrchestrator's context cache).
// Cadence is set relative to how often each timeframe's candle actually closes
// - matches the explicit requirement that the 15-minute tier polls every
// ~10 minutes rather than sharing one hourly interval with Weekly/Daily.
const FX_TIMEFRAMES = ["Weekly", "Daily", "4H", "1H", "15m"];
const FX_POLL_MS_BY_TIMEFRAME: Record<string, number> = {
  "15m": 10 * 60 * 1000,
  "1H": 20 * 60 * 1000,
  "4H": 45 * 60 * 1000,
  Daily: 2 * 60 * 60 * 1000,
  Weekly: 6 * 60 * 60 * 1000
};

// The localStorage guard only throttles the recurring poll (so multiple open
// tabs don't each re-fetch on every tick) - it never blocks a fresh page
// load, which always needs real data immediately rather than sitting on
// hardcoded defaults until some earlier tab's timer window happens to lapse.
function hydrateCryptoPoll() {
  if (!shouldPoll("rst_last_crypto_fetch", CRYPTO_POLL_MS - 5000)) return;
  fetchSignals("/api/signals/crypto");
}

function hydrateFxPoll(timeframeLabel: string) {
  const intervalMs = FX_POLL_MS_BY_TIMEFRAME[timeframeLabel];
  if (!shouldPoll(`rst_last_fx_fetch_${timeframeLabel}`, intervalMs - 5000)) return;
  fetchSignals(`/api/signals/fx?timeframe=${encodeURIComponent(timeframeLabel)}`);
}

// Statically deployed (e.g. GitHub Pages via a scheduled GitHub Actions
// workflow - see .github/workflows/) means there is no live backend to poll
// at all: a scheduled job runs the real engine once per cadence and commits
// a signals.json snapshot alongside this build. Detected by hostname rather
// than an Angular build config, since this app has no environment.ts split
// yet - a reasonable shortcut for now, worth doing properly later.
const IS_STATIC_DEPLOYMENT = typeof location !== "undefined" &&
  location.hostname !== "localhost" && location.hostname !== "127.0.0.1";

let lastSnapshotGeneratedAtMs = 0;

async function fetchStaticSnapshot() {
  try {
    // Cache-bust: browsers/CDNs must not serve a stale copy of this file
    // between GitHub Actions runs, or the dashboard would look "live" while
    // actually frozen on old data.
    const response = await fetch(`signals.json?_=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`Snapshot fetch ${response.status}`);
    const snapshot = await response.json();
    for (const result of snapshot.results || []) applySignalResult(result);
    persistSetupCache();
    lastSnapshotGeneratedAtMs = snapshot.generatedAtUtc ? new Date(snapshot.generatedAtUtc).getTime() : Date.now();
  } catch (err) {
    // Leaves everything as last-known (see applySignalResult/restoreSetupCache) -
    // never wipes the dashboard just because one static-file fetch failed.
    console.error("Could not reach signals.json snapshot:", err);
  }
  refresh();
}

// --- Signal tracker: a permanent ledger of every real qualification (grade
// B+) and its tracked outcome (see backend/Services/SignalLogService.cs),
// gated behind a passphrase. Explicitly NOT real security - the underlying
// signal-log.json is still directly fetchable by anyone who knows/guesses
// its URL, and this hash is visible in the shipped bundle. It only deters
// casual browsing, which is the level of protection asked for.
//
// To change the passphrase: open the browser console anywhere on this site
// and run
//   crypto.subtle.digest("SHA-256", new TextEncoder().encode("your new passphrase"))
//     .then(b => console.log([...new Uint8Array(b)].map(x => x.toString(16).padStart(2,"0")).join("")))
// then paste the printed hex string in as TRACKER_PASSPHRASE_HASH below.
// Placeholder passphrase for now: "realtouch2026" - change this before relying on it.
const TRACKER_PASSPHRASE_HASH = "5b470109d29f223f1defab078f99bc2769eb27071fa1c6e5cab2075dfa417976";
const TRACKER_UNLOCK_KEY = "rst_tracker_unlocked";

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hashBuffer)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function isTrackerUnlocked() {
  try { return sessionStorage.getItem(TRACKER_UNLOCK_KEY) === "1"; } catch { return false; }
}

async function tryUnlockTracker(passphrase) {
  const hash = await sha256Hex(passphrase || "");
  if (hash !== TRACKER_PASSPHRASE_HASH) return false;
  try { sessionStorage.setItem(TRACKER_UNLOCK_KEY, "1"); } catch { /* falls back to re-prompting next time */ }
  return true;
}

// The event (what price did) and the economic result (what the trade earned
// after costs) are different facts: a stop hit after TP1 and TP2 were banked can
// still finish net positive. The label states the event, the class and suffix
// state the result, so a stopped trade is never blindly called a loss.
function trackerStatusLabel(status, e) {
  const r = e ? tradeR(e) : null;
  switch (status) {
    case "Open": return "Open";
    case "Tp1Hit": return "TP1 hit";
    case "Tp2Hit": return "TP2 hit";
    case "Tp3Hit": return "TP3 hit" + (r !== null && r <= 0 ? " (net not positive after costs)" : " (win)");
    case "StoppedOut": {
      if (r === null) return "Stopped out";
      const partial = e.tp1HitAtUtc ? " after partial profit" : "";
      return r > EPS_R ? `Stopped${partial} (net profit)` : r < -EPS_R ? `Stopped${partial} (net loss)` : `Stopped${partial} (breakeven)`;
    }
    case "Expired": return "Expired (marked to market)";
    default: return status;
  }
}

function trackerStatusClass(status, e) {
  const r = e ? tradeR(e) : null;
  if (r !== null && RESOLVED_STATUSES.includes(status)) return r > EPS_R ? "positive" : r < -EPS_R ? "negative" : "";
  if (status === "Tp3Hit") return "positive";
  if (status === "StoppedOut") return "negative";
  return "";
}

// Tp1HitAtUtc/Tp2HitAtUtc stay on the entry forever, even once it later
// expires or stops out - real partial progress that the final Status alone
// erases from view (an expired trade that hit TP1 first looks identical to
// one that never moved at all). Tp3Hit already implies both were passed
// through, so only worth calling out for the other terminal/open states.
function trackerProgressNote(e) {
  if (e.status === "Tp3Hit") return "";
  const hits = [];
  if (e.tp1HitAtUtc) hits.push("TP1");
  if (e.tp2HitAtUtc) hits.push("TP2");
  if (!hits.length) return "";
  return ` <span class="tracker-progress-note" title="${hits.join(" and ")} hit before this trade's final outcome">(${hits.join("+")} hit first)</span>`;
}

function renderFallbackExecution(e) {
  const venues = ["Exness", "Gate"].filter(venue => e.fallbackExecutionVenues?.includes(venue));
  return venues.length ? ` <span class="tracker-progress-note">Fallback execution · ${venues.join(", ")}</span>` : "";
}

async function fetchTrackerEntries() {
  const path = IS_STATIC_DEPLOYMENT ? `signal-log.json?_=${Date.now()}` : `${API_BASE}/api/signal-log`;
  const response = await fetch(path, IS_STATIC_DEPLOYMENT ? { cache: "no-store" } : undefined);
  if (!response.ok) throw new Error(`Tracker fetch ${response.status}`);
  return response.json();
}

// Validated Trend Breakout: own ledger, own entry/stop/target shape (single fixed stop and
// target, no TP1/TP2/TP3 partials like the real ledger), own Telegram group.
async function fetchVtbEntries() {
  const path = IS_STATIC_DEPLOYMENT ? `vtb-log.json?_=${Date.now()}` : `${API_BASE}/api/vtb-log`;
  const response = await fetch(path, IS_STATIC_DEPLOYMENT ? { cache: "no-store" } : undefined);
  if (!response.ok) throw new Error(`VTB ledger fetch ${response.status}`);
  return response.json();
}

function vtbStatusClass(e) {
  if (e.status !== "Closed" || e.r == null) return "";
  return e.r > EPS_R ? "positive" : e.r < -EPS_R ? "negative" : "";
}

function vtbStatusLabel(e) {
  if (e.exitReason === "BrokerClosed") return "Closed at broker";
  if (e.exitReason === "OwnerClosedTracking") return "Tracking closed";
  if (e.status === "Cancelled") return "Cancelled (weekend entry)";
  if (e.status !== "Closed") return "Open";
  const label = e.exitReason === "Stop" ? "Stopped out" : e.exitReason === "Target" ? "Target hit" : e.exitReason === "Reversal" ? "Opposite VTB signal exit" : e.exitReason === "Channel" ? "50-day low exit" : "Time exit";
  return `${label} (${e.r > EPS_R ? "win" : e.r < -EPS_R ? "loss" : "flat"})`;
}

async function renderVtbLedger() {
  const body = $("#vtbBody");
  if (!body) return;
  let vtbEntries = [];
  const feedStatus = $("#vtbFeedStatus");
  if (feedStatus) {
    try {
      const path = IS_STATIC_DEPLOYMENT ? `vtb-feed-status.json?_=${Date.now()}` : `${API_BASE}/api/vtb-feed-status`;
      const response = await fetch(path, { cache: "no-store" });
      if (!response.ok) throw new Error("Feed report unavailable");
      const feeds = await response.json();
      feedStatus.textContent = feeds.map(f => {
        const stale = Date.now() - new Date(f.checkedAtUtc).getTime() > 30 * 60 * 1000;
        return `${f.symbol}: ${stale ? "Status stale" : f.state} · ${f.source}${f.lastBarUtc ? ` · Last daily close ${formatInUserTimezone(f.lastBarUtc)}` : ""}`;
      }).join(" | ") || "No market feed report available";
    } catch { feedStatus.textContent = "Market feed status unavailable—do not assume prices are current."; }
  }
  try { vtbEntries = await fetchVtbEntries(); }
  catch (err) { console.error("Could not load VTB ledger:", err); }
  if (!vtbEntries.length) {
    body.innerHTML = `<tr><td colspan="10" class="tracker-empty">No VTB trades logged yet.</td></tr>`;
    return;
  }
  body.innerHTML = [...vtbEntries].reverse().map(e => `
    <tr>
      <td>${e.symbol}${e.priceSource === "Gate CFD" ? ' <small>· Gate test</small>' : ""}</td>
      <td><span class="direction ${e.side.toLowerCase()}">${e.side.toUpperCase()}</span></td>
      <td>${formatPrice(e.entryRef, 5)}</td>
      <td>${formatPrice(e.stop, 5)}</td>
      <td>${e.exitMode === "SpxTrend" ? "No fixed TP · 50-day low exit" : formatPrice(e.target, 5)}</td>
      <td>${e.riskMultiplier.toFixed(2)}x</td>
      <td>${formatInUserTimezone(e.entryTimeUtc)}</td>
      <td>${e.status === "Closed" && e.exitTimeUtc ? formatInUserTimezone(e.exitTimeUtc) : "—"}</td>
      <td class="${vtbStatusClass(e)}">${vtbStatusLabel(e)}</td>
      <td class="${vtbStatusClass(e)}">${e.r != null ? `${e.r > 0 ? "+" : ""}${e.r.toFixed(2)}R` : "—"}</td>
    </tr>`).join("");
}

function escapeSignalText(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

async function renderPcsLedger() {
  const body = $("#pcsBody");
  const status = $("#pcsScanStatus");
  if (!body || !status) return;
  const empty = (message: string) => {
    body.innerHTML = `<tr><td colspan="8" class="tracker-empty">${escapeSignalText(message)}</td></tr>`;
  };
  status.textContent = "Loading PCS ledger…";
  empty("Loading…");
  try {
    const response = await fetch("pcs-ledger.json", { cache: "no-store" });
    if (!response.ok) throw new Error("PCS snapshot unavailable");
    const snapshot = await response.json();
    if (snapshot.mode !== "test" || !Array.isArray(snapshot.rows)) throw new Error("Invalid PCS snapshot");
    const stale = Date.now() - Date.parse(snapshot.generatedAtUtc) > 36 * 60 * 60 * 1000;
    status.textContent = `Last scan ${formatInUserTimezone(snapshot.generatedAtUtc)} · ${snapshot.marketsScanned} markets${stale ? " · Snapshot stale" : ""}`;
    if (!snapshot.rows.length) return empty("No PCS test signals logged yet.");
    body.innerHTML = snapshot.rows.map(row => {
      const cells = [row.signal_bar, row.market, row.side, row.pattern,
        row.fillPrice ?? row.ref_entry, row.stop, row.target, row.status];
      return `<tr>${cells.map(value => `<td>${escapeSignalText(value)}</td>`).join("")}</tr>`;
    }).join("");
  } catch {
    status.textContent = "PCS test feed unavailable.";
    empty("No PCS snapshot is available.");
  }
}

async function renderSignalStatus() {
  const body = $("#trackerStatusBody");
  if (!body) return;
  body.innerHTML = '<p class="tracker-empty">Loading signal status…</p>';
  try {
    const path = IS_STATIC_DEPLOYMENT ? `signal-status.json?_=${Date.now()}` : `${API_BASE}/api/signal-status`;
    const response = await fetch(path, { cache: "no-store" });
    if (!response.ok) throw new Error(`Signal status fetch ${response.status}`);
    const report = await response.json();
    const safe = escapeSignalText;
    const time = value => value ? safe(formatInUserTimezone(value)) : "—";
    const flowTable = (label, rows, delivery) => `
      <h3>${label}</h3>
      <p>${delivery?.configured ? "Telegram configured" : "Telegram is not configured"} ·
        ${Number(delivery?.queued || 0)} queued · ${Number(delivery?.retrying || 0)} retrying ·
        ${Number(delivery?.delivered || 0)} confirmed deliveries</p>
      <div class="tracker-table-wrap"><table class="tracker-table">
        <thead><tr><th>Symbol</th><th>Setup TF</th><th>Entry TF</th><th>Entry check</th><th>Alert check</th>
          <th>Delivery</th><th>Reason</th><th>Last checked</th><th>Entry candle</th></tr></thead>
        <tbody>${(rows || []).map(s => `<tr>
          <td>${safe(s.symbol)}</td><td>${safe(s.timeframe)}</td><td>${safe(s.entryTimeframe)}</td>
          <td>${safe(s.entryState)}</td><td>${safe(s.alertState)}</td><td>${safe(s.deliveryState || "—")}</td>
          <td>${safe(s.reason)}</td><td>${time(s.observedAtUtc)}</td><td>${time(s.confirmationCandleUtc)}</td>
        </tr>`).join("") || '<tr><td colspan="9">No checks recorded yet.</td></tr>'}</tbody>
      </table></div>`;
    body.innerHTML = `<p>Latest scan ${time(report.generatedAtUtc)}</p>` +
      flowTable("Real flow", report.real, report.realDelivery);
  } catch (err) {
    console.error("Could not load signal status:", err);
    body.innerHTML = '<p class="tracker-empty">Signal status is unavailable. Try again after the next scan.</p>';
  }
}

// The Daily rollup: one row per UTC day and model, accumulated across every scan,
// so "why were there no signals this week" has a per-day answer.
function renderDailyRollup(daily) {
  const days = Object.keys(daily || {}).sort().reverse().slice(0, 14);
  if (!days.length) return "";
  const rows = days.flatMap(day => Object.entries(daily[day]).map(([model, t]) => {
    const gates = Object.entries(t.gates || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([g, n]) => `${g} (${n})`).join(", ");
    return `<tr><td>${day}</td><td>${model}</td><td>${t.evaluations}</td><td>${t.detected}</td>
      <td class="${t.qualified > 0 ? "positive" : ""}">${t.qualified}</td><td>${t.nearMiss}</td>
      <td>${t.detected ? (t.scoreSum / t.detected).toFixed(1) : "-"}</td><td>${gates || "-"}</td></tr>`;
  }));
  return `<h3 style="margin-top:18px">Daily rollup (UTC)</h3>
    <table class="tracker-table"><thead><tr><th>Day</th><th>Model</th><th>Evaluations</th><th>Detected</th><th>Qualified</th><th>Near-miss</th><th>Avg score</th><th>Top blockers</th></tr></thead>
    <tbody>${rows.join("")}</tbody></table>`;
}

// The most recent detected setups with their final disposition and what the score
// had and lacked - the per-candidate record behind the summary.
function renderRecentCandidates(recent) {
  if (!recent || !recent.length) return "";
  const rows = recent.slice(0, 40).map(r => `<tr>
      <td>${(r.scanTimeUtc || "").slice(5, 16).replace("T", " ")}</td><td>${r.symbol} ${r.timeframe}</td><td>${r.strategyId}</td>
      <td>${r.finalDisposition || "-"}</td><td>${r.score}/${r.threshold}</td>
      <td>${r.rewardToRisk != null ? Number(r.rewardToRisk).toFixed(1) : "-"}</td>
      <td>${r.session || "-"}</td>
      <td title="${(r.missingEvidence || []).join("; ")}">${(r.failedGates || []).length ? r.failedGates.join(", ") : "-"}</td></tr>`).join("");
  return `<h3 style="margin-top:18px">Recent candidates</h3>
    <table class="tracker-table"><thead><tr><th>Scan (UTC)</th><th>Pair</th><th>Model</th><th>Disposition</th><th>Score</th><th>R:R</th><th>Session</th><th>Failed gates</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

async function renderDiagnostics() {
  const body = $("#trackerDiagnosticsBody");
  if (!body) return;
  body.innerHTML = `<p class="tracker-empty">Loading…</p>`;
  try {
    // Static site: the scan workflow writes diagnostics.json beside signal-log.json.
    const path = IS_STATIC_DEPLOYMENT ? `diagnostics.json?_=${Date.now()}` : `${API_BASE}/api/strategy-diagnostics`;
    const response = await fetch(path, IS_STATIC_DEPLOYMENT ? { cache: "no-store" } : undefined);
    if (!response.ok) throw new Error(`Diagnostics fetch ${response.status}`);
    const payload = await response.json();
    const summary = IS_STATIC_DEPLOYMENT ? payload.summary : payload;
    let extra = "";
    if (IS_STATIC_DEPLOYMENT) extra = renderDailyRollup(payload.daily) + renderRecentCandidates(payload.recent);
    else {
      try {
        const daily = await (await fetch(`${API_BASE}/api/strategy-diagnostics/daily`)).json();
        extra = renderDailyRollup(daily);
      } catch { /* the rollup is supplementary */ }
    }
    if (!summary.models.length) {
      body.innerHTML = `<p class="tracker-empty">No scans recorded yet.</p>`;
      return;
    }
    body.innerHTML = `
      <table class="tracker-table">
        <thead><tr>
          <th>Model</th><th>Scans</th><th>Detected</th><th>Qualified</th><th>Rejected</th>
          <th>Avg score</th><th>Near-miss</th><th>Top rejection reasons</th>
        </tr></thead>
        <tbody>
          ${summary.models.map(m => `
            <tr>
              <td>${m.strategyId}</td>
              <td>${m.totalScans}</td>
              <td>${m.detected}</td>
              <td class="${m.qualified > 0 ? "positive" : ""}">${m.qualified}</td>
              <td>${m.rejected}</td>
              <td>${m.averageScore.toFixed(1)}</td>
              <td>${m.nearMissCount}</td>
              <td>${m.topRejectionReasons.length ? m.topRejectionReasons.join(", ") : "—"}</td>
            </tr>`).join("")}
        </tbody>
      </table>
      <p class="tracker-readonly-note">${summary.totalRecords} per-model evaluations in the recent window.</p>${extra}`;
  } catch (err) {
    console.error("Could not reach strategy diagnostics:", err);
    body.innerHTML = `<p class="tracker-empty">Could not load diagnostics.</p>`;
  }
}

// Client-side state for the currently-open tracker: the last fetched
// entries (re-filtered locally as the toolbar changes, not re-fetched), and
// which row ids are checked for a bulk delete.
let trackerEntries = [];
let trackerSelectedIds = new Set();
let trackerExpandedIds = new Set();
// Net of costs where recorded; older rows only have gross.
const tradeR = e => (e.netRealizedR ?? e.realizedR) || 0;

function filteredTrackerEntries() {
  const status = $("#trackerStatusFilter")?.value || "all";
  const query = ($("#trackerSearch")?.value || "").trim().toLowerCase();
  return trackerEntries.filter(e => {
    const statusOk = status === "all"
      || (status === "open" ? (e.status === "Open" || e.status === "Tp1Hit" || e.status === "Tp2Hit") : e.status === status);
    const queryOk = !query || `${e.symbol} ${e.timeframe}`.toLowerCase().includes(query);
    return statusOk && queryOk;
  });
}

async function renderSignalTracker() {
  const body = $("#trackerBody");
  if (!body) return;
  body.innerHTML = `<tr><td colspan="13" class="tracker-empty">Loading…</td></tr>`;
  trackerSelectedIds.clear();

  // Delete/reset need a live backend to act on - the static deployment is a
  // read-only JSON snapshot with nothing listening on the other end.
  $("#deleteSelectedRows").hidden = IS_STATIC_DEPLOYMENT;
  $("#resetTracker").hidden = IS_STATIC_DEPLOYMENT;
  $("#trackerReadonlyNote").hidden = !IS_STATIC_DEPLOYMENT;

  try {
    trackerEntries = await fetchTrackerEntries();
    renderTrackerRows();
    renderTrackerStats();
  } catch (err) {
    console.error("Could not reach the signal tracker log:", err);
    trackerEntries = [];
    body.innerHTML = `<tr><td colspan="13" class="tracker-empty">Could not load the tracker log.</td></tr>`;
    renderTrackerStats();
  }
}

// Reporting only - real win rate / average realized R computed from your
// own resolved trades. This never feeds back into the scoring or
// qualification engine; it's purely informational until there's a real,
// meaningful sample size to justify anything more automated.
const RESOLVED_STATUSES = ["Tp3Hit", "StoppedOut", "Expired"];
// Below this a net result is treated as breakeven rather than a win or loss.
const EPS_R = 0.005;

// One classification used by every table, so the same trade can never be a
// "loss" in one place and a profit in another.
function classifyTrade(e) {
  const r = tradeR(e);
  return {
    r,
    tp3: e.status === "Tp3Hit",
    stopTriggered: e.status === "StoppedOut",
    netProfitable: r > EPS_R,
    netLoss: r < -EPS_R,
    partialThenStop: e.status === "StoppedOut" && !!e.tp1HitAtUtc
  };
}

function profitFactor(entries) {
  let gain = 0, loss = 0;
  for (const e of entries) { const r = tradeR(e); if (r > 0) gain += r; else loss += -r; }
  return loss === 0 ? (gain > 0 ? Infinity : 0) : gain / loss;
}

function computeTrackerBreakdown(entries, keyFn) {
  const groups = new Map();
  for (const e of entries) {
    const key = keyFn(e);
    if (!groups.has(key)) groups.set(key, { key, resolved: 0, wins: 0, losses: 0, flat: 0, tp3: 0, stops: 0, sumR: 0 });
    const g = groups.get(key);
    g.resolved++;
    const c = classifyTrade(e);
    if (c.netProfitable) g.wins++;
    else if (c.netLoss) g.losses++;
    else g.flat++;
    if (c.tp3) g.tp3++;
    if (c.stopTriggered) g.stops++;
    g.sumR += c.r;
  }
  return [...groups.values()]
    .map(g => ({ ...g, winRate: g.resolved ? (g.wins / g.resolved) * 100 : 0, avgR: g.resolved ? g.sumR / g.resolved : 0 }))
    .sort((a, b) => b.resolved - a.resolved);
}

// ISO 8601 week (Monday-start, week containing that year's first Thursday).
// Used to bucket resolved trades chronologically for the period breakdown
// below - real accumulated paper-trading results split into successive
// time windows, which is what "walk-forward" honestly means here. This is
// NOT a historical bar-replay backtest: there is no historical OHLC
// ingestion pipeline, so nothing is simulated against past candles - every
// row already happened as a real live paper trade when it was logged.
function isoWeekKey(dateStr) {
  const d = new Date(dateStr);
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
  const weekNum = 1 + Math.round(((date - firstThursday) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNum).padStart(2, "0")}`;
}

function computeTrackerBreakdownByPeriod(entries) {
  const groups = new Map();
  for (const e of entries) {
    const key = isoWeekKey(e.closedAtUtc || e.qualifiedAtUtc);
    if (!groups.has(key)) groups.set(key, { key, resolved: 0, wins: 0, losses: 0, flat: 0, tp3: 0, stops: 0, sumR: 0 });
    const g = groups.get(key);
    g.resolved++;
    const c = classifyTrade(e);
    if (c.netProfitable) g.wins++;
    else if (c.netLoss) g.losses++;
    else g.flat++;
    if (c.tp3) g.tp3++;
    if (c.stopTriggered) g.stops++;
    g.sumR += c.r;
  }
  return [...groups.values()]
    .map(g => ({ ...g, winRate: g.resolved ? (g.wins / g.resolved) * 100 : 0, avgR: g.resolved ? g.sumR / g.resolved : 0 }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

function renderStatsTable(title, rows) {
  if (!rows.length) return "";
  return `
    <div class="tracker-stats-section">
      <h3>${title}</h3>
      <table class="tracker-stats-table">
        <thead><tr><th>${title}</th><th>Resolved</th><th>Net profit</th><th>Net loss</th><th>Flat</th><th>Net-profit rate</th><th>TP3</th><th>Stop hit</th><th>Avg R</th></tr></thead>
        <tbody>${rows.map(r => `
          <tr>
            <td>${r.key}</td>
            <td>${r.resolved}</td>
            <td class="positive">${r.wins}</td>
            <td class="negative">${r.losses}</td>
            <td>${r.flat}</td>
            <td>${r.winRate.toFixed(0)}%</td>
            <td>${r.tp3}</td>
            <td>${r.stops}</td>
            <td class="${r.avgR > 0 ? "positive" : r.avgR < 0 ? "negative" : ""}">${r.avgR.toFixed(2)}R</td>
          </tr>`).join("")}</tbody>
      </table>
    </div>`;
}

// Section 12: a raw win rate from a handful of trades isn't a reliable
// estimate. Mirrors the backend's WilsonIntervalCalculator (Strategy/WilsonInterval.cs)
// exactly - same 95% Wilson score interval formula - so the number shown
// here always matches what the backend would report for the same data.
function wilsonInterval(wins, total) {
  if (total <= 0) return { point: 0, lower: 0, upper: 0 };
  const z = 1.96;
  const p = wins / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return {
    point: p,
    lower: Math.max(0, (center - margin) / denominator),
    upper: Math.min(1, (center + margin) / denominator)
  };
}

function sampleSizeWarning(total) {
  if (total < 30) return `Provisional - only ${total} resolved trade${total === 1 ? "" : "s"}. Section 12 requires at least 30 before an initial strategy assessment, and 50-100 before changing core thresholds.`;
  if (total < 50) return `Early sample - ${total} resolved trades. Preferably 50-100 before treating this as reliable enough to change core thresholds.`;
  if (total < 100) return `Growing sample - ${total} resolved trades. Approaching the 50-100 range recommended before adjusting core thresholds.`;
  return `${total} resolved trades - a reasonable sample size per section 12.`;
}

function renderTrackerStats() {
  const container = $("#trackerStatsBody");
  if (!container) return;
  const resolved = trackerEntries.filter(e => RESOLVED_STATUSES.includes(e.status));
  const openCount = trackerEntries.length - resolved.length;

  if (!resolved.length) {
    container.innerHTML = `<p class="markup-tip" style="padding:18px;">No resolved trades yet${openCount ? ` (${openCount} still open)` : ""} - performance stats need at least a few closed setups to show anything meaningful.</p>`;
    return;
  }

  const cls = resolved.map(classifyTrade);
  const wins = cls.filter(c => c.netProfitable).length;
  const losses = cls.filter(c => c.netLoss).length;
  const flat = resolved.length - wins - losses;
  const tp3 = cls.filter(c => c.tp3).length;
  const stops = cls.filter(c => c.stopTriggered).length;
  const partialStops = cls.filter(c => c.partialThenStop).length;
  const winRate = (wins / resolved.length) * 100;
  const avgR = resolved.reduce((sum, e) => sum + tradeR(e), 0) / resolved.length;
  const wilson = wilsonInterval(wins, resolved.length);
  const pf = profitFactor(resolved);
  const pct = n => ((n / resolved.length) * 100).toFixed(0) + "%";
  const ci = (n) => { const w = wilsonInterval(n, resolved.length); return `95% CI ${(w.lower * 100).toFixed(0)}%-${(w.upper * 100).toFixed(0)}%`; };
  const excursion = key => { const v = resolved.map(e => e[key]).filter(x => typeof x === "number"); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const mfe = excursion("maxFavorableExcursionR");
  const mae = excursion("maxAdverseExcursionR");
  const provisional = resolved.length < 30;

  container.innerHTML = `
    <div class="tracker-provisional-banner ${provisional ? "warning" : ""}">${provisional ? "⚠ " : ""}${sampleSizeWarning(resolved.length)}</div>
    <div class="tracker-stats-grid">
      <div class="tracker-stat-tile"><span>Resolved trades</span><strong>${resolved.length}${openCount ? ` <small style="font-size:9px;color:var(--muted-2)">(+${openCount} open)</small>` : ""}</strong></div>
      <div class="tracker-stat-tile"><span>Net-profitable rate${provisional ? " (Provisional)" : ""}</span><strong>${winRate.toFixed(0)}%</strong><small style="display:block;font-size:8px;color:var(--muted-2);margin-top:2px">95% CI: ${(wilson.lower * 100).toFixed(0)}%-${(wilson.upper * 100).toFixed(0)}%</small></div>
      <div class="tracker-stat-tile"><span>TP3 hit rate</span><strong>${pct(tp3)}</strong><small style="display:block;font-size:8px;color:var(--muted-2);margin-top:2px">${tp3} of ${resolved.length} - ${ci(tp3)}</small></div>
      <div class="tracker-stat-tile"><span>Stop-trigger rate</span><strong>${pct(stops)}</strong><small style="display:block;font-size:8px;color:var(--muted-2);margin-top:2px">${stops} of ${resolved.length} - ${ci(stops)}</small></div>
      <div class="tracker-stat-tile"><span>Partial profit, then stop</span><strong>${pct(partialStops)}</strong><small style="display:block;font-size:8px;color:var(--muted-2);margin-top:2px">${partialStops} of ${resolved.length}</small></div>
      <div class="tracker-stat-tile"><span>Expectancy (avg net R)</span><strong class="${avgR > 0 ? "positive" : avgR < 0 ? "negative" : ""}">${avgR.toFixed(2)}R</strong></div>
      <div class="tracker-stat-tile"><span>Profit factor</span><strong class="${pf > 1 ? "positive" : pf < 1 ? "negative" : ""}">${pf === Infinity ? "n/a (no losses)" : pf.toFixed(2)}</strong><small style="display:block;font-size:8px;color:var(--muted-2);margin-top:2px">break-even is 1.00</small></div>
      <div class="tracker-stat-tile"><span>Avg MFE / MAE</span><strong>${mfe === null ? "-" : mfe.toFixed(2)}R / ${mae === null ? "-" : mae.toFixed(2)}R</strong></div>
      <div class="tracker-stat-tile"><span>Profit / loss / flat</span><strong>${wins} / ${losses} / ${flat}</strong></div>
    </div>
    ${renderStatsTable("Setup model", computeTrackerBreakdown(resolved, e => e.setupModel))}
    ${renderStatsTable("Grade", computeTrackerBreakdown(resolved, e => e.grade))}
    ${renderStatsTable("Market condition", computeTrackerBreakdown(resolved, e => e.marketCondition ? formatEnumName(e.marketCondition) : "Unknown"))}
    ${renderStatsTable("Confirmation", computeTrackerBreakdown(resolved, e => e.scoreFloorNote ? "Score-floor (legacy, unconfirmed)" : "Fully confirmed"))}
    ${renderStatsTable("Timeframe", computeTrackerBreakdown(resolved, e => e.timeframe))}
    ${renderStatsTable("Symbol", computeTrackerBreakdown(resolved, e => e.symbol))}
    ${renderMovementTable(resolved)}
    <p class="tracker-disclaimer" style="margin-top:14px">Performance by period, in chronological order - real accumulated paper-trading results split into successive calendar weeks. This is walk-forward reporting on trades that actually happened live, not a simulated backtest against historical candles (no historical OHLC ingestion pipeline exists to run one). Each week is its own small sample; a stronger or weaker week on its own proves little.</p>
    ${renderStatsTable("Week (UTC)", computeTrackerBreakdownByPeriod(resolved))}`;
}

// What the news looked like when the trade was entered: how many headlines counted, how relevant and
// bullish/bearish they were on average, and how fresh - plus the newest few headlines with their age.
function newsEvidenceText(e) {
  const n = e.news;
  const ago = t => { const m = Math.max(0, Math.round((new Date(e.qualifiedAtUtc) - new Date(t)) / 60000)); return m < 90 ? `${m}m` : `${Math.round(m / 60)}h`; };
  const head = `${e.newsState || "-"}: ${n.itemsCounted} of ${n.itemsSeen} headlines counted` +
    (n.averageRelevance != null ? `, relevance ${n.averageRelevance.toFixed(2)}` : "") +
    (n.averageSentiment != null ? `, sentiment ${n.averageSentiment.toFixed(2)}` : "") +
    (n.newestPublishedUtc ? `, newest ${ago(n.newestPublishedUtc)} before entry` : "");
  const items = (n.items || []).slice(0, 3).map(i => `[${i.counted ? "counted" : "not counted"}, ${ago(i.publishedUtc)} before entry${i.relevance != null ? `, rel ${i.relevance.toFixed(2)}` : ""}${i.sentiment != null ? `, sent ${i.sentiment.toFixed(2)}` : ""}] ${i.headline}`);
  return items.length ? head + " | " + items.join(" | ") : head;
}

// Realized result cell: NET of costs where recorded (older rows only have gross),
// with gross / cost / net movement on hover and the unit each result is in.
function renderRealizedCell(e) {
  const r = e.netRealizedR ?? e.realizedR;
  if (r == null) return `<td>—</td>`;
  const unit = e.movementUnitLabel || "units";
  const tip = e.netRealizedR == null
    ? "Gross R (recorded before costs were tracked)"
    : `Gross ${e.realizedR.toFixed(2)}R, net ${e.netRealizedR.toFixed(2)}R after costs` +
      (e.grossMovementUnits == null ? "" : ` | gross ${fmtUnits(e.grossMovementUnits, unit)}, costs ${Number(e.costMovementUnits).toFixed(1)} ${unit}, net ${fmtUnits(e.netMovementUnits, unit)}`);
  const cls = r > 0 ? "positive" : r < 0 ? "negative" : "";
  return `<td class="${cls}" title="${tip}">${r.toFixed(2)}R` +
    (e.netMovementUnits == null ? "" : `<small style="display:block;font-size:8px;color:var(--muted-2)">${fmtUnits(e.netMovementUnits, unit)} net</small>`) +
    (e.intrabarSequenceUncertain ? `<small class="pending" style="display:block;font-size:8px" title="A stop and a target sat inside one candle and finer data could not settle the order; the conservative (stop-first) outcome was used.">sequence uncertain</small>` : "") +
    `</td>`;
}

function fmtUnits(value, unit) {
  return value == null ? "—" : `${value > 0 ? "+" : ""}${Number(value).toFixed(1)} ${unit || "units"}`;
}

// The full per-trade record (section 17): every stored field, including each
// exit fill with its own gross / cost / net movement.
function renderTrackerDetail(e) {
  const unit = e.movementUnitLabel || "units";
  const t = v => v ? formatInUserTimezone(v) : "—";
  const p = v => v == null ? "—" : formatPrice(v, 5);
  const kv = (label, value) => `<div><span>${label}</span><strong>${value ?? "—"}</strong></div>`;
  const exits = (e.exits || []).map(x => `
      <tr><td>${x.reason}</td><td>${p(x.levelPrice)}</td><td>${p(x.fillPrice)}</td><td>${t(x.timeUtc)}</td>
      <td>${(x.fraction * 100).toFixed(0)}%</td><td>${fmtUnits(x.grossUnits, unit)}</td><td>${x.costUnits == null ? "—" : Number(x.costUnits).toFixed(1)}</td>
      <td>${fmtUnits(x.netUnits, unit)}</td><td>${Number(x.r).toFixed(2)}R</td></tr>`).join("");
  const held = e.holdingDurationHours == null ? "—" : `${Number(e.holdingDurationHours).toFixed(1)} h`;
  return `
    <tr class="tracker-detail-row"><td colspan="13">
      <div class="tracker-detail-grid">
        ${kv("Trade ID", e.id)}${kv("Strategy version", e.strategyVersion)}${kv("Strategy model", formatEnumName(e.setupModel))}
        ${kv("Asset class", e.assetClass)}${kv("Market condition", e.marketCondition ? formatEnumName(e.marketCondition) : "")}
        ${kv("Score / grade", `${e.score} / ${e.grade}`)}${kv("Scoring profile", e.scoringProfileId)}
        ${kv("Signal time", t(e.qualifiedAtUtc))}${kv("Entry time", t(e.entryTimeUtc || e.qualifiedAtUtc))}
        ${kv("Entry price", p(e.entryFillPrice ?? e.entry))}${kv("Entry type", e.entryType)}
        ${kv("Original stop", p(e.stop))}${kv("Final stop", p(e.finalStop || e.stop))}
        ${kv("TP1 / TP2 / TP3", `${p(e.tp1)} / ${p(e.tp2)} / ${p(e.tp3)}`)}
        ${kv("Position size", e.positionSize)}${kv("Risk", `${e.riskPercent}% = ${e.riskAmount}`)}
        ${kv("Entry spread", e.entrySpreadUnits == null ? null : `${e.entrySpreadUnits} ${unit}`)}${kv("Slippage", e.slippageUnits == null ? null : `${e.slippageUnits} ${unit}`)}
        ${kv("TP1 reached", t(e.tp1HitAtUtc))}${kv("TP2 reached", t(e.tp2HitAtUtc))}${kv("TP3 reached", t(e.tp3HitAtUtc))}${kv("Stop reached", t(e.stopHitAtUtc))}
        ${kv("Closed", t(e.closedAtUtc))}${kv("Holding", held)}
        ${kv("Gross movement", fmtUnits(e.grossMovementUnits, unit))}${kv("Trading costs", e.costMovementUnits == null ? null : `${Number(e.costMovementUnits).toFixed(1)} ${unit}`)}${kv("Net movement", fmtUnits(e.netMovementUnits, unit))}
        ${kv("Monetary P&L (net)", e.monetaryPnL == null ? null : Number(e.monetaryPnL).toFixed(2))}${kv("Return (net)", e.percentageReturn == null ? null : `${Number(e.percentageReturn).toFixed(3)}%`)}
        ${e.news ? kv("News at entry", newsEvidenceText(e)) : (e.newsState ? kv("News at entry", e.newsState) : "")}
        ${kv("Realised R (gross / net)", e.realizedR == null ? null : `${e.realizedR.toFixed(2)} / ${e.netRealizedR == null ? "—" : e.netRealizedR.toFixed(2)}`)}
        ${kv("Max favourable / adverse", e.maxFavorableExcursionR == null ? null : `${e.maxFavorableExcursionR.toFixed(2)}R / ${e.maxAdverseExcursionR.toFixed(2)}R`)}
        ${kv("Outcome", e.finalOutcome)}${kv("Reason for closure", e.closureReason)}
        ${kv("Intrabar sequence", e.intrabarSequenceUncertain ? "Uncertain (conservative stop-first)" : "Resolved / not applicable")}
        ${e.scoreFloorNote ? kv("Score-floor note", e.scoreFloorNote) : ""}
      </div>
      ${exits ? `<table class="tracker-exits"><thead><tr><th>Exit</th><th>Level</th><th>Fill</th><th>Time</th><th>Closed</th><th>Gross</th><th>Cost</th><th>Net</th><th>R</th></tr></thead><tbody>${exits}</tbody></table>` : `<p class="markup-tip" style="margin:8px 16px">No exit fills recorded (open trade, or recorded before exits were tracked).</p>`}
    </td></tr>`;
}

// Movement by symbol, in each symbol's OWN unit. Pips of unrelated markets are
// never added into one misleading total: only FX pairs share a pip scale, so
// only they get an asset-class total; points on BTC vs CAKE are not comparable.
function renderMovementTable(entries) {
  const bySymbol = new Map();
  for (const e of entries) {
    if (e.netMovementUnits == null) continue;
    if (!bySymbol.has(e.symbol)) bySymbol.set(e.symbol, { symbol: e.symbol, unit: e.movementUnitLabel || "units", assetClass: e.assetClass || "", gross: 0, cost: 0, net: 0, n: 0 });
    const g = bySymbol.get(e.symbol);
    g.gross += e.grossMovementUnits || 0; g.cost += e.costMovementUnits || 0; g.net += e.netMovementUnits || 0; g.n++;
  }
  if (!bySymbol.size) return "";
  const rows = [...bySymbol.values()].sort((a, b) => b.n - a.n);
  const fxTotal = rows.filter(r => r.assetClass === "fx").reduce((s, r) => s + r.net, 0);
  const hasFx = rows.some(r => r.assetClass === "fx");
  return `
    <div class="tracker-stats-section">
      <h3>Movement by symbol (net of costs)</h3>
      <table class="tracker-stats-table">
        <thead><tr><th>Symbol</th><th>Trades</th><th>Gross</th><th>Costs</th><th>Net</th></tr></thead>
        <tbody>${rows.map(r => `
          <tr><td>${r.symbol}</td><td>${r.n}</td><td>${fmtUnits(r.gross, r.unit)}</td><td>${r.cost.toFixed(1)} ${r.unit}</td>
          <td class="${r.net > 0 ? "positive" : r.net < 0 ? "negative" : ""}">${fmtUnits(r.net, r.unit)}</td></tr>`).join("")}</tbody>
      </table>
      <p class="tracker-disclaimer" style="margin-top:8px">${hasFx ? `FX pips total (one shared pip scale): ${fmtUnits(fxTotal, "pips")}. ` : ""}Points on crypto and metals are not added across symbols - each has its own price scale - so compare markets by R and monetary P&amp;L.</p>
    </div>`;
}

function renderTrackerRows() {
  const body = $("#trackerBody");
  if (!body) return;
  const rows = filteredTrackerEntries();

  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="13" class="tracker-empty">${trackerEntries.length ? "No rows match this filter." : "No qualified signals logged yet."}</td></tr>`;
  } else {
    body.innerHTML = rows.map(e => `
      <tr>
        <td>${IS_STATIC_DEPLOYMENT ? "" : `<input type="checkbox" class="tracker-row-check" data-id="${e.id}" ${trackerSelectedIds.has(e.id) ? "checked" : ""} aria-label="Select row" />`}</td>
        <td><button type="button" class="tracker-expand" data-expand="${e.id}" aria-label="Show the full trade record" title="Full trade record">${trackerExpandedIds.has(e.id) ? "▾" : "▸"}</button> ${e.symbol}</td>
        <td>${e.timeframe}</td>
        <td><span class="direction ${e.direction.toLowerCase()}">${e.direction.toUpperCase()}</span></td>
        <td>${formatEnumName(e.setupModel)}</td>
        <td>${e.grade} (${e.score})${e.scoreFloorNote ? ` <small class="pending" title="${e.scoreFloorNote}">floor</small>` : ""}</td>
        <td>${formatPrice(e.entry, 5)}</td>
        <td>${formatPrice(e.stop, 5)}</td>
        <td>${e.rewardToRisk.toFixed(1)}R</td>
        <td>${formatInUserTimezone(e.qualifiedAtUtc)}</td>
        <td>${RESOLVED_STATUSES.includes(e.status) && e.closedAtUtc ? formatInUserTimezone(e.closedAtUtc) : "—"}</td>
        <td class="${trackerStatusClass(e.status, e)}">${trackerStatusLabel(e.status, e)}${trackerProgressNote(e)}${renderFallbackExecution(e)}</td>
        ${renderRealizedCell(e)}
        <td>${IS_STATIC_DEPLOYMENT ? "" : `<button type="button" class="icon-button small" data-delete-row="${e.id}" title="Delete this row" aria-label="Delete this row">×</button>`}</td>
      </tr>${trackerExpandedIds.has(e.id) ? renderTrackerDetail(e) : ""}`).join("");
  }
  updateTrackerSelectionUi();
}

function updateTrackerSelectionUi() {
  const count = trackerSelectedIds.size;
  const countEl = $("#trackerSelectedCount");
  if (countEl) { countEl.hidden = count === 0; countEl.textContent = `${count} selected`; }
  const deleteBtn = $("#deleteSelectedRows");
  if (deleteBtn) deleteBtn.disabled = count === 0;
  const visibleIds = filteredTrackerEntries().map(e => e.id);
  const selectAll = $("#trackerSelectAll");
  if (selectAll) selectAll.checked = visibleIds.length > 0 && visibleIds.every(id => trackerSelectedIds.has(id));
}

// Generic confirmation dialog reused for single-row delete, bulk delete, and
// reset-all - every one of these is a permanent, real-money-relevant action
// with no undo, so none of them fire without this gate.
let pendingConfirmAction = null;

function openConfirm(message, buttonLabel, onProceed) {
  $("#confirmMessage").textContent = message;
  $("#proceedConfirm").textContent = buttonLabel;
  pendingConfirmAction = onProceed;
  $("#confirmModal").hidden = false;
  document.body.style.overflow = "hidden";
}

function closeConfirmModal() {
  $("#confirmModal").hidden = true;
  document.body.style.overflow = "";
  pendingConfirmAction = null;
}

async function deleteTrackerRow(id) {
  const entry = trackerEntries.find(e => e.id === id);
  const label = entry ? `${entry.symbol} · ${entry.timeframe} (qualified ${formatInUserTimezone(entry.qualifiedAtUtc)})` : "this row";
  openConfirm(`Permanently delete the tracker row for ${label}? This cannot be undone.`, "Delete", async () => {
    try {
      const response = await fetch(`${API_BASE}/api/signal-log/${id}`, { method: "DELETE" });
      if (!response.ok) throw new Error(`Delete failed: ${response.status}`);
      trackerSelectedIds.delete(id);
      await renderSignalTracker();
      showToast("Row deleted");
    } catch (err) {
      console.error("Could not delete tracker row:", err);
      showToast("Could not delete - is the backend running?");
    }
  });
}

function deleteSelectedTrackerRows() {
  const ids = [...trackerSelectedIds];
  if (!ids.length) return;
  openConfirm(`Permanently delete ${ids.length} selected row${ids.length === 1 ? "" : "s"}? This cannot be undone.`, "Delete", async () => {
    let failures = 0;
    for (const id of ids) {
      try {
        const response = await fetch(`${API_BASE}/api/signal-log/${id}`, { method: "DELETE" });
        if (!response.ok) failures++;
      } catch { failures++; }
    }
    await renderSignalTracker();
    showToast(failures ? `Deleted ${ids.length - failures}, ${failures} failed` : `${ids.length} row${ids.length === 1 ? "" : "s"} deleted`);
  });
}

// Every field worth having in an export, in a fixed column order. Pulled directly off
// the raw entry (not just what's rendered on screen), so fields like session/calendar
// state and every exit fill are included even though no table column shows them.
const LEDGER_EXPORT_COLUMNS = [
  "id", "symbol", "timeframe", "direction", "setupModel", "grade", "score", "scoringProfileId",
  "marketCondition", "assetClass", "strategyVersion",
  "entry", "stop", "finalStop", "tp1", "tp2", "tp3", "rewardToRisk",
  "riskPercent", "riskAmount", "positionSize", "entrySpreadUnits", "slippageUnits",
  "entryType", "entryFillPrice", "entryTimeUtc", "qualifiedAtUtc",
  "status", "stopHitAtUtc", "closedAtUtc", "holdingDurationHours",
  "realizedR", "netRealizedR", "grossMovementUnits", "costMovementUnits", "netMovementUnits",
  "movementUnitLabel", "monetaryPnL", "percentageReturn",
  "maxFavorableExcursionR", "maxAdverseExcursionR", "intrabarSequenceUncertain",
  "finalOutcome", "closureReason", "scoreFloorNote", "session", "calendarState", "newsState"
];

// CSV escaping: wrap every field in quotes and double up any quote inside it, per RFC 4180 -
// the one rule that actually matters here, since symbols/notes can contain commas.
function csvCell(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") value = JSON.stringify(value);
  return `"${String(value).replace(/"/g, '""')}"`;
}

function downloadLedgerCsv() {
  if (!trackerEntries.length) { showToast("Nothing to export yet"); return; }
  const rows = [LEDGER_EXPORT_COLUMNS.map(csvCell).join(",")];
  for (const e of trackerEntries) rows.push(LEDGER_EXPORT_COLUMNS.map(col => csvCell(e[col])).join(","));

  const blob = new Blob([rows.join("\r\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `realtouch-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`Exported ${trackerEntries.length} row${trackerEntries.length === 1 ? "" : "s"}`);
}

function resetTrackerLedger() {
  openConfirm("Permanently delete the ENTIRE tracker ledger - every logged setup and its outcome? This cannot be undone.", "Reset all", async () => {
    try {
      const response = await fetch(`${API_BASE}/api/signal-log`, { method: "DELETE" });
      if (!response.ok) throw new Error(`Reset failed: ${response.status}`);
      await renderSignalTracker();
      showToast("Tracker ledger reset");
    } catch (err) {
      console.error("Could not reset tracker ledger:", err);
      showToast("Could not reset - is the backend running?");
    }
  });
}

function openSignalTracker() {
  if (isTrackerUnlocked()) {
    showTrackerModal();
  } else {
    openPassphraseModal();
  }
}

function showTrackerModal() {
  $("#trackerModal").hidden = false;
  document.body.style.overflow = "hidden";
  renderSignalTracker();
}

function closeSignalTracker() {
  $("#trackerModal").hidden = true;
  document.body.style.overflow = "";
}

function openPassphraseModal() {
  $("#passphraseError").hidden = true;
  $("#passphraseInput").classList.remove("input-invalid");
  $("#passphraseInput").value = "";
  $("#passphraseModal").hidden = false;
  document.body.style.overflow = "hidden";
  $("#passphraseInput").focus();
}

function closePassphraseModal() {
  $("#passphraseModal").hidden = true;
  document.body.style.overflow = "";
}

async function submitPassphrase() {
  const input = $("#passphraseInput");
  const ok = await tryUnlockTracker(input.value);
  if (!ok) {
    input.classList.add("input-invalid");
    $("#passphraseError").hidden = false;
    input.focus();
    input.select();
    return;
  }
  closePassphraseModal();
  showTrackerModal();
}

const catalystProfiles = {
  "Crypto Futures": ["USD rates & liquidity", "Risk sentiment", "ETF / regulation headlines", "Exchange-specific flows"],
  FX: ["Central-bank policy", "Inflation & employment", "Yield differentials", "Affected base/quote currencies"],
  Metals: ["USD & real yields", "Fed expectations", "Inflation data", "Geopolitical risk"],
  Energy: ["Inventories & production", "OPEC+ headlines", "USD direction", "Geopolitical supply risk"]
};

const sessions = [
  { name: "Sydney", region: "Pacific", zone: "Australia/Sydney", open: 8, close: 17, relevance: "AUD, NZD and early crypto flow" },
  { name: "Tokyo", region: "Asia", zone: "Asia/Tokyo", open: 8, close: 17, relevance: "JPY, Asia risk and crypto" },
  { name: "London", region: "Europe", zone: "Europe/London", open: 8, close: 17, relevance: "GBP, EUR, FX and metals" },
  { name: "New York", region: "Americas", zone: "America/New_York", open: 8, close: 17, relevance: "USD, metals, energy and crypto" }
];

function tradingViewSymbol(setup) { return setup.tvSymbol || "OANDA:EURUSD"; }

function mountTradingViewWidget(target, source, config) {
  if (!target) return;
  target.innerHTML = '<div class="tradingview-widget-container"><div class="tradingview-widget-container__widget"><div class="widget-loading">Connecting to TradingView…</div></div></div>';
  const container = target.firstElementChild;
  const script = document.createElement("script");
  script.type = "text/javascript";
  script.src = source;
  script.async = true;
  script.textContent = JSON.stringify(config);
  script.onerror = () => { target.innerHTML = '<div class="widget-loading">Live feed could not load. Check the network connection and try again.</div>'; };
  container.appendChild(script);
}

function overlayLevels(setup) {
  const values = [setup.target, setup.entry, setup.stop];
  const high = Math.max(...values);
  const low = Math.min(...values);
  const range = high - low || 1;
  const y = value => 8 + ((high - value) / range) * 84;
  return [
    { label: "TARGET / LIQUIDITY", value: setup.target, colour: "#52d49c", y: y(setup.target) },
    { label: "ENTRY / CONFIRMATION", value: setup.entry, colour: "#79aaff", y: y(setup.entry) },
    { label: "STOP / INVALIDATION", value: setup.stop, colour: "#ff6f78", y: y(setup.stop) }
  ];
}

function confluenceType(text) {
  if (/order block/i.test(text)) return "ORDER BLOCK";
  if (/fair value|imbalance/i.test(text)) return "FVG / IMBALANCE";
  if (/liquidity|swept|sweep/i.test(text)) return "LIQUIDITY";
  if (/structure|change of character|higher-high|lower-high/i.test(text)) return "STRUCTURE";
  if (/willis/i.test(text)) return "WILLIS ZONE";
  if (/volume|momentum|flow/i.test(text)) return "FLOW / MOMENTUM";
  if (/reward|risk|\br\b/i.test(text)) return "RISK QUALITY";
  return "CONFLUENCE";
}

function renderLiveChart(setup) {
  $("#liveDataStatus").textContent = `${setup.symbol} · ${setup.timeframe} · LIVE`;
  mountTradingViewWidget($("#liveChart"), "https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js", {
    autosize: true,
    symbol: tradingViewSymbol(setup),
    interval: tradingViewIntervals[setup.timeframe] || "60",
    timezone: "Etc/UTC",
    theme: "dark",
    backgroundColor: "rgba(9,19,15,1)",
    gridColor: "rgba(108,142,128,0.10)",
    style: "1",
    locale: "en",
    allow_symbol_change: true,
    save_image: false,
    calendar: false,
    hide_side_toolbar: false,
    withdateranges: true,
    studies: ["STD;EMA"],
    support_host: "https://www.tradingview.com"
  });
}

let mountedNewsSymbol = "";
let calendarMounted = false;
function renderLiveIntelligence(setup, force = false) {
  const symbol = tradingViewSymbol(setup);
  $("#newsTitle").textContent = `${setup.symbol} market headlines`;
  $("#catalystSummary").innerHTML = catalystProfiles[setup.group].map((item, index) => `<span class="catalyst-chip"><strong>${index + 1}</strong> ${item}</span>`).join("");
  if (force || mountedNewsSymbol !== symbol) {
    mountedNewsSymbol = symbol;
    mountTradingViewWidget($("#newsWidget"), "https://s3.tradingview.com/external-embedding/embed-widget-timeline.js", {
      feedMode: "symbol",
      symbol,
      isTransparent: true,
      displayMode: "regular",
      width: "100%",
      height: "100%",
      colorTheme: "dark",
      locale: "en"
    });
  }
  if (!calendarMounted || force) {
    calendarMounted = true;
    mountTradingViewWidget($("#calendarWidget"), "https://s3.tradingview.com/external-embedding/embed-widget-events.js", {
      colorTheme: "dark",
      isTransparent: true,
      width: "100%",
      height: "100%",
      locale: "en",
      importanceFilter: "-1,0,1",
      countryFilter: "us,gb,eu,jp,au,nz,ca,ch,cn"
    });
  }
}

function renderMarketNav() {
  const groups = Object.keys(groupMeta);
  // setups has one row per instrument PER TIMEFRAME, so counting by group
  // alone over-counts every market by 5x. Scope to the active timeframe so
  // the badge matches the actual number of distinct markets in that group
  // (and lines up with what the results list shows once you click it).
  $("#marketNav").innerHTML = groups.map(group => {
    const count = setups.filter(s => s.timeframe === state.timeframe && (group === "All Markets" || s.group === group)).length;
    return `<button class="market-filter ${state.market === group ? "active" : ""}" style="--group-color:${groupMeta[group].color}" data-market="${group}" type="button"><i></i><span>${group}</span><b>${count}</b></button>`;
  }).join("");
}

function renderTimeframes() {
  const frames = ["Weekly", "Daily", "4H", "1H", "15m"];
  $("#timeframeFilters").innerHTML = frames.map(frame => `<button class="filter-pill ${state.timeframe === frame ? "active" : ""}" data-timeframe="${frame}" type="button">${frame}</button>`).join("");
}

function filteredSetups() {
  const query = state.search.trim().toLowerCase();
  let list = setups;
  if (state.view === "watchlist") {
    list = list.filter(s => state.watchlist.includes(s.id));
  } else if (state.view === "compare") {
    list = list.filter(s => state.comparison.includes(s.id));
  } else {
    list = list
      .filter(s => state.market === "All Markets" || s.group === state.market)
      .filter(s => s.timeframe === state.timeframe)
      .filter(s => state.condition === "all" || s.conditionFamily === state.condition);
  }
  return list
    .filter(s => !query || `${s.symbol} ${s.name} ${s.group}`.toLowerCase().includes(query))
    .sort((a, b) => state.sort === "rr" ? b.rr - a.rr : state.sort === "recent" ? a.updated - b.updated : b.score - a.score);
}

// Scoped like the sidebar market-nav badges: current timeframe + market +
// condition + search, everything except the watchlist/compare view. Without
// the timeframe filter this mixes a market's Weekly bias with its 15m bias
// in the same Bullish/Bearish bucket, and "Markets scanned" over-counts by
// 5x (one row per instrument per timeframe) instead of counting markets.
function groupFilteredSetups() {
  const query = state.search.trim().toLowerCase();
  return setups
    .filter(s => s.timeframe === state.timeframe)
    .filter(s => state.market === "All Markets" || s.group === state.market)
    .filter(s => state.condition === "all" || s.conditionFamily === state.condition)
    .filter(s => !query || `${s.symbol} ${s.name} ${s.group}`.toLowerCase().includes(query));
}

// The subtitle under each symbol: honestly distinguishes "fresh live read"
// from "last known value, now stale" from "never scanned" from "just failed
// with no prior data" - never presents cached/stale data as if it were live.
function sourceLabel(s) {
  if (s.comingSoon) return `${s.group} · COMING SOON`;
  if (s.stale) return `${s.group} · LAST KNOWN (${timeAgo(s.cachedAtMs)})`;
  if (s.live) return s.liveSource ? `${s.group} · LIVE (${s.liveSource})` : `${s.group} · LIVE (scanned)`;
  if (s.hydrated && s.liveError) return `${s.group} · FAILED: ${s.liveError}`;
  if (s.liveError && !/waiting|not yet scanned|first scan/i.test(s.liveError)) return `${s.group} · Feed unavailable`;
  return `${s.group} · Awaiting live data`;
}

function renderSetupList() {
  const results = filteredSetups();
  $("#resultCount").textContent = `${results.length} result${results.length === 1 ? "" : "s"}`;
  $("#setupList").innerHTML = results.map(s => `
    <button class="setup-card ${state.selected === s.id ? "active" : ""} ${s.comingSoon ? "coming-soon" : ""} ${s.stale ? "stale-data" : ""}" data-setup="${s.id}" type="button">
      <div class="setup-card-top">
        <div class="asset-symbol"><span class="asset-icon" style="--group-color:${groupMeta[s.group].color}">${s.icon}</span><span><strong>${s.symbol}</strong><small title="${s.liveError || ""}" ${s.comingSoon || s.stale ? 'class="coming-soon-text"' : ""}>${sourceLabel(s)}</small></span></div>
        <span class="score-ring" style="--score:${s.score};--score-color:${scoreColor(s.score)}"><b>${s.comingSoon ? "—" : s.score}</b></span>
      </div>
      <div class="setup-card-middle"><span class="direction ${directionClass(s.direction)}">${s.comingSoon ? "NOT LIVE" : s.direction.toUpperCase()}</span><span class="condition">${s.condition}${s.grade ? ` · ${s.grade}` : ""}</span>${!s.comingSoon && isLetterGrade(s.grade) ? `<span class="entry-status-tag ${s.triggered ? "triggered" : "pending"}">${s.triggered ? "Triggered" : "Pending"}</span>` : ""}<span class="timeframe">${s.timeframe}</span></div>
      <div class="setup-card-bottom">
        <span class="mini-stat"><span>Entry</span><strong>${s.comingSoon ? "—" : formatPrice(s.entry, s.decimals)}</strong></span>
        <span class="mini-stat"><span>R:R</span><strong>${s.comingSoon ? "—" : `${s.rr.toFixed(1)}R`}</strong></span>
        <span class="mini-stat"><span>Confluences</span><strong>${s.comingSoon ? "—" : s.confluences.length}</strong></span>
        ${s.comingSoon ? "" : `<span class="card-actions">
          <span class="card-action ${state.watchlist.includes(s.id) ? "selected" : ""}" data-action="watch" title="Add to watchlist">${state.watchlist.includes(s.id) ? "★" : "☆"}</span>
          <span class="card-action ${state.comparison.includes(s.id) ? "selected" : ""}" data-action="compare" title="Compare setup">⇄</span>
        </span>`}
      </div>
    </button>`).join("");
  const emptyState = $("#emptyState");
  if (emptyState) {
    const [title, message] = state.view === "watchlist"
      ? ["Your watchlist is empty", "Use the ☆ action on any setup card to add it here."]
      : state.view === "compare"
      ? ["Select at least two setups to compare", "Use the ⇄ action on any setup card, then reopen this tab."]
      : ["No matching setups", "Adjust your market, timeframe, or condition filters."];
    const heading = emptyState.querySelector("h3");
    const body = emptyState.querySelector("p");
    if (heading) heading.textContent = title;
    if (body) body.textContent = message;
    emptyState.hidden = results.length > 0;
  }
  $("#setupList").hidden = results.length === 0;
}

function zoneParts(date, zone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(p => p.type !== "literal").map(p => [p.type, p.value]));
}

function zoneOffsetHours(zone, date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(date).filter(p => p.type !== "literal").map(p => [p.type, p.value]));
  const representedUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round(((representedUtc - date.getTime()) / 3600000) * 2) / 2;
}

function localHourToUtc(zone, localHour, date = new Date()) {
  return ((localHour - zoneOffsetHours(zone, date)) % 24 + 24) % 24;
}

function addHours(hour, amount) { return (hour + amount + 24) % 24; }

function setHeatRange(levels, start, end, value) {
  let cursor = Math.floor(start);
  const finish = Math.ceil(end);
  for (let guard = 0; guard < 24; guard++) {
    const hour = ((cursor % 24) + 24) % 24;
    levels[hour] = Math.max(levels[hour], value);
    cursor += 1;
    if (((cursor - finish) % 24 + 24) % 24 === 0) break;
  }
}

function volatilityModel(setup, now = new Date()) {
  const londonOpen = localHourToUtc("Europe/London", 8, now);
  const londonClose = localHourToUtc("Europe/London", 17, now);
  const newYorkOpen = localHourToUtc("America/New_York", 8, now);
  const tokyoOpen = localHourToUtc("Asia/Tokyo", 8, now);
  const overlapEnd = londonClose;
  const levels = Array(24).fill(setup.group.includes("Crypto") ? 2 : 1);
  const windows = [];

  if (setup.group === "FX") {
    setHeatRange(levels, tokyoOpen, addHours(tokyoOpen, 3), setup.symbol.includes("JPY") ? 3 : 2);
    setHeatRange(levels, londonOpen, addHours(londonOpen, 3), 3);
    setHeatRange(levels, newYorkOpen, overlapEnd, 4);
    windows.push([newYorkOpen, overlapEnd, "London–New York overlap", "Peak liquidity for USD, GBP and EUR pairs.", true]);
    windows.push([londonOpen, addHours(londonOpen, 3), "London opening drive", "Strong price discovery for European currencies.", false]);
    if (setup.symbol.includes("JPY")) windows.push([tokyoOpen, addHours(tokyoOpen, 3), "Tokyo opening drive", "Additional JPY liquidity and regional participation.", false]);
  } else if (setup.group === "Metals") {
    setHeatRange(levels, londonOpen, addHours(londonOpen, 3), 3);
    setHeatRange(levels, addHours(newYorkOpen, -1), addHours(newYorkOpen, 5), 4);
    windows.push([addHours(newYorkOpen, -1), addHours(newYorkOpen, 4), "US data & New York flow", "Often the strongest gold and silver repricing window.", true]);
    windows.push([londonOpen, addHours(londonOpen, 3), "London metals window", "European liquidity and positioning become active.", false]);
  } else if (setup.group === "Energy") {
    setHeatRange(levels, londonOpen, newYorkOpen, 2);
    setHeatRange(levels, newYorkOpen, addHours(newYorkOpen, 6), 4);
    windows.push([newYorkOpen, addHours(newYorkOpen, 6), "New York energy window", "Highest typical WTI/Brent participation; check inventory events.", true]);
    windows.push([newYorkOpen, overlapEnd, "London–New York overlap", "Cross-region liquidity can accelerate directional moves.", false]);
  } else {
    setHeatRange(levels, londonOpen, addHours(londonOpen, 3), 3);
    setHeatRange(levels, newYorkOpen, overlapEnd, 4);
    setHeatRange(levels, addHours(newYorkOpen, 0), addHours(newYorkOpen, 5), 3);
    windows.push([newYorkOpen, overlapEnd, "Europe–US overlap", "Typically the deepest cross-region crypto liquidity.", true]);
    windows.push([londonOpen, addHours(londonOpen, 3), "European activation", "European participation often expands the overnight range.", false]);
    windows.push([newYorkOpen, addHours(newYorkOpen, 4), "US cash-session flow", "Macro headlines and risk sentiment can lift volatility.", false]);
  }
  return { levels, windows };
}

function formatWindow(start, end, now = new Date()) {
  const hour = value => `${String(Math.floor(value)).padStart(2, "0")}:00`;
  const ukOffset = zoneOffsetHours("Europe/London", now);
  return `${hour(start)}–${hour(end)} UTC · ${hour(addHours(start, ukOffset))}–${hour(addHours(end, ukOffset))} UK`;
}

function renderSessions(setup) {
  const now = new Date();
  $("#utcClock").textContent = now.toLocaleTimeString("en-GB", { timeZone: "UTC", hour12: false });
  const timezoneClock = $("#timezoneClock");
  if (timezoneClock) {
    try {
      timezoneClock.textContent = now.toLocaleTimeString("en-GB", { timeZone: state.timezone, hour12: false });
    } catch {
      timezoneClock.textContent = now.toLocaleTimeString("en-GB", { hour12: false }); // unsupported zone string - fall back honestly
    }
  }
  const timezoneLabel = TIMEZONE_OPTIONS.find(t => t.zone === state.timezone)?.label;
  const timezoneClockLabel = $("#timezoneClockLabel");
  if (timezoneClockLabel) timezoneClockLabel.textContent = timezoneLabel ? timezoneLabel.replace(/ \(.+\)$/, "") : state.timezone;
  $("#sessionCards").innerHTML = sessions.map(session => {
    const parts = zoneParts(now, session.zone);
    const hour = Number(parts.hour);
    const weekday = !["Sat", "Sun"].includes(parts.weekday);
    const open = weekday && hour >= session.open && hour < session.close;
    return `<article class="session-card ${open ? "open" : ""}"><div class="session-card-top"><i class="region-dot"></i><h3>${session.name}</h3><span class="session-status">${open ? "OPEN" : "CLOSED"}</span></div><div class="session-clock">${parts.hour}:${parts.minute}:${parts.second}</div><p>${session.region} · ${session.relevance}</p></article>`;
  }).join("");

  const model = volatilityModel(setup, now);
  const currentHour = now.getUTCHours();
  $("#heatmapTitle").textContent = `${setup.symbol} typical volatility by UTC hour`;
  $("#windowMarket").textContent = `${setup.group} · DST-aware`;
  $("#volatilityHeatmap").innerHTML = model.levels.map((level, hour) => `<span class="heat-cell level-${level} ${hour === currentHour ? "current" : ""}" title="${String(hour).padStart(2,"0")}:00 UTC · ${["","Low","Active","High","Peak"][level]}"></span>`).join("");
  $("#heatmapAxis").innerHTML = model.levels.map((_, hour) => `<span>${hour % 3 === 0 ? String(hour).padStart(2,"0") : ""}</span>`).join("");
  $("#bestWindowList").innerHTML = model.windows.map(window => `<div class="best-window ${window[4] ? "peak" : ""}"><strong>${window[4] ? "PEAK · " : ""}${formatWindow(window[0], window[1], now)}</strong><span>${window[2]} — ${window[3]}</span></div>`).join("");
}

function scenarioData(setup, scenario) {
  const risk = Math.abs(setup.entry - setup.stop);
  if (scenario === "Bullish") return {
    text: `If price confirms above ${formatPrice(setup.entry, setup.decimals)} with displacement, favour continuation toward the external liquidity objective. Trail only after a new protected swing forms.`,
    trigger: setup.direction === "Short" ? setup.stop : setup.entry,
    entry: setup.entry,
    stop: setup.stop,
    target: setup.target
  };
  if (scenario === "Bearish") return {
    text: `If price closes through the protected level at ${formatPrice(setup.stop, setup.decimals)}, the primary thesis is invalid. Stand aside and reassess from the next higher-timeframe zone.`,
    trigger: setup.stop,
    entry: setup.stop,
    stop: setup.entry,
    target: setup.stop - (setup.entry - setup.stop) * 1.5
  };
  return {
    text: `Wait for price to trade into the entry zone, then require a lower-timeframe structure shift in the planned direction. Take partial profit near 1.5R and protect the position before the final target.`,
    trigger: setup.entry,
    entry: setup.entry,
    stop: setup.stop,
    target: setup.target
  };
}

// Computed live from the sibling setups sharing this symbol, rather than
// stored per-setup - each of the 5 timeframes is scanned independently by
// the backend, so this always reflects whatever's currently in memory for
// each one (real result, stale last-known, or never-scanned) instead of a
// snapshot frozen at hydration time.
function biasesFor(symbol) {
  const result = {};
  for (const tf of timeframes) {
    const sibling = setups.find(s => s.symbol === symbol && s.timeframe === tf.label);
    if (!sibling || !sibling.hydrated) { result[tf.label] = "Not yet scanned"; continue; }
    const label = sibling.direction === "Long" ? "Bullish" : sibling.direction === "Short" ? "Bearish" : "No setup";
    result[tf.label] = sibling.stale ? `${label} (last known)` : label;
  }
  return result;
}

function renderInspection() {
  const setup = setups.find(s => s.id === state.selected) || filteredSetups()[0] || setups[0];
  state.selected = setup.id;
  const scenario = scenarioData(setup, state.scenario);
  const liveLevels = overlayLevels(setup);
  const targetY = liveLevels[0].y;
  const entryY = liveLevels[1].y;
  const stopY = liveLevels[2].y;
  const pathColour = setup.direction === "Short" ? "#ff6f78" : "#52d49c";
  // The zone-quality family's label always mentions "order block", "FVG" AND
  // "Willis Zone" together (it's one family covering all three) - only its
  // basis text says which one actually applied, so check that, not the label.
  const zoneEntry = setup.confluences.find(item => /order block, fvg or willis zone quality/i.test(item));
  const zoneBasis = zoneEntry ? zoneEntry.slice(zoneEntry.indexOf(": ") + 2) : "";
  const hasWillis = /willis zone/i.test(zoneBasis);
  const hasOrderBlock = !hasWillis && /valid order block present/i.test(zoneBasis);
  const hasFvg = !hasWillis && !hasOrderBlock && /fair value gap present/i.test(zoneBasis);
  const primaryZoneLabel = hasOrderBlock ? "ORDER BLOCK / ENTRY ZONE" : `${setup.levels[0][0].toUpperCase()} / ENTRY ZONE`;
  const secondaryZoneLabel = hasFvg ? "FVG / IMBALANCE" : hasWillis ? "WILLIS ZONE" : "STRUCTURE CONFIRMATION";
  $("#inspectionPanel").innerHTML = `
    <header class="inspection-head">
      <div class="inspection-title">
        <span class="asset-icon" style="--group-color:${groupMeta[setup.group].color}">${setup.icon}</span>
        <div><h2>${setup.symbol}</h2><p>${setup.name} · ${setup.group}</p></div>
        <div class="inspection-head-actions">
          ${setup.comingSoon ? "" : `
          <button class="watch-button ${state.watchlist.includes(setup.id) ? "selected" : ""}" data-detail-action="watch" type="button">${state.watchlist.includes(setup.id) ? "★ Watching" : "☆ Watch"}</button>
          <button class="compare-button ${state.comparison.includes(setup.id) ? "selected" : ""}" data-detail-action="compare" type="button">⇄ Compare</button>`}
        </div>
      </div>
      ${setup.comingSoon ? `<div class="demo-tag" style="margin:0 0 12px">COMING SOON · ${setup.symbol} analysis isn't wired to a live data source yet</div>` : ""}
      ${!setup.comingSoon && setup.stale ? `<div class="demo-tag" style="margin:0 0 12px">LAST KNOWN RESULT (${timeAgo(setup.cachedAtMs)}) · ${setup.liveError || "Backend did not return a fresh result on the last poll"}</div>` : ""}
      ${!setup.comingSoon && !setup.hydrated ? `<div class="demo-tag" style="margin:0 0 12px">AWAITING FIRST SCAN · No result from the backend yet</div>` : ""}
      <div class="signal-row">
        <div class="signal-stat"><span>Bias</span><strong class="${setup.direction === "Long" ? "positive" : setup.direction === "Short" ? "negative" : ""}">${setup.direction}</strong></div>
        <div class="signal-stat"><span>Timeframe</span><strong>${setup.timeframe}</strong></div>
        <div class="signal-stat"><span>Market Condition</span><strong>${setup.condition}</strong></div>
        <div class="signal-stat"><span>${isLetterGrade(setup.grade) ? "Grade" : "Status"}</span><strong>${setup.grade || "—"}</strong></div>
        <div class="signal-stat"><span>${isLetterGrade(setup.grade) ? "Confidence" : "Score (Not Tradeable)"}</span><strong class="${isLetterGrade(setup.grade) ? "" : "not-tradeable-score"}">${setup.comingSoon ? "—" : `${setup.score}/${setup.scoreThreshold}`}</strong></div>
        <div class="signal-stat"><span>Projected R:R</span><strong>${setup.comingSoon ? "—" : `${setup.rr.toFixed(1)}R`}</strong></div>
        ${!setup.comingSoon && isLetterGrade(setup.grade) ? `
        <div class="signal-stat"><span>Entry Status</span><strong class="${setup.triggered ? "positive" : "pending"}">${setup.triggered ? "Triggered" : "Pending"}</strong></div>` : ""}
      </div>
      ${!setup.comingSoon && setup.scoreFloorNote ? `<div class="demo-tag pending-tag" style="margin:12px 0 0">${setup.scoreFloorNote}</div>` : ""}
      ${!setup.comingSoon && isLetterGrade(setup.grade) && !setup.triggered ? `<div class="demo-tag pending-tag" style="margin:12px 0 0">PENDING. Price has not traded into the entry zone yet. This is not a live position. Do not treat it as an active trade.</div>` : ""}
    </header>
    <div class="inspection-body">
      <section>
        <div class="section-heading"><h3>Live price structure</h3><span class="chart-source-note">TradingView · ${setup.timeframe}${setup.liveSource && setup.lastClosedCandleUtc ? ` · ${escapeSignalText(setup.liveSource)} scan candle closed ${escapeSignalText(formatInUserTimezone(setup.lastClosedCandleUtc))}` : ""}</span></div>
        <div class="chart-wrap" id="chartWrap">
          <div class="live-chart" id="liveChart"><div class="chart-loading">Loading ${setup.symbol} live chart…</div></div>
          <button class="overlay-toggle" id="overlayToggle" type="button">RST ANALYSIS OVERLAY: ${state.overlayVisible ? "ON" : "OFF"}</button>
          <button class="fullscreen-toggle" id="chartFullscreen" type="button" aria-label="View chart and RST markups in full screen">⛶ RST FULL SCREEN</button>
          <span class="fullscreen-hint">RST markups retained · Press Esc to exit</span>
          <div class="analysis-overlay ${state.overlayVisible ? "" : "hidden"}" id="analysisOverlay">
            <span class="overlay-context">⚠ APPROXIMATE OVERLAY - NOT ALIGNED TO TRADINGVIEW'S PRICE SCALE. EXACT PRICE IS LABELLED ON EACH LINE.</span>
            <div class="analysis-zone entry-zone" style="--zone-y:${Math.max(3, entryY - 3)}%"><span>${primaryZoneLabel}</span></div>
            <div class="analysis-zone fvg-zone" style="--zone-y:${Math.max(4, ((entryY + targetY) / 2) - 2)}%"><span>${secondaryZoneLabel}</span></div>
            <svg class="direction-path" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <defs><marker id="signalArrow" markerWidth="7" markerHeight="7" refX="5" refY="3.5" orient="auto"><polygon points="0 0, 7 3.5, 0 7" fill="${pathColour}" /></marker></defs>
              <path d="M 56 ${entryY} C 65 ${entryY}, 70 ${targetY}, 80 ${targetY}" stroke="${pathColour}" marker-end="url(#signalArrow)" />
            </svg>
            <span class="liquidity-ring" style="--ring-y:${Math.max(3, targetY - 4)}%"><b>LIQUIDITY OBJECTIVE</b></span>
            <span class="sweep-marker" style="--sweep-y:${Math.min(90, stopY - 2)}%"><b>INVALIDATION / SWEEP ZONE</b></span>
            ${liveLevels.map(level => `<div class="overlay-line" style="--level-y:${level.y}%;--level-color:${level.colour}"><span>${level.label} · ${formatPrice(level.value, setup.decimals)}</span></div>`).join("")}
            ${setup.confluences.slice(0,5).map((item, index) => `<span class="chart-pin" style="--pin-x:${22 + index * 13}%;--pin-y:${18 + ((setup.score + index * 17) % 58)}%" title="${confluenceType(item)}: ${item}">${index + 1}</span>`).join("")}
          </div>
          <aside class="fullscreen-analysis-panel" id="fullscreenAnalysisPanel">
            <header><span>RST VISUAL JUSTIFICATION</span><strong>${setup.symbol} · ${setup.direction.toUpperCase()} · ${setup.score}/100</strong></header>
            <div class="fullscreen-levels">
              <div class="target"><span>Exit / target</span><strong>${formatPrice(setup.target, setup.decimals)}</strong></div>
              <div class="entry"><span>Entry</span><strong>${formatPrice(setup.entry, setup.decimals)}</strong></div>
              <div class="stop"><span>Stop loss</span><strong>${formatPrice(setup.stop, setup.decimals)}</strong></div>
            </div>
            <div class="fullscreen-confluences">${setup.confluences.slice(0,5).map((item, index) => `<div><b>${index + 1}</b><span><em>${confluenceType(item)}</em>${item}</span></div>`).join("")}</div>
            <p>Exact displayed prices. Vertical placement is relative because TradingView’s embedded price scale is isolated from external drawings.</p>
          </aside>
        </div>
        <div class="annotation-legend">${setup.confluences.slice(0,5).map((item, index) => `<div><b>${index + 1}</b><span><em>${confluenceType(item)}</em>${item}</span></div>`).join("")}</div>
        <p class="overlay-caveat">⚠ The entry/stop/target lines are positioned relative to <em>each other</em>, not to TradingView's own price axis - the free embedded chart doesn't expose its price-to-pixel scale to outside code, so exact vertical alignment isn't possible here. Always read the exact price printed on each line's label, not its height on screen.</p>
        <p class="markup-tip">Use <strong>RST Full Screen</strong> to keep the entry, target, stop and confluence layers visible. TradingView’s internal full-screen control can only expand its own embedded chart.</p>
      </section>
      <div class="detail-grid">
        <section class="detail-card">
          <div class="section-heading"><h3>Key levels</h3><span>${setup.levels.length} mapped</span></div>
          <div class="level-list">${setup.levels.map(l => `<div class="level-row"><span>${l[0]}</span><strong>${l[1]}</strong><small>${l[2]}</small></div>`).join("")}</div>
        </section>
        <section class="detail-card">
          <div class="section-heading"><h3>Model scores</h3><span>All 4 models, this scan</span></div>
          <div class="level-list">${setup.modelScores.length ? setup.modelScores.map(m => `
            <div class="level-row">
              <span>${formatEnumName(m.model)}${m.direction ? ` (${m.direction})` : ""}</span>
              <strong class="${m.qualified ? "positive" : ""}">${m.score}/${m.threshold}</strong>
              <small>${m.qualified ? `Qualified - ${m.grade}` : !m.detected ? "Precondition not met" : !m.mandatoryGatesPassed ? "Mandatory gate not met" : "Below threshold"}</small>
            </div>`).join("") : `<p class="markup-tip">${setup.hydrated ? "No per-model scores returned for this scan." : "Awaiting the backend's first scan."}</p>`}</div>
        </section>
        <section class="detail-card">
          <div class="section-heading"><h3>Confluence stack</h3><span>${setup.confluences.length} / 8 families scored</span></div>
          <div class="confluence-list">${setup.confluences.length ? setup.confluences.map(c => `<div class="confluence-item"><i>✓</i><span>${c}</span></div>`).join("") : `<p class="markup-tip">${setup.hydrated ? "No confluence family scored above zero for this setup." : "Awaiting the backend's first scan."}</p>`}</div>
        </section>
        <section class="detail-card reasoning-card">
          <div class="section-heading"><h3>Setup reasoning</h3><span>Top-down analysis</span></div>
          <p>${setup.reasoning}</p>
          <div class="top-down">${Object.entries(biasesFor(setup.symbol)).map(([frame, bias]) => `<div class="bias-cell"><span>${frame}</span><strong class="${bias.includes("Bullish") ? "positive" : bias.includes("Bearish") ? "negative" : ""}">${bias}</strong></div>`).join("")}</div>
        </section>
        <section class="detail-card scenario-card">
          <div class="section-heading"><h3>Entry & exit scenarios</h3><span>Conditional planning</span></div>
          <div class="tab-list">${["Base", "Bullish", "Bearish"].map(tab => `<button class="scenario-tab ${state.scenario === tab ? "active" : ""}" data-scenario="${tab}" type="button">${tab} case</button>`).join("")}</div>
          <div class="scenario-content"><p>${scenario.text}</p><div class="scenario-levels"><div><span>Trigger</span><strong>${formatPrice(scenario.trigger, setup.decimals)}</strong></div><div><span>Entry</span><strong>${formatPrice(scenario.entry, setup.decimals)}</strong></div><div><span>Protective stop</span><strong>${formatPrice(scenario.stop, setup.decimals)}</strong></div><div><span>Exit target</span><strong>${formatPrice(scenario.target, setup.decimals)}</strong></div></div></div>
        </section>
        <section class="detail-card risk-card">
          <div class="section-heading"><h3>Capital-aware risk calculator</h3><span>Default risk: 1% · ${state.scenario} case</span></div>
          <div class="risk-inputs">
            <label>Account balance (£)<input id="balanceInput" type="number" min="1" step="100" value="10000" /></label>
            <label>Risk %<input id="riskInput" type="number" min="0.1" max="2" step="0.1" value="1" /></label>
            <label>Entry<input id="entryInput" type="number" step="any" value="${scenario.entry}" /></label>
            <label>Stop<input id="stopInput" type="number" step="any" value="${scenario.stop}" /></label>
            <label>Target<input id="targetInput" type="number" step="any" value="${scenario.target}" /></label>
          </div>
          <div class="risk-results"><span>Risk amount<strong id="riskAmount">£100.00</strong></span><span>Price-risk units<strong id="positionUnits">—</strong></span><span>Calculated R:R<strong id="calculatedRR">—</strong></span></div>
          <p class="risk-warning" id="riskWarning" hidden></p>
          <p class="disclaimer">Position units are a price-distance illustration and do not account for contract size, leverage, spread, fees, slippage, or broker specifications. Validate every order independently. Risk is capped at 2% in this workspace.</p>
        </section>
      </div>
    </div>`;
  calculateRisk();
  renderLiveChart(setup);
  renderLiveIntelligence(setup);
  renderSessions(setup);
}

function calculateRisk() {
  const setup = setups.find(s => s.id === state.selected);
  const balanceInput = $("#balanceInput");
  const stopInput = $("#stopInput");
  const riskInput = $("#riskInput");

  const rawBalance = Number(balanceInput?.value);
  const balanceInvalid = !!balanceInput && balanceInput.value !== "" && (!Number.isFinite(rawBalance) || rawBalance <= 0);
  const balance = balanceInvalid ? 0 : Math.max(0, rawBalance || 0);
  const riskPct = Math.min(2, Math.max(0, Number(riskInput?.value || 0)));
  const entry = Number($("#entryInput")?.value || 0);
  const stop = Number(stopInput?.value || 0);
  const target = Number($("#targetInput")?.value || 0);

  // The Bearish scenario inverts entry/stop (it plans the invalidation move,
  // not the primary direction), so a stop-vs-entry check has to compare
  // against the effective direction of the case being sized, not always the
  // setup's base direction - otherwise every Bearish case on a Long setup
  // would be flagged as invalid even though it's inverted on purpose.
  const effectiveDirection = state.scenario === "Bearish"
    ? (setup?.direction === "Long" ? "Short" : setup?.direction === "Short" ? "Long" : null)
    : setup?.direction;
  const directionInvalid = !!effectiveDirection && (
    (effectiveDirection === "Long" && stop >= entry) ||
    (effectiveDirection === "Short" && stop <= entry)
  );
  // Real QA finding: with no determined bias (setup.direction is "Neutral"),
  // this whole check was skipped entirely - an equally nonsensical stop
  // silently produced a confident-looking R:R with no warning at all. Bug
  // in the first attempt at this fix: effectiveDirection for a Neutral
  // setup is the literal string "Neutral" (truthy), so `!effectiveDirection`
  // never actually fired - has to check membership, not truthiness.
  const biasUndetermined = effectiveDirection !== "Long" && effectiveDirection !== "Short";

  balanceInput?.classList.toggle("input-invalid", balanceInvalid);
  stopInput?.classList.toggle("input-invalid", directionInvalid);
  stopInput?.classList.toggle("input-warning", biasUndetermined && !directionInvalid);

  const riskAmount = balance * riskPct / 100;
  const distance = Math.abs(entry - stop);
  const units = distance ? riskAmount / distance : 0;
  const rr = distance ? Math.abs(target - entry) / distance : 0;

  const warning = $("#riskWarning");
  if (warning) {
    if (balanceInvalid) warning.textContent = "Account balance must be a positive number.";
    else if (directionInvalid) warning.textContent = `Stop must be ${effectiveDirection === "Long" ? "below" : "above"} entry for this ${effectiveDirection.toLowerCase()} case - the current values don't form a valid trade.`;
    else if (biasUndetermined) warning.textContent = "This setup has no determined bias, so R:R cannot be directionally validated. Treat any number here as informational only.";
    else warning.textContent = "";
    warning.hidden = !(balanceInvalid || directionInvalid || biasUndetermined);
  }

  if ($("#riskAmount")) $("#riskAmount").textContent = balanceInvalid ? "—" : `£${riskAmount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if ($("#positionUnits")) $("#positionUnits").textContent = (!balanceInvalid && units) ? units.toLocaleString("en-GB", { maximumFractionDigits: 4 }) : "—";
  if ($("#calculatedRR")) $("#calculatedRR").textContent = (!directionInvalid && !biasUndetermined && rr) ? `${rr.toFixed(2)}R` : "—";
  if (riskInput && Number(riskInput.value) > 2) riskInput.value = 2;
}

function toggleComparison(id) {
  if (state.comparison.includes(id)) state.comparison = state.comparison.filter(x => x !== id);
  else if (state.comparison.length < 3) state.comparison.push(id);
  else return showToast("Compare up to three setups at a time");
  savePersistedIds("rst_comparison", state.comparison);
  renderSetupList();
  renderInspection();
  renderCompareTray();
}

function toggleWatch(id) {
  if (state.watchlist.includes(id)) state.watchlist = state.watchlist.filter(x => x !== id);
  else state.watchlist.push(id);
  savePersistedIds("rst_watchlist", state.watchlist);
  $("#watchCount").textContent = state.watchlist.length;
  renderSetupList();
  renderInspection();
  showToast(state.watchlist.includes(id) ? "Added to watchlist" : "Removed from watchlist");
}

function renderCompareTray() {
  const count = state.comparison.length;
  $("#compareTray").hidden = count === 0;
  $("#compareCount").textContent = count;
  $("#navCompareCount").textContent = count;
  $("#compareChips").innerHTML = state.comparison.map(id => `<span class="compare-chip">${setups.find(s => s.id === id).symbol} · ${setups.find(s => s.id === id).timeframe}</span>`).join("");
  $("#openCompare").disabled = count < 2;
}

function openComparison() {
  if (state.comparison.length < 2) return;
  const selected = state.comparison.map(id => setups.find(s => s.id === id));
  const row = (label, values, renderer = value => `<strong>${value}</strong>`) => `<div class="comparison-row" style="--columns:${selected.length}"><div class="row-label">${label}</div>${values.map(renderer).join("")}</div>`;
  $("#comparisonGrid").innerHTML = [
    row("Market", selected, s => `<div class="comparison-asset"><strong>${s.symbol}</strong><small>${s.group} · ${s.timeframe}</small></div>`),
    row("Bias", selected.map(s => s.direction)),
    row("Market Condition", selected.map(s => s.condition)),
    row("Confidence", selected.map(s => `${s.score}/100`)),
    row("Confluences", selected.map(s => `${s.confluences.length} confirmed`)),
    row("Entry", selected.map(s => formatPrice(s.entry, s.decimals))),
    row("Stop", selected.map(s => formatPrice(s.stop, s.decimals))),
    row("Target", selected.map(s => formatPrice(s.target, s.decimals))),
    row("Projected R:R", selected.map(s => `${s.rr.toFixed(1)}R`)),
    row("Reasoning", selected, s => `<p>${s.reasoning}</p>`)
  ].join("");
  $("#compareModal").hidden = false;
  document.body.style.overflow = "hidden";
}

function closeComparison() {
  $("#compareModal").hidden = true;
  document.body.style.overflow = "";
}

function syncFullscreenButton() {
  const chart = $("#chartWrap");
  const button = $("#chartFullscreen");
  if (!chart || !button) return;
  const expanded = document.fullscreenElement === chart || chart.classList.contains("chart-expanded");
  button.textContent = expanded ? "× EXIT RST FULL SCREEN" : "⛶ RST FULL SCREEN";
  button.setAttribute("aria-label", expanded ? "Exit full screen chart" : "View chart in full screen");
}

async function toggleChartFullscreen() {
  const chart = $("#chartWrap");
  if (!chart) return;

  if (document.fullscreenElement) {
    await document.exitFullscreen?.();
    return;
  }

  if (chart.classList.contains("chart-expanded")) {
    chart.classList.remove("chart-expanded");
    document.body.classList.remove("chart-expanded-open");
    syncFullscreenButton();
    return;
  }

  state.overlayVisible = true;
  $("#analysisOverlay")?.classList.remove("hidden");
  if ($("#overlayToggle")) $("#overlayToggle").textContent = "RST ANALYSIS OVERLAY: ON";

  if (chart.requestFullscreen && document.fullscreenEnabled !== false) {
    try {
      await chart.requestFullscreen();
      return;
    } catch (_) {
      // Some mobile and embedded browsers restrict the native API; use the in-page fallback.
    }
  }

  chart.classList.add("chart-expanded");
  document.body.classList.add("chart-expanded-open");
  syncFullscreenButton();
}

let toastTimer;
function showToast(message) {
  clearTimeout(toastTimer);
  $("#toast").textContent = message;
  $("#toast").classList.add("show");
  toastTimer = setTimeout(() => $("#toast").classList.remove("show"), 1800);
}

function renderSummaryStrip() {
  const scoped = groupFilteredSetups();
  // "Qualified" = the real ConfluenceScorer grade (A+/A/B), not an arbitrary
  // confluence count - see QUALIFIED_GRADES.
  const qualified = scoped.filter(s => QUALIFIED_GRADES.has(s.grade));
  $("#marketCount").textContent = scoped.length;
  $("#qualifiedCount").textContent = qualified.length;
  $("#bullishCount").textContent = scoped.filter(s => s.direction === "Long").length;
  $("#bearishCount").textContent = scoped.filter(s => s.direction === "Short").length;
  $("#averageRR").textContent = qualified.length ? `${(qualified.reduce((sum, s) => sum + s.rr, 0) / qualified.length).toFixed(1)}R` : "—";

  const liveCount = setups.filter(s => s.live).length;
  const tag = $("#liveStatusTag");
  if (tag) {
    tag.textContent = liveCount === 0 ? "DEMONSTRATION DATA" : liveCount === setups.length ? "ALL LIVE" : `${liveCount}/${setups.length} LIVE · REST DEMO`;
    tag.classList.toggle("live-tag", liveCount > 0);
  }
}

function refresh() {
  renderSummaryStrip();
  renderMarketNav();
  renderTimeframes();
  renderSetupList();
  const watchCount = $("#watchCount");
  if (watchCount) watchCount.textContent = state.watchlist.length;
  const results = filteredSetups();
  if (results.length && !results.some(s => s.id === state.selected)) state.selected = results[0].id;
  renderInspection();
}

function initApp() {
  document.addEventListener("click", event => {
    const scrollTarget = event.target.closest("[data-scroll]");
    if (scrollTarget) {
      const destination = document.getElementById(scrollTarget.dataset.scroll);
      if (destination) destination.scrollIntoView({ behavior: "smooth", block: "start" });
      state.view = "all";
      $$(".nav-item").forEach(item => item.classList.remove("active"));
      scrollTarget.classList.add("active");
      $(".sidebar").classList.remove("open");
      refresh();
      return;
    }
    const navView = event.target.closest("[data-view]");
    if (navView) {
      // Compare/Watchlist are real views: they filter the Setups list to the
      // comparison-selected / starred ids (see filteredSetups()), and the
      // sidebar highlight follows the click like the scroll tabs above.
      // Clicking the same tab again returns to normal market/timeframe browsing.
      state.view = state.view === navView.dataset.view ? "all" : navView.dataset.view;
      $$(".nav-item").forEach(item => item.classList.remove("active"));
      (state.view === "all" ? $('[data-scroll="workspace"]') : navView).classList.add("active");
      refresh();
      $(".sidebar").classList.remove("open");
      return;
    }
    const fullscreenToggle = event.target.closest("#chartFullscreen");
    if (fullscreenToggle) {
      toggleChartFullscreen();
      return;
    }
    const overlayToggle = event.target.closest("#overlayToggle");
    if (overlayToggle) {
      state.overlayVisible = !state.overlayVisible;
      $("#analysisOverlay")?.classList.toggle("hidden", !state.overlayVisible);
      overlayToggle.textContent = `RST ANALYSIS OVERLAY: ${state.overlayVisible ? "ON" : "OFF"}`;
      return;
    }
    const catalyst = event.target.closest("[data-catalyst]");
    if (catalyst) {
      state.catalyst = catalyst.dataset.catalyst;
      $$("[data-catalyst]").forEach(button => button.classList.toggle("active", button === catalyst));
      showToast(`Catalyst check: ${state.catalyst}`);
      return;
    }
    const market = event.target.closest("[data-market]");
    if (market) {
      state.market = market.dataset.market;
      if (state.view !== "all") {
        state.view = "all";
        $$(".nav-item").forEach(item => item.classList.remove("active"));
        $('[data-scroll="workspace"]')?.classList.add("active");
      }
      refresh();
      return;
    }
    const timeframe = event.target.closest("[data-timeframe]");
    if (timeframe) {
      state.timeframe = timeframe.dataset.timeframe;
      savePersistedTimeframe(state.timeframe);
      if (state.view !== "all") {
        state.view = "all";
        $$(".nav-item").forEach(item => item.classList.remove("active"));
        $('[data-scroll="workspace"]')?.classList.add("active");
      }
      refresh();
      return;
    }
    const setupCard = event.target.closest("[data-setup]");
    if (setupCard) {
      const action = event.target.closest("[data-action]")?.dataset.action;
      if (action === "watch") toggleWatch(setupCard.dataset.setup);
      else if (action === "compare") toggleComparison(setupCard.dataset.setup);
      else { state.selected = setupCard.dataset.setup; state.scenario = "Base"; renderSetupList(); renderInspection(); }
      return;
    }
    const detailAction = event.target.closest("[data-detail-action]");
    if (detailAction) detailAction.dataset.detailAction === "watch" ? toggleWatch(state.selected) : toggleComparison(state.selected);
    const scenario = event.target.closest("[data-scenario]");
    if (scenario) { state.scenario = scenario.dataset.scenario; renderInspection(); }
  });

  const timezoneSelect = $("#timezoneSelect");
  if (timezoneSelect) {
    // If the detected/persisted zone isn't in the curated list (e.g. a less
    // common IANA zone the browser reports), add it as its own option
    // rather than silently falling back to a different country - never
    // misrepresent what zone is actually being used.
    const known = TIMEZONE_OPTIONS.some(t => t.zone === state.timezone);
    const options = known ? TIMEZONE_OPTIONS : [{ label: state.timezone, zone: state.timezone }, ...TIMEZONE_OPTIONS];
    timezoneSelect.innerHTML = options.map(t => `<option value="${t.zone}">${t.label}</option>`).join("");
    // Set the selection via the element's own value property rather than
    // baking a "selected" attribute into the template string - real QA
    // finding: the deployed build defaulted to the wrong option (Sydney)
    // despite the detected zone (Africa/Lagos) genuinely being in the list,
    // and this is the more robust, standard way to drive a <select>'s
    // initial value. Verify it actually took - if the browser didn't
    // accept it for any reason, fall back to UTC explicitly rather than
    // silently leaving the browser's own first-option default in place.
    timezoneSelect.value = state.timezone;
    if (timezoneSelect.value !== state.timezone) {
      state.timezone = "Etc/UTC";
      timezoneSelect.value = "Etc/UTC";
    }
    timezoneSelect.addEventListener("change", event => {
      state.timezone = event.target.value;
      savePersistedTimezone(state.timezone);
      renderTrackerRows();
      const selected = setups.find(setup => setup.id === state.selected) || setups[0];
      renderSessions(selected);
    });
  }

  $("#conditionFilter").addEventListener("change", event => { state.condition = event.target.value; refresh(); });
  $("#sortSelect").addEventListener("change", event => { state.sort = event.target.value; renderSetupList(); });
  $("#searchInput").addEventListener("input", event => { state.search = event.target.value; refresh(); });
  $("#inspectionPanel").addEventListener("input", event => { if (event.target.matches("#balanceInput,#riskInput,#entryInput,#stopInput,#targetInput")) calculateRisk(); });
  $("#openCompare").addEventListener("click", openComparison);
  $("#closeModal").addEventListener("click", closeComparison);
  $("#compareModal").addEventListener("click", event => { if (event.target === $("#compareModal")) closeComparison(); });
  $("#closeCompare").addEventListener("click", () => { state.comparison = []; renderSetupList(); renderInspection(); renderCompareTray(); });
  $("#trackerNavItem").addEventListener("click", () => { openSignalTracker(); $(".sidebar").classList.remove("open"); });
  $("#closeTracker").addEventListener("click", closeSignalTracker);
  $("#trackerModal").addEventListener("click", event => { if (event.target === $("#trackerModal")) closeSignalTracker(); });
  function activateTrackerTab(activeId, activeViewId) {
    for (const [tabId, viewId] of [["trackerTabStats", "trackerStatsView"], ["trackerTabLedger", "trackerLedgerView"], ["trackerTabVtb", "trackerVtbView"], ["trackerTabPcs", "trackerPcsView"], ["trackerTabStatus", "trackerStatusView"], ["trackerTabDiagnostics", "trackerDiagnosticsView"]]) {
      $(`#${tabId}`).classList.toggle("active", tabId === activeId);
      $(`#${viewId}`).hidden = viewId !== activeViewId;
    }
  }
  $("#trackerTabLedger").addEventListener("click", () => activateTrackerTab("trackerTabLedger", "trackerLedgerView"));
  $("#trackerTabStats").addEventListener("click", () => activateTrackerTab("trackerTabStats", "trackerStatsView"));
  $("#trackerTabVtb").addEventListener("click", () => {
    activateTrackerTab("trackerTabVtb", "trackerVtbView");
    renderVtbLedger();
  });
    $("#trackerTabPcs").addEventListener("click", () => {
      activateTrackerTab("trackerTabPcs", "trackerPcsView");
      renderPcsLedger();
    });
  $("#trackerTabDiagnostics").addEventListener("click", () => {
    activateTrackerTab("trackerTabDiagnostics", "trackerDiagnosticsView");
    renderDiagnostics();
  });
  $("#trackerTabStatus").addEventListener("click", () => {
    activateTrackerTab("trackerTabStatus", "trackerStatusView");
    renderSignalStatus();
  });
  $("#trackerStatusFilter").addEventListener("change", renderTrackerRows);
  $("#trackerSearch").addEventListener("input", renderTrackerRows);
  $("#trackerSelectAll").addEventListener("change", event => {
    const ids = filteredTrackerEntries().map(e => e.id);
    if (event.target.checked) ids.forEach(id => trackerSelectedIds.add(id));
    else ids.forEach(id => trackerSelectedIds.delete(id));
    renderTrackerRows();
  });
  $("#trackerBody").addEventListener("change", event => {
    const checkbox = event.target.closest(".tracker-row-check");
    if (!checkbox) return;
    if (checkbox.checked) trackerSelectedIds.add(checkbox.dataset.id);
    else trackerSelectedIds.delete(checkbox.dataset.id);
    updateTrackerSelectionUi();
  });
  $("#trackerBody").addEventListener("click", event => {
    const expandBtn = event.target.closest("[data-expand]");
    if (expandBtn) {
      const id = expandBtn.dataset.expand;
      if (trackerExpandedIds.has(id)) trackerExpandedIds.delete(id); else trackerExpandedIds.add(id);
      renderTrackerRows();
      return;
    }
    const deleteBtn = event.target.closest("[data-delete-row]");
    if (deleteBtn) deleteTrackerRow(deleteBtn.dataset.deleteRow);
  });
  $("#deleteSelectedRows").addEventListener("click", deleteSelectedTrackerRows);
  $("#resetTracker").addEventListener("click", resetTrackerLedger);
  $("#downloadLedgerCsv").addEventListener("click", downloadLedgerCsv);
  $("#closeConfirm").addEventListener("click", closeConfirmModal);
  $("#cancelConfirm").addEventListener("click", closeConfirmModal);
  $("#confirmModal").addEventListener("click", event => { if (event.target === $("#confirmModal")) closeConfirmModal(); });
  $("#proceedConfirm").addEventListener("click", async () => {
    const action = pendingConfirmAction;
    closeConfirmModal();
    if (action) await action();
  });
  $("#passphraseForm").addEventListener("submit", event => { event.preventDefault(); submitPassphrase(); });
  $("#cancelPassphrase").addEventListener("click", closePassphraseModal);
  $("#closePassphrase").addEventListener("click", closePassphraseModal);
  $("#passphraseModal").addEventListener("click", event => { if (event.target === $("#passphraseModal")) closePassphraseModal(); });
  $("#passphraseInput").addEventListener("input", () => {
    $("#passphraseInput").classList.remove("input-invalid");
    $("#passphraseError").hidden = true;
  });
  $("#mobileMenu").addEventListener("click", () => $(".sidebar").classList.toggle("open"));
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      closeComparison();
      closeSignalTracker();
      closePassphraseModal();
      closeConfirmModal();
      $(".sidebar").classList.remove("open");
      const chart = $("#chartWrap");
      if (chart?.classList.contains("chart-expanded")) {
        chart.classList.remove("chart-expanded");
        document.body.classList.remove("chart-expanded-open");
        syncFullscreenButton();
      }
    }
  });
  document.addEventListener("fullscreenchange", syncFullscreenButton);
  document.addEventListener("fullscreenerror", () => showToast("Full screen is restricted by this browser"));

  restoreSetupCache();
  refresh();

  if (IS_STATIC_DEPLOYMENT) {
    // No live backend to call at all - a scheduled GitHub Actions workflow
    // is the only thing that ever talks to Bybit/Twelve Data/Alpha
    // Vantage/Finnhub. Polling the static file itself is essentially free
    // (no provider quota involved), so this can check fairly often even
    // though the underlying data only actually changes once per scheduled run.
    fetchStaticSnapshot();
    setInterval(fetchStaticSnapshot, 2 * 60 * 1000);
  } else {
    fetchSignals("/api/signals/crypto");
    markPolled("rst_last_crypto_fetch");
    setInterval(hydrateCryptoPoll, CRYPTO_POLL_MS);

    // Stagger the initial per-timeframe FX fetches (each already paces its own
    // instruments 3s apart server-side) so all 5 don't hit Twelve Data's
    // ~8 req/min/key cap at once on first load.
    (async () => {
      let first = true;
      for (const tf of FX_TIMEFRAMES) {
        if (!first) await new Promise(resolve => setTimeout(resolve, 5000));
        first = false;
        await fetchSignals(`/api/signals/fx?timeframe=${encodeURIComponent(tf)}`);
        markPolled(`rst_last_fx_fetch_${tf}`);
      }
    })();
    for (const tf of FX_TIMEFRAMES) setInterval(() => hydrateFxPoll(tf), FX_POLL_MS_BY_TIMEFRAME[tf]);
  }

  renderCompareTray();
  setInterval(() => {
    const selected = setups.find(setup => setup.id === state.selected) || setups[0];
    renderSessions(selected);
  }, 30000);
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent implements AfterViewInit {
  ngAfterViewInit(): void {
    bindAppInstall();
    bindAppNotifications(instruments.map(instrument => instrument.symbol));
    bindSignalNotificationDetails();
    initApp();
  }
}
