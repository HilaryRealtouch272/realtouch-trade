using RealtouchSmartTrade.Api.Models;
using RealtouchSmartTrade.Api.Providers;

namespace RealtouchSmartTrade.Api.Services;

// `beta` is unused now that the beta flow has been removed, but kept on the constructor
// (always false) since SignalFlowStatus.From and TelegramDeliveryOutbox still take it, and
// tests construct this directly - not worth a wider signature churn for a default-false flag.
public class SignalAlertService(
    TelegramNotifier telegram, SignalLogService signalLog, IHostEnvironment env, ILogger<SignalAlertService> logger,
    TelegramDeliveryOutbox? delivery = null, bool beta = false, Func<DateTime>? clock = null,
    AutoTradingSignalSink? autoTrading = null)
{
    private record AlertedState(string Direction, string SetupModel, string Grade, string? NotificationId = null,
        bool Accepted = true, string? SourceSetupId = null);

    private readonly string _statePath = Path.Combine(env.ContentRootPath, ".cache", "alert-state.json");
    private readonly Dictionary<string, AlertedState> _lastAlerted =
        DiskCache.Load<Dictionary<string, AlertedState>>(Path.Combine(env.ContentRootPath, ".cache", "alert-state.json")) ?? new();
    private readonly string _statusPath = Path.Combine(env.ContentRootPath, ".cache", "signal-status.json");
    private readonly Dictionary<string, SignalFlowStatus> _statuses =
        DiskCache.Load<Dictionary<string, SignalFlowStatus>>(Path.Combine(env.ContentRootPath, ".cache", "signal-status.json")) ?? new();
    private readonly object _lock = new();
    private readonly SemaphoreSlim _gate = new(1, 1);
    private DateTime UtcNow => clock?.Invoke() ?? DateTime.UtcNow;

    private static string Key(string symbol, string timeframe) => $"{symbol}|{timeframe}";

    public IReadOnlyList<SignalFlowStatus> GetStatuses()
    {
        lock (_lock) return _statuses.Values.OrderBy(s => s.Symbol).ThenBy(s => s.Timeframe)
            .Select(s => s with { DeliveryState = delivery?.Get(s.NotificationId)?.Status ?? s.DeliveryState }).ToList();
    }

    private void Record(OrchestratorResult result, string state, string reason, string? notificationId = null)
    {
        lock (_lock) _statuses[Key(result.InstrumentSymbol, result.Timeframe)] =
            SignalFlowStatus.From(result, state, reason, beta, notificationId) with
            {
                DeliveryState = delivery?.Get(notificationId)?.Status ?? (state == "Delivered" ? "Delivered" : null)
            };
    }

    public async Task CheckAndNotifyAsync(IEnumerable<OrchestratorResult> results)
    {
        await _gate.WaitAsync();
        try
        {
            foreach (var result in results)
            {
                var blocked = MarketHours.NewEntryBlockReason(result.InstrumentSymbol, result.Timeframe, result.Signal?.Grade,
                    UtcNow, result.Signal?.SetupModel.ToString());
                if (blocked is not null)
                {
                    Record(result, "Blocked", blocked);
                    continue;
                }
                var key = Key(result.InstrumentSymbol, result.Timeframe);
                var qualifies = result.Success && result.Signal is { Grade: "A+" or "A" or "B", Triggered: true };
                if (!qualifies)
                {
                    bool removed;
                    lock (_lock) removed = _lastAlerted.Remove(key);
                    if (removed) Persist();
                    var reason = result.Success && result.Signal is not null
                        ? result.Signal.EntryConfirmationReason ?? $"Waiting for a completed {result.Signal.EntryTimeframe} candle in the entry zone and matching structure confirmation"
                        : result.Reason ?? "No setup met its qualification rules";
                    Record(result, result.Success ? "Waiting" : "Rejected", reason);
                    continue;
                }
                var signal = result.Signal!;
                if (signalLog.IsBrokerClosedSetup(result))
                {
                    Record(result, "Already announced", "This setup has already closed at the broker");
                    continue;
                }
                if (signal.DetectedAtUtc > UtcNow || SignalLogService.EntryAlertValidUntil(signal) <= UtcNow)
                {
                    Record(result, "Stale entry blocked", "Entry expired before Telegram delivery; no new announcement");
                    continue;
                }
                var openDirection = signalLog.GetOpenDirection(result.InstrumentSymbol, result.Timeframe);
                if (openDirection is not null && openDirection != signal.Direction.ToString())
                {
                    Record(result, "Open trade", "A trade in the opposite direction is already open in this flow");
                    continue;
                }
                // Owner decision: a same-direction re-alert is suppressed only once the open
                // position is open on BOTH the ledger AND Telegram - not the ledger alone. A grade
                // that's blocked on Telegram (e.g. 15m dashboard-only) still opens on the ledger as
                // normal, but was never actually announced; a later, unblocked grade for the same
                // still-open position must still get its first real Telegram announcement, not be
                // silently swallowed just because something already opened on the ledger.
                bool alreadyAnnounced;
                lock (_lock) alreadyAnnounced = openDirection is not null && _lastAlerted.ContainsKey(key);
                if (alreadyAnnounced)
                {
                    Record(result, "Open trade", "A trade is already open in this flow - no further alerts until it closes");
                    continue;
                }
                if (signalLog.IsInCooldown(result.InstrumentSymbol, result.Timeframe, signal.Direction.ToString()))
                {
                    Record(result, "Cooldown", "This flow recently closed a trade in the same direction");
                    continue;
                }

                AlertedState current;
                string? gradeChange = null;
                bool duplicate;
                var setupId = SignalIdentity.For(signal);
                lock (_lock)
                {
                    _lastAlerted.TryGetValue(key, out var previous);
                    if (previous?.NotificationId is { } priorId && signalLog.IsBrokerClosedNotification(priorId))
                        previous = null;
                    var previousSetupId = previous?.SourceSetupId;
                    if (previousSetupId is null && previous?.NotificationId is { } legacyId)
                        previousSetupId = signalLog.GetSourceSetupIdForNotification(legacyId);
                    var same = previous is not null && previous.Direction == signal.Direction.ToString() &&
                        previous.SetupModel == signal.SetupModel.ToString() && previous.Grade == signal.Grade &&
                        (previousSetupId is null || previousSetupId == setupId);
                    duplicate = same && previous!.Accepted;
                    if (previous is not null && previous.Direction == signal.Direction.ToString() &&
                        previous.SetupModel == signal.SetupModel.ToString() && previous.Grade != signal.Grade)
                        gradeChange = $"{previous.Grade} → {signal.Grade}";
                    current = duplicate ? previous! : new AlertedState(signal.Direction.ToString(), signal.SetupModel.ToString(),
                        signal.Grade, (same ? previous!.NotificationId : null) ?? Guid.NewGuid().ToString("N"), false, setupId);
                    if (!duplicate) _lastAlerted[key] = current;
                }
                if (duplicate)
                {
                    Record(result, "Already announced", "The same qualification has already been accepted for delivery", current.NotificationId);
                    continue;
                }

                Persist();
                // Each timeframe qualifies independently, so an H1+ alert can read as a fresh
                // idea when it's really the same setup already open on a shorter one - flag it.
                var relatedOpen = result.Timeframe != "15m"
                    ? signalLog.GetOpenEntriesOnShorterTimeframes(result.InstrumentSymbol, signal.SetupModel.ToString(), signal.Direction.ToString(), result.Timeframe)
                        .Select(e => e.Timeframe).Distinct().ToList()
                    : null;
                if (autoTrading?.CaptureMain(signal, UtcNow, current.NotificationId) == false)
                {
                    lock (_lock) _lastAlerted.Remove(key);
                    Persist();
                    Record(result, "Execution handoff unavailable", "Entry announcement withheld because its execution instruction could not be saved");
                    continue;
                }
                var (success, error) = await telegram.SendAsync(TelegramSignalFormatter.Format(signal, true, gradeChange, relatedOpen),
                    notificationId: current.NotificationId);
                if (success)
                {
                    signalLog.RegisterEntryAlert(result, current.NotificationId!, delivered: delivery is null);
                    lock (_lock) _lastAlerted[key] = current with { Accepted = true };
                    Persist();
                    Record(result, delivery is null ? "Delivered" : "Queued", "Entry alert accepted for delivery", current.NotificationId);
                }
                else
                {
                    Record(result, "Delivery failed", "Entry notification could not be accepted; it will retry", current.NotificationId);
                    logger.LogWarning("Qualified-signal alert failed for {Symbol} {Timeframe}: {Error}", result.InstrumentSymbol, result.Timeframe, error);
                }
            }
        }
        catch (Exception ex) { logger.LogError(ex, "Signal alert check failed unexpectedly"); }
        finally
        {
            lock (_lock) DiskCache.Save(_statusPath, _statuses);
            _gate.Release();
        }
    }

    private void Persist()
    {
        lock (_lock) DiskCache.Save(_statePath, _lastAlerted);
    }
}
