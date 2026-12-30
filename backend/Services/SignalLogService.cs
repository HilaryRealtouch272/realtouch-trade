using RealtouchSmartTrade.Api.Models;
using RealtouchSmartTrade.Api.Providers;
using RealtouchSmartTrade.Api.Strategy;

namespace RealtouchSmartTrade.Api.Services;

// Section 17's per-trade record. The original 19 fields stay first, in
// their original order, so every existing named-argument call site (and
// every persisted historical row) keeps working unchanged - all new fields
// are appended at the end with defaults, never inserted into the middle.
public record QualificationLogEntry(
    string Id, string Symbol, string Timeframe, string Direction, string SetupModel, string Grade, int Score,
    decimal Entry, decimal Stop, decimal Tp1, decimal Tp2, decimal Tp3, decimal RewardToRisk,
    // TrackingExpiryUtc is when THIS ledger entry auto-closes as "Expired"
    // if nothing else has resolved it first - QualifiedAtUtc + a holding
    // window scaled to the timeframe, computed once at creation and stored
    // so the displayed value is stable (not recomputed differently later).
    DateTime QualifiedAtUtc, DateTime TrackingExpiryUtc,
    // Open -> Tp1Hit -> Tp2Hit -> (Tp3Hit | StoppedOut | Expired). The last
    // three are terminal - RealizedR and ClosedAtUtc are only set then.
    string Status,
    DateTime? Tp1HitAtUtc, DateTime? Tp2HitAtUtc, DateTime? ClosedAtUtc, decimal? RealizedR,
    // --- Section 17 extension: everything below is set once at creation
    // (StrategyVersion..SlippageUnits), updated on every live price check
    // (MaxFavorableExcursionR/MaxAdverseExcursionR), or computed once at
    // closure (everything from Tp3HitAtUtc down) - never recomputed
    // differently later, same "computed once, stored stable" rule as
    // TrackingExpiryUtc above.
    string StrategyVersion = "v1-strategy-engine",
    string AssetClass = "",
    string MarketCondition = "",
    decimal FinalStop = 0m, // no breakeven-stop adjustment exists yet - always equals Stop for now, field kept for when it does
    decimal RiskPercent = 0m,
    decimal RiskAmount = 0m,
    decimal PositionSize = 0m,
    decimal EntrySpreadUnits = 0m,
    decimal SlippageUnits = 0m,
    DateTime? Tp3HitAtUtc = null,
    DateTime? StopHitAtUtc = null,
    // Running excursion in R-multiples, updated on every live price check
    // regardless of whether the trade closes this call - MFE/MAE capture
    // the BEST and WORST the trade ever did, which the final Status alone
    // cannot: a trade that ran to +3R before eventually stopping out at
    // -1R looks identical to one that never moved, if all you store is the
    // final R.
    decimal? MaxFavorableExcursionR = null,
    decimal? MaxAdverseExcursionR = null,
    decimal? GrossMovementUnits = null,
    decimal? CostMovementUnits = null,
    decimal? NetMovementUnits = null,
    string? MovementUnitLabel = null,
    decimal? MonetaryPnL = null,
    decimal? PercentageReturn = null,
    string? FinalOutcome = null,
    string? ClosureReason = null,
    double? HoldingDurationHours = null,
    // Non-null marks a trade that entered through the universal score floor
    // (unconfirmed gates and/or under its model's own threshold). Kept on
    // the row so those trades can be measured separately from fully
    // confirmed ones - mixing the two would blur what each is worth.
    string? ScoreFloorNote = null,
    // --- Fill integrity (sections 14 to 17). NetRealizedR is RealizedR minus the
    // round-trip costs expressed in R; monetary P&L and return use NET R.
    decimal? NetRealizedR = null,
    // Every executed slice of the position, with its simulated fill and costs.
    // Null only on rows persisted before exits were recorded.
    IReadOnlyList<ExitFill>? Exits = null,
    // True when a stop and a target both sat inside one candle and the order
    // could not be resolved from finer candles: the conservative (stop-first)
    // outcome stands and is labelled uncertain, never favourable.
    bool IntrabarSequenceUncertain = false,
    decimal CommissionUnits = 0m,
    decimal? EntryFillPrice = null,
    string? EntryType = null,
    DateTime? EntryTimeUtc = null,
    // Which scoring profile produced this signal's score (section 10).
    string? ScoringProfileId = null,
    // The close time of the last market candle already applied to this trade.
    // Outcome processing resumes from here after a restart or a missed scan, so
    // no interval is skipped and none is applied twice.
    DateTime? LastProcessedUtc = null,
    // Context at the moment the trade qualified (report: persist session, news risk
    // and calendar state on every candidate and resolved trade).
    string? Session = null,
    string? CalendarState = null,
    string? NewsState = null,
    // How many of TP1-TP3 price has actually TOUCHED (0-3). In this simulation every touched
    // target is a limit fill, so touched equals executed; the field keeps the two distinct in
    // the record so a future partial-fill rule cannot silently merge them.
    int? TargetsTouched = null,
    // The news evidence (times, relevance, sentiment, headlines) at the moment of entry.
    NewsEvidence? News = null,
    string? SourceSetupId = null,
    string? EntryTimeframe = null,
    DateTime? ConfirmationCandleUtc = null,
    string? EntryNotificationId = null,
    bool EntryAlertDelivered = false,
    DateTime? EntryAlertValidUntilUtc = null,
    DateTime? BrokerClosedAtUtc = null,
    string? DataProvider = null,
    IReadOnlyList<string>? FallbackExecutionVenues = null
);

// A permanent ledger of every real qualification (grade B or better) the
// engine has found, with honest outcome tracking against later live prices -
// separate from SignalAlertService's Telegram-dedup state, which only cares
// about not re-notifying, not about keeping history. One open entry per
// (symbol, timeframe) at a time: a setup that stays qualified scan-to-scan is
// the SAME tracked trade, not a new row each time.
//
// Honest limitation: performance can only update on a scan where that
// (symbol, timeframe) still returns a successful result with a live price -
// if it later fails to evaluate (stale data, no candidate at all), that
// entry simply doesn't move until a future successful scan resumes it.
public class SignalLogService(TelegramNotifier telegram, IHostEnvironment env, ILogger<SignalLogService> logger,
    IFineCandleSource? fineSource = null, Func<DateTime>? clock = null, TelegramDeliveryOutbox? delivery = null)
{
    private const int MaxEntries = 1000;

    private readonly string _path = Path.Combine(env.ContentRootPath, ".cache", "signal-log.json");
    private readonly List<QualificationLogEntry> _entries = LoadAndMigrate(Path.Combine(env.ContentRootPath, ".cache", "signal-log.json"));
    private readonly Dictionary<string, string> _openKeyToEntryId = InitOpenKeys(
        LoadAndMigrate(Path.Combine(env.ContentRootPath, ".cache", "signal-log.json")));
    private readonly object _lock = new();
    private DateTime UtcNow => clock?.Invoke() ?? DateTime.UtcNow;

    public record EntryAlertLink(string NotificationId, bool Delivered, DateTime DetectedAtUtc, DateTime? ValidUntilUtc = null,
        string? SetupModel = null);
    private readonly string _entryAlertPath = Path.Combine(env.ContentRootPath, ".cache", "pending-entry-alerts.json");
    private readonly Dictionary<string, EntryAlertLink> _pendingEntryAlerts =
        DiskCache.Load<Dictionary<string, EntryAlertLink>>(Path.Combine(env.ContentRootPath, ".cache", "pending-entry-alerts.json")) ?? new();

    // The entry send precedes ledger creation in a scan. Retain its exact setup
    // identity until that row exists; never infer announcement from a later TP.
    private static string EntryAlertKey(OrchestratorResult result) =>
        $"{result.InstrumentSymbol}|{result.Timeframe}|{SignalIdentity.For(result.Signal!)}";

    public void RegisterEntryAlert(OrchestratorResult result, string notificationId, bool delivered)
    {
        lock (_lock)
        {
            var key = Key(result.InstrumentSymbol, result.Timeframe);
            var index = _openKeyToEntryId.TryGetValue(key, out var id) ? _entries.FindIndex(e => e.Id == id) : -1;
            if (index >= 0)
            {
                var entry = _entries[index];
                var signal = result.Signal!;
                if (entry.Entry != signal.PreferredEntry || entry.Stop != signal.Stop ||
                    entry.Tp1 != signal.Tp1 || entry.Tp2 != signal.Tp2 || entry.Tp3 != signal.Tp3 ||
                    entry.Direction != signal.Direction.ToString()) return;
                _entries[index] = _entries[index] with { EntryNotificationId = notificationId, EntryAlertDelivered = delivered,
                    EntryAlertValidUntilUtc = EntryAlertValidUntil(result.Signal!) };
            }
            else
                _pendingEntryAlerts[EntryAlertKey(result)] = new(notificationId, delivered, result.Signal!.DetectedAtUtc,
                    EntryAlertValidUntil(result.Signal!), result.Signal!.SetupModel.ToString());
            DiskCache.Save(_entryAlertPath, _pendingEntryAlerts);
            Persist();
        }
    }

    private bool EntryWasDelivered(QualificationLogEntry entry) => entry.EntryAlertDelivered ||
        (entry.EntryNotificationId is not null && delivery?.Get(entry.EntryNotificationId)?.Status == "Delivered");

    // A triggered signal gets its delivery window from detection. The entry plan's
    // zone expiry is based on when the zone formed, which can precede the trigger.
    public static DateTime EntryAlertValidUntil(SignalResult signal) =>
        signal.DetectedAtUtc.AddMinutes(15);

    public bool EntryAllowedForDelivery(string notificationId, DateTime now)
    {
        lock (_lock)
        {
            var entry = _entries.FirstOrDefault(e => e.EntryNotificationId == notificationId);
            if (entry is not null)
                return entry.Status == "Open" && entry.BrokerClosedAtUtc is null && entry.QualifiedAtUtc <= now && entry.EntryAlertValidUntilUtc > now
                    && MarketHours.NewEntryBlockReason(entry.Symbol, entry.Timeframe, entry.Grade, now, entry.SetupModel) is null;
            var pending = _pendingEntryAlerts.FirstOrDefault(e => e.Value.NotificationId == notificationId);
            if (pending.Value is null || pending.Value.DetectedAtUtc > now || pending.Value.ValidUntilUtc <= now) return false;
            var keyParts = pending.Key.Split('|');
            var symbol = keyParts[0];
            if (MarketHours.IntradayBreakoutRetestLedgerOnly(keyParts[1], pending.Value.SetupModel)) return false;
            if (MarketHours.LiquiditySweep15mLedgerOnly(keyParts[1], pending.Value.SetupModel)) return false;
            if (MarketHours.GoldSetupLedgerOnly(symbol, keyParts[1],
                pending.Value.SetupModel ?? nameof(SetupModelType.BreakoutAndRetest))) return false;
            return (!MarketHours.IsGateCfdMarket(symbol) || MarketHours.IsDailyOrWeekly(keyParts[1])) &&
                MarketHours.NewEntriesAllowed(symbol, now);
        }
    }

    public bool EntryDeliveredForOutcome(string notificationId)
    {
        var parts = notificationId.Split(':');
        if (parts.Length != 3 || parts[0] != "outcome") return false;
        QualificationLogEntry? entry;
        lock (_lock) entry = _entries.FirstOrDefault(e => e.Id == parts[1]);
        return entry is not null && !MarketHours.GoldSetupLedgerOnly(entry.Symbol, entry.Timeframe, entry.SetupModel) && EntryWasDelivered(entry);
    }

    // Which outcome event (see OutcomeSignature) was last actually sent to Telegram for each entry
    // ID, so a restart or a later scan that recomputes the same already-reported event never resends it.
    private readonly string _outcomeAlertStatePath = Path.Combine(env.ContentRootPath, ".cache", "outcome-alert-state.json");
    private readonly Dictionary<string, string> _lastOutcomeSent =
        DiskCache.Load<Dictionary<string, string>>(Path.Combine(env.ContentRootPath, ".cache", "outcome-alert-state.json")) ?? new();

    // Ledger entries persisted before TrackingExpiryUtc existed deserialize
    // it as default(DateTime) (0001-01-01) - which is always in the past, so
    // IsOpenStatus + now > TrackingExpiryUtc fired instantly and mass-expired
    // every pre-existing open entry the moment this shipped. Backfill it the
    // same way it's computed on creation so old rows get a real expiry
    // instead of silently detonating on the next scan.
    private static List<QualificationLogEntry> LoadAndMigrate(string path)
    {
        var entries = DiskCache.Load<List<QualificationLogEntry>>(path) ?? new();
        for (var i = 0; i < entries.Count; i++)
        {
            var e = entries[i];
            if (e.TrackingExpiryUtc == default)
                entries[i] = e with { TrackingExpiryUtc = e.QualifiedAtUtc + HoldingWindow(e.Timeframe) };
        }
        return entries;
    }

    private static Dictionary<string, string> InitOpenKeys(List<QualificationLogEntry> entries)
    {
        var map = new Dictionary<string, string>();
        foreach (var e in entries.Where(e => IsOpenStatus(e.Status) && e.BrokerClosedAtUtc is null))
            map[Key(e.Symbol, e.Timeframe)] = e.Id;
        return map;
    }

    private static string Key(string symbol, string timeframe) => $"{symbol}|{timeframe}";
    private static bool IsOpenStatus(string status) => status is "Open" or "Tp1Hit" or "Tp2Hit";

    // Fire-and-forget from the caller's point of view (same reasoning as
    // SignalAlertService): a Telegram outage must never slow down or fail
    // the scan itself, so outcome notifications happen after the ledger is
    // already updated and persisted, and any send failure is only logged.
    public async Task RecordAndTrackAsync(IEnumerable<OrchestratorResult> results)
    {
        var resultList = results.ToList();
        // The 15m candles fetched this scan are the finest available: they let a
        // coarser trade settle which of a stop and a target came first inside
        // one candle, instead of falling back to the conservative guess.
        var fineByEntry = await FetchFineCandlesForOpenTradesAsync();
        var fineBySymbol = resultList
            .Where(r => r.Timeframe == "15m" && r.Candles is { Count: > 0 })
            .GroupBy(r => r.InstrumentSymbol)
            .ToDictionary(g => g.Key, g => g.First().Candles!);
        lock (_lock)
        {
            foreach (var result in resultList)
            {
                UpdatePerformanceLocked(result, fineBySymbol.GetValueOrDefault(result.InstrumentSymbol), fineByEntry);
            }

            // A 15m result is fresh for EVERY open trade on that symbol, not
            // just ones qualified on 15m itself - the M15 cadence (checked
            // every ~10min, effectively every scan run) is far faster than
            // 1H/4H/Daily/Weekly's own (20min/45min/2h/6h), so a Weekly-
            // logged trade's stop/TP would otherwise only get re-checked
            // once every 6 hours. Entry/stop/targets are fixed at
            // qualification time; only the live price needs to be current,
            // and market price doesn't care which timeframe's chart you're
            // looking at it on. Deliberately one-directional: this never
            // runs the other way (a stale Daily/Weekly close checking a
            // fast trade), since that price could be hours to days old.
            foreach (var result in resultList.Where(r => r.Timeframe == "15m" && (r.Candles is { Count: > 0 } || r.LivePrice.HasValue)))
                PropagateFastPriceToOtherTimeframesLocked(result.InstrumentSymbol, result.Candles, result.LivePrice, result.Timeframe, fineByEntry);

            foreach (var result in resultList) RecordIfNewLocked(result);
            if (_entries.Count > MaxEntries) _entries.RemoveRange(0, _entries.Count - MaxEntries);
        }
        Persist();

        // Revisit unreported outcomes after entry delivery catches up, even when
        // price did not produce another status change on this scan.
        foreach (var entry in GetAll().Where(e => e.Status != "Open"))
        {
            if (!EntryWasDelivered(entry))
            {
                if (!IsOpenStatus(entry.Status) && entry.EntryNotificationId is not null)
                    delivery?.CancelPending(entry.EntryNotificationId);
                continue;
            }
            if (!ShouldSendOutcome(entry, UtcNow)) continue;

            // Idempotent delivery: the exact same lifecycle event for this entry is never sent twice,
            // even if a later scan (or a restart replaying candles it already applied) reports the
            // same status again. A genuinely NEW event - say TP1 then later TP2 - still sends, because
            // its signature differs.
            var signature = OutcomeSignature(entry);
            bool alreadySent;
            lock (_lock) { alreadySent = _lastOutcomeSent.TryGetValue(entry.Id, out var prev) && prev == signature; }
            if (alreadySent) continue;

            var (success, error) = await telegram.SendAsync(FormatOutcomeMessage(entry),
                notificationId: $"outcome:{entry.Id}:{Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(signature)))}");
            if (success)
            {
                lock (_lock)
                {
                    _lastOutcomeSent[entry.Id] = signature;
                    DiskCache.Save(_outcomeAlertStatePath, _lastOutcomeSent);
                }
            }
            else logger.LogWarning("Outcome Telegram alert failed for {Symbol} {Timeframe} ({Status}): {Error}", entry.Symbol, entry.Timeframe, entry.Status, error);
        }
    }

    // Identifies exactly what the outcome alert would say - every field that actually appears in
    // FormatOutcomeMessage. Two different real events (e.g. TP1 then TP2) always produce different
    // signatures; the same event recomputed later always produces the same one.
    private static string OutcomeSignature(QualificationLogEntry entry) => string.Join("|",
        entry.Status, entry.Tp1HitAtUtc?.Ticks, entry.Tp2HitAtUtc?.Ticks, entry.ClosedAtUtc?.Ticks,
        entry.RealizedR, entry.NetRealizedR, entry.FinalOutcome);

    // One-minute candles for every open trade whose market has a fine feed,
    // fetched from each trade's watermark. A failed fetch just leaves that trade
    // on the coarser candle path this scan - it is never fatal.
    private async Task<IReadOnlyDictionary<string, IReadOnlyList<Models.NormalizedCandle>>> FetchFineCandlesForOpenTradesAsync()
    {
        var map = new Dictionary<string, IReadOnlyList<Models.NormalizedCandle>>();
        if (fineSource is null) return map;

        List<QualificationLogEntry> open;
        lock (_lock) open = _entries.Where(e => IsOpenStatus(e.Status)).ToList();

        foreach (var e in open)
        {
            try
            {
                var candles = await fineSource.GetOneMinuteAsync(e.Symbol, e.LastProcessedUtc ?? e.QualifiedAtUtc);
                if (candles.Count > 0) map[e.Id] = candles;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "One-minute candles unavailable for {Symbol}; falling back to coarser candles this scan", e.Symbol);
            }
        }
        return map;
    }

    // The one place a tracked trade is created from a qualified signal: the live
    // ledger and the backtester both call it, so they cannot drift apart.
    internal static QualificationLogEntry CreateEntry(OrchestratorResult result, DateTime qualifiedAt)
    {
        var signal = result.Signal!;
        // Real per-instrument metadata when configured; an unconfigured
        // symbol still gets tracked (never silently drop a real qualifying
        // trade over missing pip-display config) but with empty asset
        // class/zeroed cost fields rather than a guessed unit size.
        InstrumentMetadataCatalog.TryGet(result.InstrumentSymbol, out var meta);
        var entry = new QualificationLogEntry(
            Id: Guid.NewGuid().ToString("N"),
            Symbol: result.InstrumentSymbol, Timeframe: result.Timeframe,
            Direction: signal.Direction.ToString(), SetupModel: signal.SetupModel.ToString(),
            Grade: signal.Grade, Score: signal.SetupQualityScore,
            Entry: signal.PreferredEntry, Stop: signal.Stop, Tp1: signal.Tp1, Tp2: signal.Tp2, Tp3: signal.Tp3,
            RewardToRisk: signal.RewardToRisk,
            QualifiedAtUtc: qualifiedAt, TrackingExpiryUtc: qualifiedAt + HoldingWindow(result.Timeframe),
            Status: "Open", Tp1HitAtUtc: null, Tp2HitAtUtc: null, ClosedAtUtc: null, RealizedR: null,
            StrategyVersion: signal.StrategyVersion, AssetClass: meta?.AssetClass ?? "", MarketCondition: signal.Condition.ToString(),
            FinalStop: signal.Stop, RiskPercent: signal.RiskPercent, RiskAmount: signal.RiskAmount, PositionSize: signal.PositionSize,
            EntrySpreadUnits: meta?.DefaultSpreadUnits ?? 0m, SlippageUnits: meta?.DefaultSlippageUnits ?? 0m,
            ScoreFloorNote: signal.ScoreFloorNote,
            Exits: Array.Empty<ExitFill>(), CommissionUnits: meta?.CommissionUnits ?? 0m,
            EntryFillPrice: signal.PreferredEntry, EntryType: TradeSimulator.EntryTypeDescription, EntryTimeUtc: qualifiedAt,
            ScoringProfileId: signal.ScoringProfileId,
            Session: TradingSessions.Describe(qualifiedAt),
            CalendarState: FirstWord(signal.EconomicCalendarState), NewsState: FirstWord(signal.NewsState),
            News: signal.NewsEvidence,
            SourceSetupId: SignalIdentity.For(signal),
            EntryTimeframe: signal.EntryTimeframe,
            ConfirmationCandleUtc: signal.ConfirmationCandleUtc,
            DataProvider: signal.DataProvider);

        return entry;
    }

    private static string? FirstWord(string? state) => string.IsNullOrWhiteSpace(state) ? null : state.Split(new[] { ':', ' ' }, 2)[0];

    private void RecordIfNewLocked(OrchestratorResult result)
    {
        if (!MarketHours.NewEntriesAllowed(UtcNow)) return;
        if (!result.Success || result.Signal is null) return;
        var signal = result.Signal;
        if (signal.Grade is not ("A+" or "A" or "B")) return;
        // A real, meeting-the-bar setup that price hasn't actually traded
        // into yet is a genuine setup - just not a filled position. Logging
        // it as "Open" immediately meant the very first price check could
        // find current price already past TP1/TP2 (since those targets sit
        // below - or above, for a Long - the entry zone, and price never
        // needed to enter that zone to already be past them), reporting a
        // "TP2 hit" trade that was never actually entered. Wait for
        // EntryPlan.Triggered (price genuinely in the zone + a real
        // matching-direction structure event) before this becomes a tracked,
        // P&L-bearing position.
        if (!signal.Triggered) return;
        if (IsBrokerClosedSetupLocked(result)) return;

        var key = Key(result.InstrumentSymbol, result.Timeframe);
        if (_openKeyToEntryId.ContainsKey(key)) return; // already tracking an open trade here
        if (IsInCooldownLocked(result.InstrumentSymbol, result.Timeframe, signal.Direction.ToString())) return;

        var entry = CreateEntry(result, UtcNow);
        if (_pendingEntryAlerts.Remove(EntryAlertKey(result), out var announcement))
        {
            if (announcement.DetectedAtUtc == result.Signal!.DetectedAtUtc)
                entry = entry with { EntryNotificationId = announcement.NotificationId, EntryAlertDelivered = announcement.Delivered,
                    EntryAlertValidUntilUtc = announcement.ValidUntilUtc };
            DiskCache.Save(_entryAlertPath, _pendingEntryAlerts);
        }

        _entries.Add(entry);
        _openKeyToEntryId[key] = entry.Id;
    }

    private void UpdatePerformanceLocked(OrchestratorResult result, IReadOnlyList<Models.NormalizedCandle>? fineCandles = null,
        IReadOnlyDictionary<string, IReadOnlyList<Models.NormalizedCandle>>? fineByEntry = null)
    {
        var key = Key(result.InstrumentSymbol, result.Timeframe);
        var now = UtcNow;
        // The real candle history for this scan, regardless of whether a NEW
        // candidate qualified - an open trade's stop/targets must be
        // checked on every scan it's still tracked, not only on scans where
        // a fresh setup happens to qualify (see OrchestratorResult.LivePrice
        // and .Candles). Prefer the full candle sequence (catches a stop hit
        // and later reversal within the same scan gap); fall back to the
        // single scalar price when no candle list was supplied.
        for (var index = 0; index < _entries.Count; index++)
        {
            var entry = _entries[index];
            if (entry.Symbol != result.InstrumentSymbol || entry.Timeframe != result.Timeframe || !IsOpenStatus(entry.Status)) continue;
            entry = fineByEntry is not null && fineByEntry.TryGetValue(entry.Id, out var oneMinute)
                ? TradeSimulator.ApplyFineSequence(entry, oneMinute, now)
                : result.Candles is { Count: > 0 }
                    ? ApplyCandleSequence(entry, result.Candles, now, result.Timeframe == "15m" ? null : fineCandles)
                    : ApplyPriceAndExpiry(entry, result.LivePrice, now);
            SaveTrackedUpdateLocked(index, key, entry);
        }
    }

    // Checks a fresh price against every OTHER open entry for the same
    // symbol (any timeframe but the one this price already came from -
    // that one was just handled by UpdatePerformanceLocked above).
    private void PropagateFastPriceToOtherTimeframesLocked(string symbol, IReadOnlyList<Models.NormalizedCandle>? candles, decimal? livePrice, string sourceTimeframe,
        IReadOnlyDictionary<string, IReadOnlyList<Models.NormalizedCandle>>? fineByEntry = null)
    {
        var now = UtcNow;
        for (var index = 0; index < _entries.Count; index++)
        {
            var entry = _entries[index];
            if (entry.Symbol != symbol || entry.Timeframe == sourceTimeframe || !IsOpenStatus(entry.Status)) continue;
            entry = fineByEntry is not null && fineByEntry.TryGetValue(entry.Id, out var oneMinute)
                ? TradeSimulator.ApplyFineSequence(entry, oneMinute, now)
                : candles is { Count: > 0 } ? ApplyCandleSequence(entry, candles, now) : ApplyPriceAndExpiry(entry, livePrice, now);

            SaveTrackedUpdateLocked(index, Key(symbol, entry.Timeframe), entry);
        }
    }

    private void SaveTrackedUpdateLocked(int index, string key, QualificationLogEntry entry)
    {
        _entries[index] = entry;
        if (!IsOpenStatus(entry.Status) && _openKeyToEntryId.TryGetValue(key, out var id) && id == entry.Id)
            _openKeyToEntryId.Remove(key);
    }

    // The simulation itself (fills, costs, partial exits, gaps, same-candle
    // sequencing) lives in TradeSimulator so the backtester runs the SAME
    // logic as the live ledger. These forwarders keep existing callers stable.
    internal static QualificationLogEntry ApplyPriceAndExpiry(QualificationLogEntry entry, decimal? livePrice, DateTime now) =>
        TradeSimulator.ApplyPriceAndExpiry(entry, livePrice, now);

    internal static QualificationLogEntry ApplyCandleSequence(QualificationLogEntry entry, IReadOnlyList<Models.NormalizedCandle> candles, DateTime now,
        IReadOnlyList<Models.NormalizedCandle>? fineCandles = null) =>
        TradeSimulator.ApplyCandleSequence(entry, candles, now, fineCandles);

    internal static bool ShouldSendOutcome(QualificationLogEntry entry, DateTime utc) => MarketHours.TelegramAllowed(entry.Symbol, entry.Timeframe, entry.Grade, utc, entry.SetupModel);

    // Stop-triggered and economically profitable are different concepts (a position can bank
    // TP1/TP2 before the remainder stops out and still finish net positive): the label always
    // follows the net result, never just which event closed the trade. Below this threshold a
    // net result reads as breakeven rather than a win or loss.
    private const decimal OutcomeEpsilonR = 0.005m;

    internal static (string Icon, string Label) OutcomeLabel(QualificationLogEntry entry, decimal? realizedR)
    {
        var partial = entry.Tp2HitAtUtc is not null ? " after TP1+TP2 banked" : entry.Tp1HitAtUtc is not null ? " after TP1 banked" : "";
        string Verdict(string netWord, string lossWord) =>
            realizedR is null ? "" : realizedR > OutcomeEpsilonR ? netWord : realizedR < -OutcomeEpsilonR ? lossWord : " — breakeven";

        return entry.Status switch
        {
            "Tp1Hit" => ("🎯", "TP1 hit"),
            "Tp2Hit" => ("🎯", "TP2 hit"),
            "Tp3Hit" => (realizedR is < 0 ? "🛑" : "🏆", $"TP3 hit{Verdict(" — WIN", " — net loss after costs")}"),
            "StoppedOut" => (realizedR > OutcomeEpsilonR ? "🟢" : "🛑", $"Stopped{(realizedR > OutcomeEpsilonR ? "" : " out")}{partial}{Verdict(" — net profit", " — LOSS")}"),
            "Expired" => ("⌛", $"Expired{partial}{Verdict(" — net profit", " — net loss")}"),
            _ => ("ℹ️", entry.Status)
        };
    }

    private static string FormatOutcomeMessage(QualificationLogEntry entry)
    {
        var realizedR = entry.NetRealizedR ?? entry.RealizedR;
        var (icon, label) = OutcomeLabel(entry, realizedR);
        var directionIcon = entry.Direction == "Long" ? "🟢" : "🔴";
        var realized = realizedR.HasValue
            ? $"\n⚖️ Realized: {realizedR.Value:0.00}R" + (entry.NetRealizedR.HasValue ? " net of costs" : "") + (entry.IntrabarSequenceUncertain ? " (intrabar sequence uncertain)" : "")
            : "";

        // Show whichever level actually drove this outcome - the stop only
        // for a real stop-out, the specific TP that was hit for a TP event.
        // Expired never actually reached either one (it just ran out of
        // tracking time), so its stop is shown too but explicitly labeled
        // "not reached" rather than looking like a real stop-out.
        var levelLine = entry.Status switch
        {
            "Tp1Hit" => $"TP1 {TelegramSignalFormatter.FormatPrice(entry.Tp1)} · ",
            "Tp2Hit" => $"TP2 {TelegramSignalFormatter.FormatPrice(entry.Tp2)} · ",
            "Tp3Hit" => $"TP3 {TelegramSignalFormatter.FormatPrice(entry.Tp3)} · ",
            "StoppedOut" => $"Stop {TelegramSignalFormatter.FormatPrice(entry.Stop)} · ",
            "Expired" => $"Stop {TelegramSignalFormatter.FormatPrice(entry.Stop)} (not reached) · ",
            _ => ""
        };

        return
            $"{icon} *{entry.Symbol}* · {entry.Timeframe} · {directionIcon} {entry.Direction.ToUpperInvariant()} — *{label}*\n" +
            $"Original setup: Entry {TelegramSignalFormatter.FormatPrice(entry.Entry)} · {levelLine}Grade {entry.Grade} ({entry.Score}/100){realized}";
    }

    // A real, generous holding window scaled to the timeframe's own candle
    // duration, measured from when THIS ledger entry started tracking - NOT
    // the underlying signal's ExpiryUtc (a zone-planning concept from
    // EntryStopTargetCalculator: how long to wait for a zone to trigger,
    // measured from when the ZONE formed). That field can already be in the
    // past the moment a still-valid, still-qualifying setup is first logged
    // here (e.g. an old but unmitigated order block) - using it for the
    // ledger's own lifecycle was a real bug: a genuinely still-qualifying
    // setup was marked "Expired" within minutes, then immediately re-logged
    // as brand new on the very next scan, over and over.
    private static TimeSpan HoldingWindow(string timeframeLabel) =>
        TimeframeConfig.Duration(TimeframeIntervals.ParseLabel(timeframeLabel) ?? Timeframe.H1) * 30;

    // A copy of the ledger for read-only analysis (reconciliation).
    public IReadOnlyList<QualificationLogEntry> GetAll()
    {
        lock (_lock) return _entries.OrderByDescending(e => e.QualifiedAtUtc).ToList();
    }

    // Used by SignalAlertService to keep alerts consistent with what the
    // ledger actually tracks: one open trade per (symbol, timeframe)
    // regardless of direction (see RecordIfNewLocked) - an opposite-
    // direction reversal while the original is still open never gets a
    // ledger row, so it shouldn't get a fresh Telegram alert either. Returns
    // the currently open entry's direction, or null if nothing is open.
    // After a trade closes, the same idea in the same direction may not be
    // re-entered for a few candles: a setup that just failed is still "there" on
    // the very next scan, and re-firing it immediately is re-buying the loss.
    internal const int CooldownCandles = 4;

    private bool IsInCooldownLocked(string symbol, string timeframe, string direction)
    {
        var window = TimeframeConfig.Duration(TimeframeIntervals.ParseLabel(timeframe) ?? Timeframe.H1) * CooldownCandles;
        var now = UtcNow;
        return _entries.Any(e => e.Symbol == symbol && e.Timeframe == timeframe && e.Direction == direction && e.BrokerClosedAtUtc is null
            && e.ClosedAtUtc is { } closed && now - closed < window);
    }

    // True when a signal would be blocked by the post-close cooldown; used by the
    // alert service so Telegram never announces something the ledger refuses.
    public bool IsInCooldown(string symbol, string timeframe, string direction)
    {
        lock (_lock) return IsInCooldownLocked(symbol, timeframe, direction);
    }

    private bool IsBrokerClosedSetupLocked(OrchestratorResult result)
    {
        if (result.Signal is not { } signal) return false;
        var identity = SignalIdentity.For(signal);
        return _entries.Any(e => e.Symbol == result.InstrumentSymbol && e.Timeframe == result.Timeframe &&
            e.BrokerClosedAtUtc is not null && (e.SourceSetupId is { } existingId ? existingId == identity :
                e.Direction == signal.Direction.ToString() && e.SetupModel == signal.SetupModel.ToString() &&
                e.Entry == signal.PreferredEntry && e.Stop == signal.Stop && e.Tp1 == signal.Tp1 &&
                e.Tp2 == signal.Tp2 && e.Tp3 == signal.Tp3));
    }

    public bool IsBrokerClosedSetup(OrchestratorResult result)
    {
        lock (_lock) return IsBrokerClosedSetupLocked(result);
    }

    public bool IsBrokerClosedNotification(string notificationId)
    {
        lock (_lock) return _entries.Any(e => e.EntryNotificationId == notificationId && e.BrokerClosedAtUtc is not null);
    }

    public string? GetSourceSetupIdForNotification(string notificationId)
    {
        lock (_lock) return _entries.FirstOrDefault(e => e.EntryNotificationId == notificationId)?.SourceSetupId;
    }

    public bool HasTrackedPositionOnAnotherFeed(string symbol, string provider)
    {
        lock (_lock)
            return _entries.Any(e => e.Symbol == symbol && e.BrokerClosedAtUtc is null &&
                IsOpenStatus(e.Status) && e.DataProvider != provider);
    }

    public string? GetOpenDirection(string symbol, string timeframe)
    {
        lock (_lock)
        {
            if (!_openKeyToEntryId.TryGetValue(Key(symbol, timeframe), out var entryId)) return null;
            return _entries.FirstOrDefault(e => e.Id == entryId)?.Direction;
        }
    }

    // Each timeframe qualifies completely independently right now - nothing links a 1H
    // signal to the same symbol/model/direction already running on 15m. This is purely a
    // cross-reference lookup for the Telegram message (see SignalAlertService), so the
    // owner can see whether an H1+ alert is really a fresh idea or the same setup that's
    // already open one timeframe down - never used for gating/qualification.
    public IReadOnlyList<QualificationLogEntry> GetOpenEntriesOnShorterTimeframes(string symbol, string setupModel, string direction, string timeframe)
    {
        var currentTf = TimeframeIntervals.ParseLabel(timeframe);
        if (currentTf is null) return Array.Empty<QualificationLogEntry>();
        lock (_lock)
        {
            return _entries.Where(e => e.Symbol == symbol && e.SetupModel == setupModel && e.Direction == direction
                && _openKeyToEntryId.TryGetValue(Key(e.Symbol, e.Timeframe), out var openId) && openId == e.Id
                && TimeframeIntervals.ParseLabel(e.Timeframe) is { } tf && tf > currentTf)
                .ToList();
        }
    }

    // Real, deliberate user actions on real money-relevant records - deletion
    // is permanent (no undo), which is exactly why the frontend gates both
    // behind an explicit confirmation dialog before ever calling these.
    public bool DeleteEntry(string id)
    {
        bool removed;
        lock (_lock)
        {
            var index = _entries.FindIndex(e => e.Id == id);
            if (index < 0) return false;
            var entry = _entries[index];
            _entries.RemoveAt(index);
            var key = Key(entry.Symbol, entry.Timeframe);
            if (_openKeyToEntryId.TryGetValue(key, out var openId) && openId == id)
                _openKeyToEntryId.Remove(key);
            removed = true;
        }
        if (removed) Persist();
        return removed;
    }

    public void Reset()
    {
        lock (_lock)
        {
            _entries.Clear();
            _openKeyToEntryId.Clear();
        }
        Persist();
    }

    private void Persist()
    {
        List<QualificationLogEntry> snapshot;
        lock (_lock) snapshot = new List<QualificationLogEntry>(_entries);
        DiskCache.Save(_path, snapshot);
    }
}
