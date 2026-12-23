using RealtouchSmartTrade.Api.Models;
using RealtouchSmartTrade.Api.Models;
using RealtouchSmartTrade.Api.Providers;
using RealtouchSmartTrade.Api.Services;
using RealtouchSmartTrade.Api.Strategy;
using Xunit;

namespace RealtouchSmartTrade.Tests;

public class MarketHoursTests
{
    [Theory]
    [InlineData("2026-10-03T12:00:00Z", true)]   // Saturday
    [InlineData("2026-10-04T21:59:00Z", true)]   // Sunday before the 22:00 reopen
    [InlineData("2026-10-04T22:00:00Z", false)]  // Sunday reopen
    [InlineData("2026-10-02T21:59:00Z", false)]  // Friday before the 22:00 close
    [InlineData("2026-10-02T22:00:00Z", true)]   // Friday close
    [InlineData("2026-10-06T12:00:00Z", false)]  // Tuesday
    public void FxIsClosedFromFridayTenPmUtcUntilSundayTenPmUtc(string utc, bool closed)
    {
        Assert.Equal(closed, MarketHours.FxClosed(DateTime.Parse(utc, null, System.Globalization.DateTimeStyles.AdjustToUniversal)));
    }

    [Theory]
    [InlineData("XAU/USD", "2026-11-21T12:00:00Z", false)]
    [InlineData("WTI/USD", "2026-11-21T12:00:00Z", false)]
    [InlineData("EUR/USD", "2026-11-21T12:00:00Z", false)]
    [InlineData("XAU/USD", "2026-11-20T22:00:00Z", false)]
    [InlineData("BTC/USDT", "2026-11-21T12:00:00Z", true)]
    [InlineData("ETH/USDT", "2026-11-22T12:00:00Z", false)]
    [InlineData("XAU/USD", "2026-11-23T12:00:00Z", true)]
    public void NonCryptoVtbEntriesRespectWeekendSessions(string symbol, string time, bool allowed)
    {
        Assert.Equal(allowed, MarketHours.NewEntriesAllowed(symbol, DateTime.Parse(time, null,
            System.Globalization.DateTimeStyles.AdjustToUniversal)));
    }

    [Fact]
    public void AGradeChangeIsLabelledInTheTelegramMessage()
    {
        var signal = new SignalResult("BTC/USDT:1H:x", "v", "BTC/USDT", "crypto", "Coinbase", "1H", "15m", SetupDirection.Long, MarketCondition.Ranging, SetupModelType.RangeBoundaryRejection,
            SignalState.Triggered, 96, "A+", DateTime.UtcNow, DateTime.UtcNow, 83289m, 83242m, 83335m, 83289m, true, 83058m, 83519m, 84451m, 85613m, 5m, 0.5m, 100m, 1m, Array.Empty<KeyLevel>(), Array.Empty<ConfluenceFamilyScore>(), "", "", "", "", "", "", "");
        Assert.Contains("Grade changed A → A+", TelegramSignalFormatter.Format(signal, true, "A → A+"));
        Assert.DoesNotContain("Grade changed", TelegramSignalFormatter.Format(signal, true));
    }

    [Theory]
    [InlineData("15m", false)]
    [InlineData("1H", true)]
    [InlineData("Daily", true)]
    public void OutcomeUpdatesForFifteenMinuteTradesAreNotSent(string timeframe, bool send)
    {
        // SOL/USDT, not BTC/USDT: BTC is carved out of the 15m gate (including grade A), so
        // this symbol keeps testing the general "15m is dashboard-only" rule unaffected by that.
        var entry = new QualificationLogEntry("x", "SOL/USDT", timeframe, "Long", "TrendContinuationPullback", "A", 86, 1m, 0.9m, 1.1m, 1.2m, 1.4m, 2m, DateTime.UtcNow, DateTime.UtcNow, "Tp1Hit", null, null, null, null);
        Assert.Equal(send, SignalLogService.ShouldSendOutcome(entry, new DateTime(2026, 10, 6, 12, 0, 0, DateTimeKind.Utc)));
    }

    // Owner decision: EUR/USD, GBP/USD, GBP/JPY and BTC/USDT are the explicit carve-out from
    // "15m is dashboard-only" - everything else still never alerts on 15m, at any grade.
    private static readonly DateTime AWeekdayNoon = new(2026, 10, 6, 12, 0, 0, DateTimeKind.Utc);

    [Theory]
    [InlineData("BTC/USDT")]
    [InlineData("ETH/USDT")]
    [InlineData("CAKE/USDT")]
    [InlineData("SOL/USDT")]
    [InlineData("EUR/USD")]
    [InlineData("GBP/USD")]
    [InlineData("GBP/JPY")]
    [InlineData("XAU/USD")]
    [InlineData("WTI/USD")]
    public void SundayBlocksNewEntriesAtEveryTimeframe(string symbol)
    {
        var sunday = new DateTime(2026, 11, 15, 12, 0, 0, DateTimeKind.Utc);
        foreach (var timeframe in new[] { "15m", "1H", "4H", "Daily", "Weekly" })
            Assert.Equal("New entries pause on Sundays (Lagos time)",
                MarketHours.NewEntryBlockReason(symbol, timeframe, "B", sunday));
    }

    [Fact]
    public void SundayEntryPauseAllowsExistingBtcOutcomeAlerts()
    {
        var sunday = new DateTime(2026, 11, 15, 12, 0, 0, DateTimeKind.Utc);
        Assert.False(MarketHours.NewEntriesAllowed(sunday));
        Assert.True(MarketHours.TelegramAllowed("BTC/USDT", "1H", "B", sunday));
    }

    [Theory]
    [InlineData("EUR/USD")]
    [InlineData("GBP/USD")]
    [InlineData("GBP/JPY")]
    public void TheCarvedOutFxPairsAllowFifteenMinuteSignalsOnTelegram(string symbol)
    {
        Assert.True(MarketHours.TelegramAllowed(symbol, "15m", "B", AWeekdayNoon));
        Assert.True(MarketHours.TelegramAllowed(symbol, "15m", "A+", AWeekdayNoon));
    }

    [Fact]
    public void EverySymbolOutsideTheCarveOutStillNeverAlertsOnFifteenMinutes()
    {
        Assert.False(MarketHours.TelegramAllowed("SOL/USDT", "15m", "A+", AWeekdayNoon));
        Assert.False(MarketHours.TelegramAllowed("XAU/USD", "15m", "A+", AWeekdayNoon));
    }

    [Theory]
    [InlineData("RangeBoundaryRejection", true)]
    [InlineData("TrendContinuationPullback", false)]
    [InlineData("BreakoutAndRetest", false)]
    [InlineData("LiquiditySweepReversal", false)]
    public void GoldFifteenMinuteAlertsRequireRangeBoundaryRejectionDuringMarketHours(string setupModel, bool allowed)
    {
        Assert.Equal(allowed, MarketHours.TelegramAllowed("XAU/USD", "15m", "A+", AWeekdayNoon, setupModel));
        Assert.Equal(allowed, MarketHours.TelegramAllowed("XAU/USD", "15m", "A+", AWeekdayNoon.Date.AddMinutes(45), setupModel));
        var saturday = new DateTime(2026, 10, 10, 10, 0, 0, DateTimeKind.Utc);
        Assert.NotNull(MarketHours.NewEntryBlockReason("XAU/USD", "15m", "A+", saturday, setupModel));
    }

    [Theory]
    [InlineData("15m")]
    [InlineData("1H")]
    [InlineData("4H")]
    public void IntradayEthAlertsAllowOnlyRangeBoundaryRejection(string timeframe)
    {
        Assert.Null(MarketHours.NewEntryBlockReason("ETH/USDT", timeframe, "A+", AWeekdayNoon, "RangeBoundaryRejection"));
        Assert.NotNull(MarketHours.NewEntryBlockReason("ETH/USDT", timeframe, "A+", AWeekdayNoon, "TrendContinuationPullback"));
    }

    [Theory]
    [InlineData("Daily")]
    [InlineData("Weekly")]
    public void HigherTimeframeEthAlertsAllowQualifiedTrendAndBreakoutSetups(string timeframe)
    {
        Assert.Null(MarketHours.NewEntryBlockReason("ETH/USDT", timeframe, "A+", AWeekdayNoon, "RangeBoundaryRejection"));
        Assert.Null(MarketHours.NewEntryBlockReason("ETH/USDT", timeframe, "A+", AWeekdayNoon, "TrendContinuationPullback"));
        Assert.Null(MarketHours.NewEntryBlockReason("ETH/USDT", timeframe, "A+", AWeekdayNoon, "BreakoutAndRetest"));
    }

    [Theory]
    [InlineData("EUR/USD")]
    [InlineData("GBP/USD")]
    [InlineData("GBP/JPY")]
    public void GradeAIsWithheldOnFifteenMinutesEvenForCarvedOutPairs(string symbol)
    {
        // Owner decision: no grade-A 15m alerts, even for the pairs that otherwise alert on 15m.
        Assert.False(MarketHours.TelegramAllowed(symbol, "15m", "A", AWeekdayNoon));
        Assert.False(MarketHours.TelegramAllowed(symbol, "15m", "a", AWeekdayNoon)); // case-insensitive
    }

    [Fact]
    public void BtcWithholdsGradeAPlusOnFifteenMinutesInsteadOfGradeA()
    {
        // Owner decision: BTC/USDT's 15m carve-out is the inverse of the FX pairs above -
        // A and B alert, A+ is withheld (owner wants only A/B on BTC's 15m, not A+).
        Assert.True(MarketHours.TelegramAllowed("BTC/USDT", "15m", "A", AWeekdayNoon));
        Assert.True(MarketHours.TelegramAllowed("BTC/USDT", "15m", "a", AWeekdayNoon)); // case-insensitive
        Assert.True(MarketHours.TelegramAllowed("BTC/USDT", "15m", "B", AWeekdayNoon));
        Assert.False(MarketHours.TelegramAllowed("BTC/USDT", "15m", "A+", AWeekdayNoon));
        Assert.False(MarketHours.TelegramAllowed("BTC/USDT", "15m", "a+", AWeekdayNoon)); // case-insensitive
    }

    [Fact]
    public void GradeAStillAlertsNormallyOnTimeframesAboveFifteenMinutes()
    {
        Assert.True(MarketHours.TelegramAllowed("EUR/USD", "1H", "A", AWeekdayNoon));
        Assert.True(MarketHours.TelegramAllowed("BTC/USDT", "4H", "A", AWeekdayNoon));
    }

    [Fact]
    public void TheCarveOutStillPausesOverTheWeekend()
    {
        // The carve-out lifts the 15m gate, not the separate FX-closed gate.
        var saturday = new DateTime(2026, 10, 3, 12, 0, 0, DateTimeKind.Utc);
        Assert.False(MarketHours.TelegramAllowed("EUR/USD", "15m", "B", saturday));
    }

    // Owner decision, temporary: these symbols are paused on Telegram entirely.
    [Theory]
    [InlineData("CAKE/USDT")]
    public void PausedSymbolsAreHeldBackOnTelegramAtEveryTimeframeAndGrade(string symbol)
    {
        Assert.False(MarketHours.TelegramAllowed(symbol, "1H", "A+", AWeekdayNoon));
        Assert.False(MarketHours.TelegramAllowed(symbol, "Daily", "A+", AWeekdayNoon));
        Assert.False(MarketHours.TelegramAllowed(symbol, "15m", "B", AWeekdayNoon));
    }

    // Gold's former morning hold is lifted for 1H and above only.
    [Fact]
    public void GoldAlertsOnOneHourAndAboveAlsoDuringLagosMornings()
    {
        var justBeforeMidnightWat = new DateTime(2026, 10, 5, 22, 59, 0, DateTimeKind.Utc); // 23:59 WAT - window not yet open
        var windowOpens = new DateTime(2026, 10, 5, 23, 0, 0, DateTimeKind.Utc);            // 00:00 WAT - window opens
        var lateMorning = new DateTime(2026, 10, 6, 10, 59, 0, DateTimeKind.Utc);           // 11:59 WAT - still inside
        var windowCloses = new DateTime(2026, 10, 6, 11, 0, 0, DateTimeKind.Utc);           // 12:00 WAT - window closes

        Assert.True(MarketHours.TelegramAllowed("XAU/USD", "1H", "A+", justBeforeMidnightWat));
        foreach (var timeframe in new[] { "1H", "4H", "Daily", "Weekly" })
        foreach (var grade in new[] { "B", "A", "A+" })
        {
            Assert.True(MarketHours.TelegramAllowed("XAU/USD", timeframe, grade, windowOpens));
            Assert.True(MarketHours.TelegramAllowed("XAU/USD", timeframe, grade, lateMorning));
            Assert.Null(MarketHours.NewEntryBlockReason("XAU/USD", timeframe, grade,
                new DateTime(2026, 11, 17, 6, 16, 42, DateTimeKind.Utc)));
        }
        Assert.False(MarketHours.TelegramAllowed("XAU/USD", "15m", "B", lateMorning));
        Assert.True(MarketHours.TelegramAllowed("XAU/USD", "1H", "A+", windowCloses));
        Assert.True(MarketHours.TelegramAllowed("XAU/USD", "1H", "A+", AWeekdayNoon)); // afternoon WAT
    }

    [Fact]
    public void OtherSymbolsAreUnaffectedByTheTelegramPause()
    {
        Assert.True(MarketHours.TelegramAllowed("GBP/JPY", "Daily", "A+", AWeekdayNoon));
        Assert.True(MarketHours.TelegramAllowed("GBP/JPY", "1H", "A", AWeekdayNoon));
        Assert.True(MarketHours.TelegramAllowed("GBP/USD", "1H", "A+", AWeekdayNoon));
        Assert.True(MarketHours.TelegramAllowed("EUR/USD", "15m", "B", AWeekdayNoon));
        Assert.True(MarketHours.TelegramAllowed("BTC/USDT", "1H", "A+", AWeekdayNoon));
    }
}
