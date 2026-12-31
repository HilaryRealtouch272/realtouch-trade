using RealtouchSmartTrade.Api.Strategy;

namespace RealtouchSmartTrade.Api.Models;

// Session rules that decide when a market can produce real prices.
public static class MarketHours
{
    // Lagos is UTC+1 throughout the year. Existing positions continue tracking on Sundays.
    public static bool NewEntriesAllowed(DateTime utc) => utc.AddHours(1).DayOfWeek != DayOfWeek.Sunday;

    // Owner rule: non-crypto entries never open on Lagos weekends or in the FX closed window.
    public static bool NewEntriesAllowed(string symbol, DateTime utc) => NewEntriesAllowed(utc)
        && (symbol.EndsWith("/USDT", StringComparison.OrdinalIgnoreCase)
            || (utc.AddHours(1).DayOfWeek != DayOfWeek.Saturday && !FxClosed(utc)));

    public static string? NewEntryBlockReason(string symbol, string timeframe, string? grade, DateTime utc, string? setupModel = null) =>
        NewEntriesAllowed(utc)
            ? IntradayBreakoutRetestLedgerOnly(symbol, timeframe, setupModel)
                ? "Breakout and Retest is ledger-only for this symbol and timeframe"
                : TelegramBlockReason(symbol, timeframe, grade, utc, setupModel)
            : "New entries pause on Sundays (Lagos time)";

    // Spot FX is closed from Friday 22:00 UTC until Sunday 22:00 UTC.
    public static bool FxClosed(DateTime utc) => utc.DayOfWeek switch
    {
        DayOfWeek.Saturday => true,
        DayOfWeek.Sunday => utc.Hour < 22,
        DayOfWeek.Friday => utc.Hour >= 22,
        _ => false
    };

    // These symbols have 15m grade exceptions. Gold has a separate strategy exception below.
    private static readonly HashSet<string> FifteenMinuteAlertsAllowed =
        new(StringComparer.OrdinalIgnoreCase) { "EUR/USD", "GBP/USD", "GBP/JPY", "BTC/USDT" };

    // Within that carve-out, exactly one grade is withheld on 15m per symbol (owner decision) -
    // EUR/USD, GBP/USD and GBP/JPY withhold grade A (B and A+ alert); BTC/USDT instead withholds
    // grade A+ (A and B alert - owner wants only A/B on BTC's 15m, not A+). This has no effect on
    // any other timeframe.
    private static readonly HashSet<string> FifteenMinuteGradeAPlusWithheld =
        new(StringComparer.OrdinalIgnoreCase) { "BTC/USDT" };

    private static bool IsWithheldFifteenMinuteGrade(string symbol, string? grade) =>
        FifteenMinuteGradeAPlusWithheld.Contains(symbol)
            ? string.Equals(grade, "A+", StringComparison.OrdinalIgnoreCase)
            : string.Equals(grade, "A", StringComparison.OrdinalIgnoreCase);

    // Owner decision, temporary: these symbols are paused on Telegram entirely (every timeframe,
    // every grade) - still tracked and shown on the dashboard as normal. Remove a symbol from
    // this set to resume alerting it.
    private static readonly HashSet<string> TelegramPaused = new(StringComparer.OrdinalIgnoreCase) { "CAKE/USDT" };

    public static bool IsGateCfdMarket(string symbol) => SetupCatalog.Instruments.Any(i =>
        i.Source == DataSource.GateCfd && string.Equals(i.Symbol, symbol, StringComparison.OrdinalIgnoreCase));

    public static bool IsDailyOrWeekly(string timeframe) =>
        string.Equals(timeframe, "Daily", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(timeframe, "Weekly", StringComparison.OrdinalIgnoreCase);

    public static bool LiquiditySweep15mLedgerOnly(string timeframe, string? setupModel) =>
        string.Equals(timeframe, "15m", StringComparison.OrdinalIgnoreCase) &&
        string.Equals(setupModel, nameof(SetupModelType.LiquiditySweepReversal), StringComparison.OrdinalIgnoreCase);

    public static bool IntradayBreakoutRetestLedgerOnly(string symbol, string timeframe, string? setupModel) =>
        string.Equals(setupModel, nameof(SetupModelType.BreakoutAndRetest), StringComparison.OrdinalIgnoreCase) &&
        (TimeframeIntervals.ParseLabel(timeframe) switch
        {
            Timeframe.M15 => true,
            Timeframe.H1 or Timeframe.H4 => !string.Equals(symbol, "GBP/USD", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(symbol, "EUR/USD", StringComparison.OrdinalIgnoreCase),
            _ => false
        });

    public static bool GoldSetupLedgerOnly(string symbol, string timeframe, string? setupModel) =>
        string.Equals(symbol, "XAU/USD", StringComparison.OrdinalIgnoreCase) &&
        !IsDailyOrWeekly(timeframe) &&
        (string.Equals(setupModel, nameof(SetupModelType.LiquiditySweepReversal), StringComparison.OrdinalIgnoreCase) ||
         string.Equals(setupModel, nameof(SetupModelType.BreakoutAndRetest), StringComparison.OrdinalIgnoreCase) ||
         string.Equals(setupModel, nameof(SetupModelType.TrendContinuationPullback), StringComparison.OrdinalIgnoreCase));

    // XAU/USD alerts on 1H and above are allowed throughout market hours.
    // The morning hold below applies to other short or unknown timeframes.
    // The 15m Range Boundary Rejection exception follows regular market hours.
    // XAU/USD is held back on the remaining shorter timeframes during Lagos mornings
    // (00:00-12:00 WAT, midnight to noon - i.e. 23:00 UTC the previous day through 10:59 UTC,
    // since WAT has no DST and is a fixed UTC+1). Outside that window it alerts normally. This
    // never touches qualification or the ledger - gold setups keep qualifying and logging
    // exactly as before; only the Telegram send is held. Computed via the WAT hour (not a
    // UTC-hour range) so the wrap across UTC midnight is never a source of a sign/boundary bug.
    private static bool IsPausedGoldMorning(string symbol, DateTime utc) =>
        string.Equals(symbol, "XAU/USD", StringComparison.OrdinalIgnoreCase) && (utc.Hour + 1) % 24 < 12;

    public static bool TelegramAllowed(string symbol, string timeframe, string? grade, DateTime utc, string? setupModel = null)
        => TelegramBlockReason(symbol, timeframe, grade, utc, setupModel) is null;

    public static string? TelegramBlockReason(string symbol, string timeframe, string? grade, DateTime utc, string? setupModel = null)
    {
        if (LiquiditySweep15mLedgerOnly(timeframe, setupModel)) return "15m Liquidity Sweep Reversal is ledger-only";
        if (GoldSetupLedgerOnly(symbol, timeframe, setupModel)) return "This XAU/USD strategy is ledger-only";
        if (IsGateCfdMarket(symbol) && !IsDailyOrWeekly(timeframe)) return $"Intraday MAIN {symbol} is ledger-only";
        if (TelegramPaused.Contains(symbol)) return "Telegram alerts are paused for this symbol";
        var isEth = string.Equals(symbol, "ETH/USDT", StringComparison.OrdinalIgnoreCase);
        if (isEth && timeframe is not ("Daily" or "Weekly") && setupModel != nameof(SetupModelType.RangeBoundaryRejection))
            return "Only Range Boundary Rejection can alert for ETH/USDT";
        if (IsPausedGoldMorning(symbol, utc) && timeframe is not ("15m" or "1H" or "4H" or "Daily" or "Weekly"))
            return "Gold Telegram alerts pause before noon Lagos time";
        if (timeframe == "15m")
        {
            if (string.Equals(symbol, "XAU/USD", StringComparison.OrdinalIgnoreCase))
            {
                if (setupModel != nameof(SetupModelType.RangeBoundaryRejection))
                    return "Only Range Boundary Rejection can alert on 15m gold";
            }
            else if (!isEth)
            {
                if (!FifteenMinuteAlertsAllowed.Contains(symbol)) return "This 15m timeframe is dashboard-only";
                if (IsWithheldFifteenMinuteGrade(symbol, grade)) return "This grade is withheld on 15m for this symbol - dashboard-only";
            }
        }
        // WTI (Yahoo-sourced) reuses the same Friday-22:00/Sunday-22:00 UTC closed window as an
        // approximation of its real CME Globex session - not exact (Globex has its own brief
        // daily settlement halt and slightly different weekend open), but close enough that a
        // paper-trade Telegram alert never fires while the real market is plainly shut.
        var sessionGated = SetupCatalog.Instruments.Any(i => i.Symbol == symbol &&
            i.Source is DataSource.TwelveData or DataSource.Yahoo or DataSource.GateCfd);
        return sessionGated && FxClosed(utc) ? "FX Telegram alerts pause while the market is closed" : null;
    }
}
