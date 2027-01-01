using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using RealtouchSmartTrade.Api.Models;
using RealtouchSmartTrade.Api.Providers;
using RealtouchSmartTrade.Api.Strategy;

namespace RealtouchSmartTrade.Api.Services;

// Publishes market-signal intents only. Broker credentials, positions and account
// state stay on the demo worker. Telegram delivery is verified before publication.
public sealed class AutoTradingSignalSink(IConfiguration config, ILogger<AutoTradingSignalSink> logger, IHostEnvironment env)
{
    public record Intent(string Id, string Flow, string Symbol, string Side,
        DateTime QualifiedAtUtc, DateTime EntryDeadlineUtc, DateTime CloseByUtc,
        decimal Entry, decimal ZoneMin, decimal ZoneMax, decimal Stop,
        decimal[] Targets, decimal RiskMultiplier, string? NotificationId = null,
        DateTime? TelegramDeliveredAtUtc = null, string[]? Replaces = null,
        string? EntryPolicy = null, int ContractVersion = 0, string? Timeframe = null,
        decimal? MinimumRewardRisk = null);
    public record Candidate(Intent Signal);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly object gate = new();
    private string CandidatesPath => Path.Combine(env.ContentRootPath, ".cache", "auto-trading-candidates.json");

    public void Main(SignalResult signal, DateTime now, string? notificationId = null) => CaptureMain(signal, now, notificationId);

    public bool CaptureMain(SignalResult signal, DateTime now, string? notificationId = null)
    {
        if (!signal.Triggered || signal.Grade is not ("A+" or "A" or "B")) return false;
        if (MarketHours.IsGateCfdMarket(signal.Symbol) ||
            MarketHours.IntradayBreakoutRetestLedgerOnly(signal.Symbol, signal.AnalysisTimeframe, signal.SetupModel.ToString()) ||
            MarketHours.LiquiditySweep15mLedgerOnly(signal.AnalysisTimeframe, signal.SetupModel.ToString()) ||
            MarketHours.GoldSetupLedgerOnly(signal.Symbol, signal.AnalysisTimeframe, signal.SetupModel.ToString())) return true;
        var timeframe = TimeframeIntervals.ParseLabel(signal.AnalysisTimeframe) ?? Timeframe.H1;
        var duration = TimeframeConfig.Duration(timeframe);
        return Write(new("main:" + (notificationId ?? SignalIdentity.For(signal)), "main", signal.Symbol, signal.Direction.ToString(),
            signal.DetectedAtUtc, signal.DetectedAtUtc.AddMinutes(5), now + duration * 30,
            signal.PreferredEntry, signal.EntryZoneMin, signal.EntryZoneMax, signal.Stop,
            [signal.Tp1, signal.Tp2, signal.Tp3], 1m, notificationId, ContractVersion: 2,
            Timeframe: signal.AnalysisTimeframe, MinimumRewardRisk: MinimumMainRewardRisk(signal.AnalysisTimeframe, signal.SetupModel.ToString())));
    }

    public void Vtb(VtbSignalService.VtbLogEntry entry, string? notificationId = null, string[]? replaces = null) => CaptureVtb(entry, notificationId, replaces);

    public bool CaptureVtb(VtbSignalService.VtbLogEntry entry, string? notificationId = null, string[]? replaces = null)
    {
        // SPX has no fixed target/expiry. The current broker worker cannot manage it.
        if (entry.Symbol == SpxTrendRules.Symbol || entry.ExitMode == SpxTrendRules.ExitMode ||
            entry.PriceSource == GateCfdMarketDataProvider.ProviderName) return true;
        // Daily EntryTimeUtc labels the bar OPEN; confirmation is its close.
        var confirmed = entry.ConfirmedAtUtc ?? entry.EntryTimeUtc.AddDays(1);
        return Write(new("vtb:" + entry.Id, "vtb", entry.Symbol, entry.Side, confirmed,
            confirmed.AddMinutes(15), confirmed.AddDays(VtbRules.TimeExitDays), entry.EntryRef,
            entry.EntryRef, entry.EntryRef, entry.Stop, [entry.Target], entry.RiskMultiplier, notificationId, Replaces: replaces, ContractVersion: 2));
    }

    private bool Write(Intent intent)
    {
        if (!config.GetValue<bool>("AutoTrading:Enabled")) return true;
        try
        {
            lock (gate)
            {
                var candidates = DiskCache.Load<Dictionary<string, Candidate>>(CandidatesPath) ?? new();
                candidates.TryAdd(intent.Id, new(intent)); // Never renew entry deadlines on retry.
                DiskCache.Save(CandidatesPath, candidates);
                if (DiskCache.Load<Dictionary<string, Candidate>>(CandidatesPath)?.ContainsKey(intent.Id) != true)
                    throw new IOException("Execution intent was not durably saved");
            }
            return true;
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Autotrading handoff failed for {Id}; no broker execution confirmed", intent.Id);
            return false;
        }
    }

    public bool Publish(IReadOnlyList<QualificationLogEntry> mainEntries,
        IReadOnlyList<VtbSignalService.VtbLogEntry> vtbEntries,
        Func<string?, TelegramDeliveryReceipt?> mainReceipt,
        Func<string?, TelegramDeliveryReceipt?> vtbReceipt, string outputPath, DateTime? atUtc = null)
    {
        if (!config.GetValue<bool>("AutoTrading:Enabled")) return false;
        try
        {
            var secret = config["AutoTrading:FeedSigningKey"];
            if (string.IsNullOrWhiteSpace(secret) || Encoding.UTF8.GetByteCount(secret) < 32)
                throw new InvalidOperationException("A private feed-signing key of at least 32 bytes is required");
            var now = atUtc ?? DateTime.UtcNow;
            List<Intent> approved = new();
            List<Intent> telegramApproved = new();
            lock (gate)
            {
                var candidates = DiskCache.Load<Dictionary<string, Candidate>>(CandidatesPath) ?? new();
                candidates = candidates.Where(p => p.Value.Signal.CloseByUtc > now || p.Value.Signal.QualifiedAtUtc >= now.AddDays(-2))
                    .OrderByDescending(p => p.Value.Signal.QualifiedAtUtc).Take(512).ToDictionary();
                DiskCache.Save(CandidatesPath, candidates);
                foreach (var candidate in candidates.Values)
                {
                    var s = candidate.Signal;
                    if (!MarketHours.NewEntriesAllowed(s.Symbol, now) || s.QualifiedAtUtc > now ||
                        s.NotificationId is null || s.CloseByUtc <= now) continue;
                    bool stillOpen;
                    TelegramDeliveryReceipt? receipt;
                    if (s.Flow == "main")
                    {
                        if (MarketHours.IsGateCfdMarket(s.Symbol)) continue;
                        var ledgerEntry = mainEntries.FirstOrDefault(e => e.Status == "Open" && e.BrokerClosedAtUtc is null && e.EntryNotificationId == s.NotificationId &&
                            !MarketHours.IntradayBreakoutRetestLedgerOnly(e.Symbol, e.Timeframe, e.SetupModel) &&
                            !MarketHours.LiquiditySweep15mLedgerOnly(e.Timeframe, e.SetupModel) &&
                            !MarketHours.GoldSetupLedgerOnly(e.Symbol, e.Timeframe, e.SetupModel) &&
                            e.Symbol == s.Symbol && e.Entry == s.Entry && e.Stop == s.Stop &&
                            e.Tp1 == s.Targets[0] && e.Tp2 == s.Targets[1] && e.Tp3 == s.Targets[2]);
                        stillOpen = ledgerEntry is not null;
                        if (ledgerEntry is not null)
                            s = s with { Timeframe = ledgerEntry.Timeframe, MinimumRewardRisk = MinimumMainRewardRisk(ledgerEntry.Timeframe, ledgerEntry.SetupModel) };
                        receipt = mainReceipt(s.NotificationId);
                    }
                    else
                    {
                        stillOpen = vtbEntries.Any(e => "vtb:" + e.Id == s.Id && e.Status == "Open" &&
                            e.PriceSource != GateCfdMarketDataProvider.ProviderName);
                        receipt = vtbReceipt(s.NotificationId);
                    }
                    if (!stillOpen || receipt is not { Status: "Delivered", DeliveredAtUtc: not null }) continue;
                    if (receipt.DeliveredAtUtc < s.QualifiedAtUtc || receipt.DeliveredAtUtc > now) continue;
                    var delivered = s with { TelegramDeliveredAtUtc = receipt.DeliveredAtUtc };
                    if (now <= s.EntryDeadlineUtc) approved.Add(delivered);
                    if (s.ContractVersion == 2)
                        telegramApproved.Add(delivered with { EntryPolicy = "telegram", EntryDeadlineUtc = s.CloseByUtc });
                }
            }
            var streams = new Dictionary<string, object>
            {
                ["version"] = 1, ["generatedAtUtc"] = now,
                ["signals"] = approved, ["telegramSignals"] = telegramApproved
            };
            if (config.GetValue<bool>("AutoTrading:GateEnabled"))
                streams["gateSignals"] = GateIntents(mainEntries, vtbEntries, mainReceipt, vtbReceipt, now);
            var payload = JsonSerializer.SerializeToUtf8Bytes(streams, Json);
            var signedBytes = Encoding.UTF8.GetBytes("realtouch-demo-feed-v1\n").Concat(payload).ToArray();
            var signature = Convert.ToHexString(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), signedBytes)).ToLowerInvariant();
            var envelope = JsonSerializer.Serialize(new { payload = Convert.ToBase64String(payload), signature }, Json);
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outputPath))!);
            File.WriteAllText(outputPath + ".tmp", envelope);
            File.Move(outputPath + ".tmp", outputPath, overwrite: true);
            logger.LogInformation("Demo execution feed published: {Count} fresh Telegram-delivered entries", approved.Count);
            return true;
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Demo execution feed unavailable; no new broker entry is authorized");
            return false;
        }
    }

    private static Intent[] GateIntents(IReadOnlyList<QualificationLogEntry> mainEntries,
        IReadOnlyList<VtbSignalService.VtbLogEntry> vtbEntries,
        Func<string?, TelegramDeliveryReceipt?> mainReceipt, Func<string?, TelegramDeliveryReceipt?> vtbReceipt,
        DateTime now)
    {
        var main = mainEntries.Where(e => e.Status == "Open" && e.BrokerClosedAtUtc is null
            && (e.DataProvider != GateCfdMarketDataProvider.ProviderName || MarketHours.IsGateCfdMarket(e.Symbol))
            && MarketHours.NewEntryBlockReason(e.Symbol, e.Timeframe, e.Grade, now, e.SetupModel) is null
            && e.QualifiedAtUtc <= now && e.QualifiedAtUtc.AddMinutes(5) > now
            && e.TrackingExpiryUtc > now)
            .Select(e => new Intent("main:" + e.Id, "main", e.Symbol, e.Direction, e.QualifiedAtUtc,
                e.QualifiedAtUtc.AddMinutes(5), e.TrackingExpiryUtc, e.Entry, e.Entry, e.Entry, e.Stop,
                [e.Tp1, e.Tp2, e.Tp3], 1m, e.EntryNotificationId, Timeframe: e.Timeframe,
                MinimumRewardRisk: MinimumMainRewardRisk(e.Timeframe, e.SetupModel)))
            .Select(intent => WithGateDelivery(intent, mainReceipt, now));
        var vtb = vtbEntries.Where(e => e.Status == "Open" && e.ExitMode != SpxTrendRules.ExitMode
            && !MarketHours.IsGateCfdMarket(e.Symbol) && e.PriceSource != GateCfdMarketDataProvider.ProviderName
            && !e.HiddenFromLedger && e.Target > 0 && MarketHours.NewEntriesAllowed(e.Symbol, now))
            .Select(e =>
            {
                var confirmed = e.ConfirmedAtUtc ?? e.EntryTimeUtc.AddDays(1);
                return new Intent("vtb:" + e.Id, "vtb", e.Symbol, e.Side, confirmed, confirmed.AddMinutes(15),
                    confirmed.AddDays(VtbRules.TimeExitDays), e.EntryRef, e.EntryRef, e.EntryRef, e.Stop,
                    [e.Target], e.RiskMultiplier, e.Id + ":open");
            })
            .Where(e => e.QualifiedAtUtc <= now && e.EntryDeadlineUtc > now)
            .Select(intent => WithGateDelivery(intent, vtbReceipt, now));
        return main.Concat(vtb).OfType<Intent>().OrderByDescending(e => e.QualifiedAtUtc).Take(512).ToArray();
    }

    private static decimal? MinimumMainRewardRisk(string timeframe, string setupModel) =>
        string.Equals(setupModel, nameof(SetupModelType.LiquiditySweepReversal), StringComparison.OrdinalIgnoreCase)
            ? SetupModels.MinRewardToRisk(TimeframeIntervals.ParseLabel(timeframe) ?? Timeframe.H1)
            : null;

    private static Intent? WithGateDelivery(Intent intent, Func<string?, TelegramDeliveryReceipt?> getReceipt, DateTime now)
    {
        if (string.IsNullOrWhiteSpace(intent.NotificationId) ||
            getReceipt(intent.NotificationId) is not { Status: "Delivered", DeliveredAtUtc: { } delivered } receipt ||
            receipt.Id != intent.NotificationId || delivered < intent.QualifiedAtUtc || delivered > now)
            return null;
        return intent with { TelegramDeliveredAtUtc = delivered };
    }
}
