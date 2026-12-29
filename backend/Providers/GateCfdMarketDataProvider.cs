using System.Globalization;
using System.Text.Json;
using RealtouchSmartTrade.Api.Models;

namespace RealtouchSmartTrade.Api.Providers;

public sealed class GateCfdMarketDataProvider(IHttpClientFactory clients) : IMarketDataProvider
{
    public const string ProviderName = "Gate CFD";
    public string Name => ProviderName;

    public async Task<IReadOnlyList<NormalizedCandle>> GetCandlesAsync(
        string canonicalSymbol, string providerSymbol, Timeframe timeframe, CancellationToken ct = default) =>
        CandleQualityChecker.Annotate(
            await FetchAsync(clients.CreateClient(), canonicalSymbol, providerSymbol, timeframe, DateTime.UtcNow, ct),
            timeframe, DateTime.UtcNow);

    internal static async Task<List<NormalizedCandle>> FetchAsync(HttpClient client, string symbol,
        string providerSymbol, Timeframe timeframe, DateTime now, CancellationToken ct = default)
    {
        var interval = timeframe switch
        {
            Timeframe.M15 => "15m",
            Timeframe.H1 => "1h",
            Timeframe.H4 => "4h",
            Timeframe.Daily => "1d",
            Timeframe.Weekly => "7d",
            _ => throw new ArgumentOutOfRangeException(nameof(timeframe))
        };
        var duration = TimeframeConfig.Duration(timeframe);
        var url = $"https://api.gateio.ws/api/v4/tradfi/symbols/{Uri.EscapeDataString(providerSymbol)}/klines?kline_type={interval}&limit=500";
        using var response = await client.GetAsync(url, ct);
        response.EnsureSuccessStatusCode();
        using var stream = await response.Content.ReadAsStreamAsync(ct);
        using var json = await JsonDocument.ParseAsync(stream, cancellationToken: ct);
        if (!json.RootElement.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object ||
            !data.TryGetProperty("list", out var list) || list.ValueKind != JsonValueKind.Array)
            throw new InvalidOperationException($"Gate CFD returned no candles for {providerSymbol}/{interval}");

        var candles = new SortedDictionary<DateTime, NormalizedCandle>();
        foreach (var row in list.EnumerateArray())
        {
            var openTime = DateTimeOffset.FromUnixTimeSeconds(row.GetProperty("t").GetInt64()).UtcDateTime;
            var closeTime = openTime + duration;
            if (openTime > now) continue;
            var open = Price(row, "o");
            var high = Price(row, "h");
            var low = Price(row, "l");
            var close = Price(row, "c");
            if (low <= 0m || low > Math.Min(open, close) || high < Math.Max(open, close))
                throw new InvalidOperationException($"Gate CFD returned invalid OHLC for {providerSymbol}/{interval}");

            var candle = new NormalizedCandle(symbol, providerSymbol, ProviderName, timeframe,
                openTime, closeTime, open, high, low, close, null, closeTime <= now, now, DataQuality.Ok);
            if (!candles.TryAdd(openTime, candle) && candles[openTime] != candle)
                throw new InvalidOperationException($"Gate CFD returned conflicting candles for {providerSymbol}/{interval}");
        }
        if (candles.Count == 0)
            throw new InvalidOperationException($"Gate CFD returned empty history for {providerSymbol}/{interval}");
        return candles.Values.ToList();
    }

    private static decimal Price(JsonElement row, string property) =>
        decimal.Parse(row.GetProperty(property).GetString()!, CultureInfo.InvariantCulture);
}
