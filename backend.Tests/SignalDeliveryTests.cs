using System.Net;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using RealtouchSmartTrade.Api.Models;
using RealtouchSmartTrade.Api.Providers;
using RealtouchSmartTrade.Api.Services;
using RealtouchSmartTrade.Api.Strategy;
using Xunit;

namespace RealtouchSmartTrade.Tests;

public class SignalDeliveryTests : IDisposable
{
    private static readonly DateTime Now = new(2026, 11, 16, 12, 0, 0, DateTimeKind.Utc);
    private readonly string _root = Path.Combine(Path.GetTempPath(), "rst-delivery-" + Guid.NewGuid().ToString("N"));
    private sealed class Env(string root) : IHostEnvironment
    {
        public string ApplicationName { get; set; } = "Test";
        public string EnvironmentName { get; set; } = "Test";
        public string ContentRootPath { get; set; } = root;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class Http : HttpMessageHandler, IHttpClientFactory
    {
        public int Calls { get; private set; }
        public HttpStatusCode Status { get; set; } = HttpStatusCode.OK;
        public string Body { get; set; } = "{\"ok\":true}";
        public HttpClient CreateClient(string name) => new(this, false);
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            return Task.FromResult(new HttpResponseMessage(Status) { Content = new StringContent(Body) });
        }
    }

    private static IConfigurationRoot Config() => new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
        ["Telegram:BotToken"] = "test-token", ["Telegram:ChatId"] = "main"
    }).Build();

    [Fact]
    public async Task EntryAndOutcomeMessagesRemainQueuedUntilTelegramAcceptsThem()
    {
        var http = new Http { Status = HttpStatusCode.ServiceUnavailable, Body = "{\"ok\":false}" };
        var config = Config();
        var env = new Env(_root);
        var queue = new TelegramDeliveryOutbox(http, config, env, NullLogger.Instance);
        var notifier = new TelegramNotifier(queue, config);
        Assert.True((await notifier.SendAsync("Entry", notificationId: "entry-1")).Success);
        Assert.Equal(0, http.Calls);
        Assert.Equal("Queued", queue.Get("entry-1")!.Status);
        await queue.FlushAsync();
        Assert.Equal("Retrying", queue.Get("entry-1")!.Status);

        http.Status = HttpStatusCode.OK;
        http.Body = "{\"ok\":true}";
        var restarted = new TelegramDeliveryOutbox(http, config, env, NullLogger.Instance);
        await restarted.FlushAsync();
        Assert.Equal("Delivered", restarted.Get("entry-1")!.Status);
        Assert.NotNull(restarted.Get("entry-1")!.DeliveredAtUtc);
        await new TelegramNotifier(restarted, config).SendAsync("Entry", notificationId: "entry-1");
        await restarted.FlushAsync();
        Assert.Equal(2, http.Calls);
    }

    [Fact]
    public async Task SuccessfulHttpStatusWithTelegramErrorIsNotAConfirmedDelivery()
    {
        var http = new Http { Body = "{\"ok\":false}" };
        var config = Config();
        var queue = new TelegramDeliveryOutbox(http, config, new Env(_root), NullLogger.Instance);
        await new TelegramNotifier(queue, config).SendAsync("Entry", notificationId: "entry-1");
        await queue.FlushAsync();
        Assert.Equal("Retrying", queue.Get("entry-1")!.Status);
        Assert.Null(queue.Get("entry-1")!.DeliveredAtUtc);
    }

    [Fact]
    public async Task ExistingBetaOutboxMigratesOnceWithoutDroppingOrReplayingItsMessages()
    {
        var http = new Http();
        var config = Config();
        var env = new Env(_root);
        DiskCache.Save(Path.Combine(_root, ".cache", "notification-outbox.json"), new Dictionary<string, string>
        {
            ["old-event"] = "Previously queued beta outcome"
        });
        var queue = new TelegramDeliveryOutbox(http, config, env, NullLogger.Instance, beta: true);
        await queue.FlushAsync();
        await new TelegramDeliveryOutbox(http, config, env, NullLogger.Instance, beta: true).FlushAsync();
        Assert.Equal(1, http.Calls);
        Assert.Equal("Delivered", queue.Get("old-event")!.Status);
    }

    private static OrchestratorResult Triggered()
    {
        var now = Now;
        var signal = new SignalResult("id", "v1", "BTC/USDT", "crypto", "Coinbase", "1H", "1H",
            SetupDirection.Long, MarketCondition.TrendingBullish, SetupModelType.TrendContinuationPullback,
            SignalState.Triggered, 80, "B", now, now.AddDays(2), 100m, 99m, 101m, 100m, true,
            95m, 105m, 110m, 115m, 2m, 0.5m, 50m, 10m, Array.Empty<KeyLevel>(),
            Array.Empty<ConfluenceFamilyScore>(), "", "Unchecked", "NoVeto", "", "", "", "Stop at 95");
        return new(true, signal, null, "BTC/USDT", "1H");
    }

    [Fact]
    public async Task BrokerClosedSetupAllowsANewSameDirectionTelegramAlertWithoutReplayingTheOldOne()
    {
        var http = new Http();
        var env = new Env(_root);
        var notifier = new TelegramNotifier(http, Config());
        SignalLogService Ledger() => new(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        SignalAlertService Alerts(SignalLogService ledger) => new(notifier, ledger, env,
            NullLogger<SignalAlertService>.Instance, clock: () => Now);
        var result = Triggered();
        var originalLedger = Ledger();
        await Alerts(originalLedger).CheckAndNotifyAsync([result]);
        await originalLedger.RecordAndTrackAsync([result]);
        var original = Assert.Single(originalLedger.GetAll());
        DiskCache.Save(Path.Combine(_root, ".cache", "signal-log.json"), new[]
        {
            original with { Status = "Tp2Hit", BrokerClosedAtUtc = Now }
        });

        var ledger = Ledger();
        var alerts = Alerts(ledger);
        await alerts.CheckAndNotifyAsync([result]);
        Assert.Equal(1, http.Calls);
        Assert.False(ledger.EntryAllowedForDelivery(original.EntryNotificationId!, Now));
        var fresh = result with { Signal = result.Signal! with { SourceSetupId = "new-long" } };
        await alerts.CheckAndNotifyAsync([fresh]);
        Assert.Equal(2, http.Calls);
        Assert.NotEqual(original.EntryNotificationId, Assert.Single(alerts.GetStatuses()).NotificationId);
    }

    [Fact]
    public async Task StaleSignalIsBlockedBeforeTelegramAndNeverCreatesExecutionIntent()
    {
        var http=new Http();var config=Config();config["AutoTrading:Enabled"]="true";var env=new Env(_root);
        var notifier=new TelegramNotifier(http,config);
        var ledger=new SignalLogService(notifier,env,NullLogger<SignalLogService>.Instance,clock:()=>Now);
        var sink=new AutoTradingSignalSink(config,NullLogger<AutoTradingSignalSink>.Instance,env);
        var alerts=new SignalAlertService(notifier,ledger,env,NullLogger<SignalAlertService>.Instance,clock:()=>Now,autoTrading:sink);
        var result=Triggered();result=result with { Signal=result.Signal! with { DetectedAtUtc=Now.AddHours(-1) } };
        await alerts.CheckAndNotifyAsync([result]);
        Assert.Equal(0,http.Calls);
        Assert.Equal("Stale entry blocked",Assert.Single(alerts.GetStatuses()).AlertState);
        Assert.False(File.Exists(Path.Combine(_root,".cache","auto-trading-candidates.json")));
    }

    [Theory]
    [InlineData("BTC/USDT", "1H", SetupModelType.TrendContinuationPullback)]
    [InlineData("ETH/USDT", "15m", SetupModelType.RangeBoundaryRejection)]
    [InlineData("ETH/USDT", "Daily", SetupModelType.TrendContinuationPullback)]
    [InlineData("ETH/USDT", "Weekly", SetupModelType.BreakoutAndRetest)]
    [InlineData("XAU/USD", "1H", SetupModelType.RangeBoundaryRejection)]
    [InlineData("XAU/USD", "Daily", SetupModelType.BreakoutAndRetest)]
    [InlineData("XAU/USD", "Daily", SetupModelType.TrendContinuationPullback)]
    [InlineData("XAU/USD", "Daily", SetupModelType.LiquiditySweepReversal)]
    [InlineData("XAU/USD", "Weekly", SetupModelType.LiquiditySweepReversal)]
    [InlineData("XAU/USD", "Weekly", SetupModelType.BreakoutAndRetest)]
    [InlineData("XAU/USD", "Weekly", SetupModelType.TrendContinuationPullback)]
    [InlineData("GBP/USD", "1H", SetupModelType.BreakoutAndRetest)]
    [InlineData("GBP/USD", "4H", SetupModelType.BreakoutAndRetest)]
    [InlineData("EUR/USD", "1H", SetupModelType.BreakoutAndRetest)]
    [InlineData("EUR/USD", "4H", SetupModelType.BreakoutAndRetest)]
    public async Task FreshTriggerWithExpiredZoneIsAnnouncedAndPublished(string symbol, string timeframe, SetupModelType model)
    {
        var http = new Http();
        var config = Config();
        config["AutoTrading:Enabled"] = "true";
        config["AutoTrading:GateEnabled"] = "true";
        config["AutoTrading:FeedSigningKey"] = new string('x', 48);
        var env = new Env(_root);
        var notifier = new TelegramNotifier(http, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var sink = new AutoTradingSignalSink(config, NullLogger<AutoTradingSignalSink>.Instance, env);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance,
            clock: () => Now, autoTrading: sink);
        var result = Triggered();
        result = result with
        {
            InstrumentSymbol = symbol,
            Timeframe = timeframe,
            Signal = result.Signal! with
            {
                Symbol = symbol,
                AnalysisTimeframe = timeframe,
                EntryTimeframe = timeframe,
                SetupModel = model,
                ExpiryUtc = Now.AddHours(-3)
            }
        };

        await alerts.CheckAndNotifyAsync([result]);
        var pendingId = Assert.IsType<string>(Assert.Single(alerts.GetStatuses()).NotificationId);
        Assert.True(ledger.EntryAllowedForDelivery(pendingId, Now.AddMinutes(1)));
        await ledger.RecordAndTrackAsync([result]);

        Assert.Equal(1, http.Calls);
        var entry = Assert.Single(ledger.GetAll());
        var notificationId = Assert.IsType<string>(entry.EntryNotificationId);
        Assert.True(ledger.EntryAllowedForDelivery(notificationId, Now.AddMinutes(1)));
        Assert.False(ledger.EntryAllowedForDelivery(notificationId, Now.AddMinutes(15)));

        var receipt = new TelegramDeliveryReceipt(notificationId, "Delivered", Now, DeliveredAtUtc: Now);
        var feed = Path.Combine(_root, "execution-feed.json");
        Assert.True(sink.Publish([entry], [], id => id == notificationId ? receipt : null, _ => null, feed, Now));
        using var envelope = System.Text.Json.JsonDocument.Parse(File.ReadAllText(feed));
        using var payload = System.Text.Json.JsonDocument.Parse(
            Convert.FromBase64String(envelope.RootElement.GetProperty("payload").GetString()!));
        var intent = Assert.Single(payload.RootElement.GetProperty("telegramSignals").EnumerateArray());
        Assert.Equal(Now, intent.GetProperty("qualifiedAtUtc").GetDateTime());
        Assert.Equal(notificationId, intent.GetProperty("notificationId").GetString());
        Assert.Equal(symbol, intent.GetProperty("symbol").GetString());
        var gateIntent = Assert.Single(payload.RootElement.GetProperty("gateSignals").EnumerateArray());
        Assert.Equal(symbol, gateIntent.GetProperty("symbol").GetString());
        Assert.Equal(timeframe, gateIntent.GetProperty("timeframe").GetString());
        foreach (var brokerIntent in new[] { intent, gateIntent })
        {
            var minimum = brokerIntent.GetProperty("minimumRewardRisk");
            if (model == SetupModelType.LiquiditySweepReversal)
                Assert.Equal(1.5m, minimum.GetDecimal());
            else
                Assert.Equal(System.Text.Json.JsonValueKind.Null, minimum.ValueKind);
        }
    }

    [Theory]
    [InlineData("XAU/USD", SetupModelType.BreakoutAndRetest, "1H")]
    [InlineData("XAU/USD", SetupModelType.TrendContinuationPullback, "1H")]
    [InlineData("XAU/USD", SetupModelType.LiquiditySweepReversal, "15m")]
    [InlineData("XAU/USD", SetupModelType.LiquiditySweepReversal, "1H")]
    [InlineData("XAU/USD", SetupModelType.LiquiditySweepReversal, "4H")]
    [InlineData("GBP/USD", SetupModelType.BreakoutAndRetest, "15m")]
    [InlineData("EUR/USD", SetupModelType.BreakoutAndRetest, "15m")]
    [InlineData("GBP/JPY", SetupModelType.BreakoutAndRetest, "1H")]
    [InlineData("GBP/JPY", SetupModelType.BreakoutAndRetest, "4H")]
    [InlineData("BTC/USDT", SetupModelType.BreakoutAndRetest, "4H")]
    public async Task PausedSetupStaysOnLedgerAndCannotReachTelegramOrEitherTradingFeed(string symbol, SetupModelType model, string timeframe)
    {
        var http = new Http();
        var config = Config();
        config["AutoTrading:Enabled"] = "true";
        config["AutoTrading:GateEnabled"] = "true";
        config["AutoTrading:FeedSigningKey"] = new string('x', 48);
        var env = new Env(_root);
        var notifier = new TelegramNotifier(http, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var sink = new AutoTradingSignalSink(config, NullLogger<AutoTradingSignalSink>.Instance, env);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance,
            clock: () => Now, autoTrading: sink);
        var result = Triggered();
        var signal = result.Signal! with { Symbol = symbol, SetupModel = model, AnalysisTimeframe = timeframe };
        result = result with { InstrumentSymbol = symbol, Timeframe = timeframe, Signal = signal };

        await alerts.CheckAndNotifyAsync([result]);
        await ledger.RecordAndTrackAsync([result]);
        Assert.Equal(0, http.Calls);
        Assert.Equal("Blocked", Assert.Single(alerts.GetStatuses()).AlertState);
        var entry = Assert.Single(ledger.GetAll());
        Assert.Equal("Open", entry.Status);
        Assert.Null(entry.EntryNotificationId);

        const string previousAlert = "previous-entry-alert";
        var candidatesPath = Path.Combine(_root, ".cache", "auto-trading-candidates.json");
        Assert.True(sink.CaptureMain(signal, Now, previousAlert));
        Assert.False(File.Exists(candidatesPath));
        ledger.RegisterEntryAlert(result, previousAlert, delivered: true);
        Assert.False(ledger.EntryAllowedForDelivery(previousAlert, Now));

        var previousIntent = new AutoTradingSignalSink.Intent("main:" + previousAlert, "main", entry.Symbol, entry.Direction,
            Now, Now.AddMinutes(5), Now.AddHours(1), entry.Entry, signal.EntryZoneMin, signal.EntryZoneMax,
            entry.Stop, [entry.Tp1, entry.Tp2, entry.Tp3], 1m, previousAlert, ContractVersion: 2);
        DiskCache.Save(candidatesPath, new Dictionary<string, AutoTradingSignalSink.Candidate>
        {
            [previousIntent.Id] = new(previousIntent)
        });
        var receipt = new TelegramDeliveryReceipt(previousAlert, "Delivered", Now, DeliveredAtUtc: Now);
        var feed = Path.Combine(_root, "execution-feed.json");
        Assert.True(sink.Publish(ledger.GetAll(), [], _ => receipt, _ => null, feed, Now));
        using var envelope = System.Text.Json.JsonDocument.Parse(File.ReadAllText(feed));
        using var payload = System.Text.Json.JsonDocument.Parse(
            Convert.FromBase64String(envelope.RootElement.GetProperty("payload").GetString()!));
        Assert.Empty(payload.RootElement.GetProperty("signals").EnumerateArray());
        Assert.Empty(payload.RootElement.GetProperty("telegramSignals").EnumerateArray());
        Assert.Empty(payload.RootElement.GetProperty("gateSignals").EnumerateArray());
    }

    [Fact]
    public async Task FailedExecutionCaptureWithholdsEntryInsteadOfSendingAnUnexecutableAnnouncement()
    {
        Directory.CreateDirectory(Path.Combine(_root,".cache","auto-trading-candidates.json"));
        var http=new Http();var config=Config();config["AutoTrading:Enabled"]="true";var env=new Env(_root);
        var notifier=new TelegramNotifier(http,config);
        var ledger=new SignalLogService(notifier,env,NullLogger<SignalLogService>.Instance,clock:()=>Now);
        var sink=new AutoTradingSignalSink(config,NullLogger<AutoTradingSignalSink>.Instance,env);
        var alerts=new SignalAlertService(notifier,ledger,env,NullLogger<SignalAlertService>.Instance,clock:()=>Now,autoTrading:sink);
        await alerts.CheckAndNotifyAsync([Triggered()]);
        Assert.Equal(0,http.Calls);
        Assert.Equal("Execution handoff unavailable",Assert.Single(alerts.GetStatuses()).AlertState);
    }

    [Fact]
    public async Task QueuedEntryCannotAnnounceAfterItBecomesStaleEvenAcrossRestart()
    {
        var now=Now;var http=new Http { Status=HttpStatusCode.ServiceUnavailable,Body="{\"ok\":false}" };
        var config=Config();var env=new Env(_root);SignalLogService? ledger=null;
        var queue=new TelegramDeliveryOutbox(http,config,env,NullLogger.Instance,
            canDeliver:id=>ledger!.EntryAllowedForDelivery(id,now));
        var notifier=new TelegramNotifier(queue,config);
        ledger=new SignalLogService(notifier,env,NullLogger<SignalLogService>.Instance,clock:()=>now);
        var alerts=new SignalAlertService(notifier,ledger,env,NullLogger<SignalAlertService>.Instance,clock:()=>now);
        await alerts.CheckAndNotifyAsync([Triggered()]);await ledger.RecordAndTrackAsync([Triggered()]);
        var id=Assert.Single(ledger.GetAll()).EntryNotificationId!;
        Assert.True(ledger.EntryAllowedForDelivery(id,now));await queue.FlushAsync();Assert.Equal(1,http.Calls);
        now=Now.AddMinutes(20);http.Status=HttpStatusCode.OK;http.Body="{\"ok\":true}";
        ledger=new SignalLogService(notifier,env,NullLogger<SignalLogService>.Instance,clock:()=>now);
        Assert.False(ledger.EntryAllowedForDelivery(id,now));await queue.FlushAsync();Assert.Equal(1,http.Calls);
    }

    [Fact]
    public async Task AFailedAcceptanceRetriesTheSameQualificationInsteadOfSilentlyDeduplicatingIt()
    {
        var http = new Http();
        var config = Config();
        config["Telegram:ChatId"] = "";
        var env = new Env(_root);
        var notifier = new TelegramNotifier(http, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance, clock: () => Now);
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        Assert.Equal("Delivery failed", Assert.Single(alerts.GetStatuses()).AlertState);
        config["Telegram:ChatId"] = "main";
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        Assert.Equal(1, http.Calls);
    }

    private static OrchestratorResult Triggered(string grade, SetupModelType model = SetupModelType.TrendContinuationPullback, string timeframe = "1H")
    {
        var now = Now;
        var signal = new SignalResult("id", "v1", "BTC/USDT", "crypto", "Coinbase", timeframe, timeframe,
            SetupDirection.Long, MarketCondition.TrendingBullish, model,
            SignalState.Triggered, 80, grade, now, now.AddDays(2), 100m, 99m, 101m, 100m, true,
            95m, 105m, 110m, 115m, 2m, 0.5m, 50m, 10m, Array.Empty<KeyLevel>(),
            Array.Empty<ConfluenceFamilyScore>(), "", "Unchecked", "NoVeto", "", "", "", "Stop at 95");
        return new(true, signal, null, "BTC/USDT", timeframe);
    }

    [Fact]
    public async Task NoFurtherAlertGoesOutForAnAlreadyOpenTradeEvenWithADifferentGradeOrModel()
    {
        // Owner decision: once a trade is open for a symbol+timeframe, Telegram stays silent for
        // it entirely until it closes - no re-alert just because a later scan's same-direction
        // re-evaluation comes back with a different grade or model than what's already open.
        var http = new Http();
        var config = Config();
        var env = new Env(_root);
        var notifier = new TelegramNotifier(http, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance, clock: () => Now);

        await alerts.CheckAndNotifyAsync(new[] { Triggered("B") });
        await ledger.RecordAndTrackAsync(new[] { Triggered("B") });
        Assert.Equal(1, http.Calls);

        await alerts.CheckAndNotifyAsync(new[] { Triggered("A+", SetupModelType.RangeBoundaryRejection) });

        Assert.Equal(1, http.Calls); // no second Telegram call
        Assert.Equal("Open trade", Assert.Single(alerts.GetStatuses()).AlertState);
    }

    [Fact]
    public async Task AnUnblockedGradeStillGetsItsFirstRealAlertEvenWhenABlockedGradeAlreadyOpenedTheSamePositionOnTheLedger()
    {
        // Owner decision: dedup only applies once a position is open on BOTH the ledger AND
        // Telegram - not the ledger alone. BTC/USDT's 15m carve-out withholds grade A+ from
        // Telegram (dashboard-only) but that grade still opens on the ledger as normal; a later
        // grade B for the same still-open position IS allowed on 15m and must still get its
        // first real Telegram announcement, not be silently swallowed as "already open".
        var http = new Http();
        var config = Config();
        var env = new Env(_root);
        var notifier = new TelegramNotifier(http, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance, clock: () => Now);

        await alerts.CheckAndNotifyAsync(new[] { Triggered("A+", timeframe: "15m") });
        Assert.Equal("Blocked", Assert.Single(alerts.GetStatuses()).AlertState);
        await ledger.RecordAndTrackAsync(new[] { Triggered("A+", timeframe: "15m") });
        Assert.Equal(0, http.Calls);

        await alerts.CheckAndNotifyAsync(new[] { Triggered("B", timeframe: "15m") });

        Assert.Equal(1, http.Calls); // the first real alert for this still-open position
    }

    [Fact]
    public async Task LegacySuccessfulAlertStateStillSuppressesDuplicateMessages()
    {
        var http = new Http();
        var config = Config();
        var env = new Env(_root);
        Directory.CreateDirectory(Path.Combine(_root, ".cache"));
        File.WriteAllText(Path.Combine(_root, ".cache", "alert-state.json"),
            "{\"BTC/USDT|1H\":{\"Direction\":\"Long\",\"SetupModel\":\"TrendContinuationPullback\",\"Grade\":\"B\"}}");
        var notifier = new TelegramNotifier(http, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance, clock: () => Now);
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        Assert.Equal(0, http.Calls);
        Assert.Equal("Already announced", Assert.Single(alerts.GetStatuses()).AlertState);
    }

    [Fact]
    public async Task SundayBlocksNewLedgerEntriesAndAlertsThenResumesOnMonday()
    {
        var http = new Http();
        var env = new Env(_root);
        var notifier = new TelegramNotifier(http, Config());
        var now = Now.AddDays(-1);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => now);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance, clock: () => now);

        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        await ledger.RecordAndTrackAsync(new[] { Triggered() });
        Assert.Equal("Blocked", Assert.Single(alerts.GetStatuses()).AlertState);
        Assert.Contains("Sundays", Assert.Single(alerts.GetStatuses()).Reason);
        Assert.Empty(ledger.GetAll());
        Assert.Equal(0, http.Calls);

        now = Now;
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        await ledger.RecordAndTrackAsync(new[] { Triggered() });
        Assert.Single(ledger.GetAll());
        Assert.Equal(1, http.Calls);
    }

    [Theory]
    [InlineData(90, false, "StoppedOut")]
    [InlineData(120, false, "Tp3Hit")]
    [InlineData(100, true, "Expired")]
    public async Task SundayStillTracksClosesAndAlertsExistingMainTrades(int price, bool expired, string status)
    {
        var now = Now.AddDays(-1);
        var saved = SignalLogService.CreateEntry(Triggered(), now.AddHours(-1)) with
        {
            TrackingExpiryUtc = expired ? now.AddMinutes(-1) : now.AddHours(29),
            EntryAlertDelivered = true // This fixture represents an entry already delivered before Sunday.
        };
        DiskCache.Save(Path.Combine(_root, ".cache", "signal-log.json"), new[] { saved });
        var http = new Http();
        var ledger = new SignalLogService(new TelegramNotifier(http, Config()), new Env(_root),
            NullLogger<SignalLogService>.Instance, clock: () => now);

        await ledger.RecordAndTrackAsync(new[] { Triggered() with { LivePrice = price } });

        var closed = Assert.Single(ledger.GetAll());
        Assert.Equal(status, closed.Status);
        Assert.NotNull(closed.ClosedAtUtc);
        Assert.Null(ledger.GetOpenDirection("BTC/USDT", "1H"));
        Assert.Equal(1, http.Calls);
    }

    [Fact]
    public async Task SundayQueueHoldsEntryMessagesAndSendsOutcomes()
    {
        var now = Now.AddDays(-1);
        var http = new Http();
        var config = Config();
        var queue = new TelegramDeliveryOutbox(http, config, new Env(_root), NullLogger.Instance,
            canDeliver: id => id.StartsWith("outcome:", StringComparison.Ordinal) || MarketHours.NewEntriesAllowed(now));
        var notifier = new TelegramNotifier(queue, config);
        await notifier.SendAsync("Entry", notificationId: "entry-1");
        await notifier.SendAsync("Outcome", notificationId: "outcome:trade-1:closed");
        await queue.FlushAsync();
        Assert.Equal(1, http.Calls);
        Assert.Equal("Queued", queue.Get("entry-1")!.Status);
        Assert.Equal("Delivered", queue.Get("outcome:trade-1:closed")!.Status);

        now = Now;
        await queue.FlushAsync();
        Assert.Equal(2, http.Calls);
        Assert.Equal("Delivered", queue.Get("entry-1")!.Status);
    }

    [Fact]
    public async Task QualifiedTelegramEventAlsoEmitsOnePrivateExecutionIntent()
    {
        var config = Config();
        config["AutoTrading:Enabled"] = "true";
        var env = new Env(_root);
        var http = new Http();
        var notifier = new TelegramNotifier(http, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var sink = new AutoTradingSignalSink(config, NullLogger<AutoTradingSignalSink>.Instance, env);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance,
            clock: () => Now, autoTrading: sink);
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        Assert.Single(DiskCache.Load<Dictionary<string, AutoTradingSignalSink.Candidate>>(
            Path.Combine(_root, ".cache", "auto-trading-candidates.json"))!);
        Assert.Equal(1, http.Calls);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("older-gold-setup")]
    public async Task DistinctGoldSetupGetsItsOwnAlertAndExecutionIntentAfterEarlierSetupCloses(string? savedSetupId)
    {
        var config = Config();
        config["AutoTrading:Enabled"] = "true";
        var env = new Env(_root);
        var http = new Http();
        var notifier = new TelegramNotifier(http, config);
        var template = Triggered("A+", SetupModelType.RangeBoundaryRejection, "15m");
        var previous = template with
        {
            InstrumentSymbol = "XAU/USD",
            Signal = template.Signal! with { Symbol = "XAU/USD", SourceSetupId = "older-gold-setup" }
        };
        var current = previous with { Signal = previous.Signal! with { SourceSetupId = "new-gold-setup" } };
        var closed = SignalLogService.CreateEntry(previous, Now.AddHours(-4)) with
        {
            Status = "StoppedOut", ClosedAtUtc = Now.AddHours(-3),
            EntryNotificationId = "prior-telegram-entry", EntryAlertDelivered = true
        };
        DiskCache.Save(Path.Combine(_root, ".cache", "signal-log.json"), new[] { closed });
        DiskCache.Save(Path.Combine(_root, ".cache", "alert-state.json"),
            new Dictionary<string, object>
            {
                ["XAU/USD|15m"] = new
                {
                    Direction = "Long", SetupModel = "RangeBoundaryRejection", Grade = "A+",
                    NotificationId = "prior-telegram-entry", Accepted = true, SourceSetupId = savedSetupId
                }
            });
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var sink = new AutoTradingSignalSink(config, NullLogger<AutoTradingSignalSink>.Instance, env);
        SignalAlertService Alerts() => new(notifier, ledger, env, NullLogger<SignalAlertService>.Instance,
            clock: () => Now, autoTrading: sink);

        var alerts = Alerts();
        await alerts.CheckAndNotifyAsync([current]);
        var sent = Assert.Single(alerts.GetStatuses());
        Assert.Equal("Delivered", sent.AlertState);
        Assert.NotEqual("prior-telegram-entry", sent.NotificationId);
        alerts = Alerts();
        await alerts.CheckAndNotifyAsync([current]);
        Assert.Equal("Already announced", Assert.Single(alerts.GetStatuses()).AlertState);
        Assert.Equal(1, http.Calls);
        var intent = Assert.Single(DiskCache.Load<Dictionary<string, AutoTradingSignalSink.Candidate>>(
            Path.Combine(_root, ".cache", "auto-trading-candidates.json"))!);
        Assert.Equal(sent.NotificationId, intent.Value.Signal.NotificationId);
    }

    [Fact]
    public async Task SundayAndRejectedSignalsNeverEmitExecutionIntents()
    {
        var config = Config();
        config["AutoTrading:Enabled"] = "true";
        var env = new Env(_root);
        var notifier = new TelegramNotifier(new Http(), config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var sink = new AutoTradingSignalSink(config, NullLogger<AutoTradingSignalSink>.Instance, env);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance,
            clock: () => Now.AddDays(-1), autoTrading: sink);
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance,
            clock: () => Now, autoTrading: sink);
        await alerts.CheckAndNotifyAsync(new[] { Triggered("C") });
        Assert.False(Directory.Exists(Path.Combine(_root, ".autotrading")));
    }

    [Fact]
    public async Task BrokenExecutionDirectoryDoesNotInterruptTelegram()
    {
        var config = Config();
        config["AutoTrading:Enabled"] = "true";
        config["AutoTrading:SpoolDirectory"] = "relative-invalid-path";
        var env = new Env(_root);
        var http = new Http();
        var notifier = new TelegramNotifier(http, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var sink = new AutoTradingSignalSink(config, NullLogger<AutoTradingSignalSink>.Instance, env);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance,
            clock: () => Now, autoTrading: sink);
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        Assert.Equal(1, http.Calls);
    }

    [Theory]
    [InlineData(90, "StoppedOut")]
    [InlineData(120, "Tp3Hit")]
    public async Task UnannouncedTradesTrackButNeverSendAnOutcome(int price, string status)
    {
        var saved = SignalLogService.CreateEntry(Triggered(), Now.AddHours(-1));
        DiskCache.Save(Path.Combine(_root, ".cache", "signal-log.json"), new[] { saved });
        var http = new Http();
        var ledger = new SignalLogService(new TelegramNotifier(http, Config()), new Env(_root),
            NullLogger<SignalLogService>.Instance, clock: () => Now);
        await ledger.RecordAndTrackAsync(new[] { Triggered() with { LivePrice = price } });
        Assert.Equal(status, Assert.Single(ledger.GetAll()).Status);
        Assert.Equal(0, http.Calls);
        Assert.False(ledger.EntryDeliveredForOutcome($"outcome:{saved.Id}:event"));
    }

    [Fact]
    public async Task DeliveredEntryIsLinkedToItsTradeAndSurvivesRestart()
    {
        var env = new Env(_root);
        var http = new Http();
        var notifier = new TelegramNotifier(http, Config());
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance, clock: () => Now);
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        // Restart even before the ledger row was created: its pending link is durable.
        ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        await ledger.RecordAndTrackAsync(new[] { Triggered() });
        var entry = Assert.Single(ledger.GetAll());
        Assert.True(entry.EntryAlertDelivered);
        Assert.NotNull(entry.EntryNotificationId);
        ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        await ledger.RecordAndTrackAsync(new[] { Triggered() with { LivePrice = 120 } });
        Assert.Equal(2, http.Calls); // One entry, then its TP3 outcome.
        await ledger.RecordAndTrackAsync(new[] { Triggered() with { LivePrice = 120 } });
        Assert.Equal(2, http.Calls);
    }

    [Theory]
    [InlineData("StoppedOut", false)]
    [InlineData("Tp2Hit", true)]
    public async Task OutcomeDeduplicationIgnoresLegacyPrecisionChanges(string previousMilestone, bool shouldAnnounce)
    {
        var saved = SignalLogService.CreateEntry(Triggered(), Now.AddHours(-2)) with
        {
            EntryAlertDelivered = true, Status = "StoppedOut", ClosedAtUtc = Now.AddHours(-1),
            RealizedR = -1m, NetRealizedR = -1.1377102448640044m
        };
        var stateDir = Path.Combine(_root, ".cache");
        DiskCache.Save(Path.Combine(stateDir, "signal-log.json"), new[] { saved });
        DiskCache.Save(Path.Combine(stateDir, "outcome-alert-state.json"), new Dictionary<string, string>
        {
            [saved.Id] = $"{previousMilestone}|||{saved.ClosedAtUtc!.Value.Ticks}|-1|-1.1377102448640043778637683246|Stopped Out"
        });
        var env = new Env(_root);
        var http = new Http();
        var config = Config();
        var queue = new TelegramDeliveryOutbox(http, config, env, NullLogger.Instance);
        var notifier = new TelegramNotifier(queue, config);

        for (var attempt = 0; attempt < 2; attempt++)
        {
            var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance,
                clock: () => Now, delivery: queue);
            await ledger.RecordAndTrackAsync([]);
            await queue.FlushAsync();
        }

        Assert.Equal(shouldAnnounce ? 1 : 0, http.Calls);
        Assert.Equal(shouldAnnounce ? "Delivered" : null, queue.Get($"outcome:{saved.Id}:StoppedOut")?.Status);
    }

    [Fact]
    public async Task RetryingEntryCannotAuthorizeTpUntilDeliveryIsConfirmed()
    {
        var env = new Env(_root);
        var config = Config();
        var http = new Http { Status = HttpStatusCode.ServiceUnavailable, Body = "{\"ok\":false}" };
        var queue = new TelegramDeliveryOutbox(http, config, env, NullLogger.Instance);
        var notifier = new TelegramNotifier(queue, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance,
            clock: () => Now, delivery: queue);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance,
            queue, clock: () => Now);
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        await ledger.RecordAndTrackAsync(new[] { Triggered() });
        var entry = Assert.Single(ledger.GetAll());
        await queue.FlushAsync();
        Assert.Equal("Retrying", queue.Get(entry.EntryNotificationId)!.Status);
        await ledger.RecordAndTrackAsync(new[] { Triggered() with { LivePrice = 106 } });
        Assert.Equal("Tp1Hit", Assert.Single(ledger.GetAll()).Status);
        Assert.False(ledger.EntryDeliveredForOutcome($"outcome:{entry.Id}:event"));
        using (var state = System.Text.Json.JsonDocument.Parse(File.ReadAllText(Path.Combine(_root, ".cache", "telegram-delivery.json"))))
            Assert.Single(state.RootElement.GetProperty("Pending").EnumerateObject());
        http.Status = HttpStatusCode.OK;
        http.Body = "{\"ok\":true}";
        await queue.FlushAsync();
        Assert.True(ledger.EntryDeliveredForOutcome($"outcome:{entry.Id}:event"));
        // No new target touch is needed after the entry receipt arrives.
        await ledger.RecordAndTrackAsync(new[] { Triggered() with { LivePrice = 106 } });
        await queue.FlushAsync();
        Assert.Equal(3, http.Calls); // Failed entry, delivered entry, delivered TP1.
    }

    [Fact]
    public async Task ClosingBeforeEntryDeliveryCancelsTheStaleEntryAndSuppressesOutcome()
    {
        var env = new Env(_root);
        var config = Config();
        var http = new Http();
        var queue = new TelegramDeliveryOutbox(http, config, env, NullLogger.Instance);
        var notifier = new TelegramNotifier(queue, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance,
            clock: () => Now, delivery: queue);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance,
            queue, clock: () => Now);
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        await ledger.RecordAndTrackAsync(new[] { Triggered() });
        var entry = Assert.Single(ledger.GetAll());
        await ledger.RecordAndTrackAsync(new[] { Triggered() with { LivePrice = 120 } });
        await queue.FlushAsync();
        Assert.Equal("Cancelled", queue.Get(entry.EntryNotificationId)!.Status);
        Assert.Equal(0, http.Calls);
    }

    [Fact]
    public async Task DirectTelegramApiRejectionIsNotEntryDeliveryProof()
    {
        var config = Config();
        var env = new Env(_root);
        var http = new Http { Body = "{\"ok\":false}" };
        var notifier = new TelegramNotifier(http, config);
        var ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance, clock: () => Now);
        var alerts = new SignalAlertService(notifier, ledger, env, NullLogger<SignalAlertService>.Instance, clock: () => Now);
        await alerts.CheckAndNotifyAsync(new[] { Triggered() });
        await ledger.RecordAndTrackAsync(new[] { Triggered() });
        Assert.False(Assert.Single(ledger.GetAll()).EntryAlertDelivered);
        Assert.Equal("Delivery failed", Assert.Single(alerts.GetStatuses()).AlertState);
    }

    [Fact]
    public async Task QueuedOutcomeCannotBypassMissingEntryProof()
    {
        var env = new Env(_root);
        var config = Config();
        var http = new Http();
        SignalLogService? ledger = null;
        var queue = new TelegramDeliveryOutbox(http, config, env, NullLogger.Instance,
            canDeliver: id => !id.StartsWith("outcome:") || ledger!.EntryDeliveredForOutcome(id));
        var notifier = new TelegramNotifier(queue, config);
        ledger = new SignalLogService(notifier, env, NullLogger<SignalLogService>.Instance,
            clock: () => Now, delivery: queue);
        await ledger.RecordAndTrackAsync(new[] { Triggered() });
        var entry = Assert.Single(ledger.GetAll());
        await notifier.SendAsync("An orphan TP queued before this fix", notificationId: $"outcome:{entry.Id}:event");
        await queue.FlushAsync();
        Assert.Equal(0, http.Calls);
    }

    [Fact]
    public async Task AnEntryForDifferentPricesCannotAuthorizeAnExistingTradesOutcome()
    {
        var env = new Env(_root);
        var http = new Http();
        var ledger = new SignalLogService(new TelegramNotifier(http, Config()), env,
            NullLogger<SignalLogService>.Instance, clock: () => Now);
        await ledger.RecordAndTrackAsync(new[] { Triggered() });
        var different = Triggered() with { Signal = Triggered().Signal! with { PreferredEntry = 101 } };
        ledger.RegisterEntryAlert(different, "different-trade-entry", delivered: true);
        await ledger.RecordAndTrackAsync(new[] { Triggered() with { LivePrice = 120 } });
        Assert.Equal(0, http.Calls);
        Assert.False(Assert.Single(ledger.GetAll()).EntryAlertDelivered);
    }

    [Fact]
    public async Task AStalePendingEntryLinkCannotAnnounceALaterTrade()
    {
        var env = new Env(_root);
        var http = new Http();
        var ledger = new SignalLogService(new TelegramNotifier(http, Config()), env,
            NullLogger<SignalLogService>.Instance, clock: () => Now);
        ledger.RegisterEntryAlert(Triggered(), "older-entry", delivered: true);
        var later = Triggered() with { Signal = Triggered().Signal! with { DetectedAtUtc = Now.AddMinutes(15) } };
        await ledger.RecordAndTrackAsync(new[] { later });
        Assert.False(Assert.Single(ledger.GetAll()).EntryAlertDelivered);
        Assert.Null(Assert.Single(ledger.GetAll()).EntryNotificationId);
    }

    public void Dispose()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, true);
    }
}
