using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Hosting.Internal;
using Microsoft.Extensions.Logging.Abstractions;
using RealtouchSmartTrade.Api.Providers;
using RealtouchSmartTrade.Api.Services;
using Xunit;

namespace RealtouchSmartTrade.Tests;

public class GateSignalPublicationTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void GateStreamRequiresDeliveredTelegramEntryAndExcludesMonitoredMarkets(bool gateEnabled)
    {
        var root = Directory.CreateTempSubdirectory();
        try
        {
            var now = new DateTime(2026, 12, 28, 14, 0, 0, DateTimeKind.Utc);
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["AutoTrading:Enabled"] = "true",
                ["AutoTrading:GateEnabled"] = gateEnabled.ToString(),
                ["AutoTrading:FeedSigningKey"] = new string('g', 32)
            }).Build();
            var sink = new AutoTradingSignalSink(config, NullLogger<AutoTradingSignalSink>.Instance,
                new HostingEnvironment { ContentRootPath = root.FullName });
            var eth = new QualificationLogEntry("eth", "ETH/USDT", "15m", "Short",
                "RangeBoundaryRejection", "A+", 96, 1500m, 1520m, 1490m, 1480m, 1470m,
                2m, now, now.AddHours(1), "Open", null, null, null, null,
                EntryNotificationId: "eth-alert");
            var file = Path.Combine(root.FullName, "feed.json");
            var noAlert = eth with { Id = "ledger-only-eth", EntryNotificationId = null };
            var blockedEth = eth with { Id = "blocked-eth", SetupModel = "LiquiditySweepReversal" };
            var gbpSweep = blockedEth with { Id = "gbp-sweep", Symbol = "GBP/USD", EntryNotificationId = "gbp-alert" };
            var queued = eth with { Id = "queued-eth", EntryNotificationId = "queued" };
            var future = eth with { Id = "future-eth", EntryNotificationId = "future" };
            var silver = eth with { Id = "silver-test", Symbol = "XAG/USD", DataProvider = GateCfdMarketDataProvider.ProviderName };
            var higherTimeframe = new[] { "BRENT/USD", "XAG/USD", "WTI/USD", "SPX/USD", "XAU/USD" }
                .SelectMany(symbol => new[] { "Daily", "Weekly" }.SelectMany(timeframe =>
                    new[] { "LiquiditySweepReversal", "BreakoutAndRetest", "TrendContinuationPullback", "RangeBoundaryRejection" }
                        .Select(model => silver with
                        {
                            Id = $"{symbol}:{timeframe}:{model}", Symbol = symbol, Timeframe = timeframe, SetupModel = model,
                            DataProvider = symbol == "XAU/USD" ? eth.DataProvider : silver.DataProvider
                        })))
                .ToArray();
            var vtb = new VtbSignalService.VtbLogEntry("bitcoin", "BTC/USDT", "Long", now.AddDays(-1),
                90000m, 89000m, 92000m, 1000m, "Open", null, null, null, null, 1m, ConfirmedAtUtc: now);
            var brent = vtb with { Id = "brent-test", Symbol = "BRENT/USD", PriceSource = GateCfdMarketDataProvider.ProviderName };
            var wti = vtb with { Id = "wti-demo", Symbol = "WTI/USD", PriceSource = "Exness" };
            TelegramDeliveryReceipt? Receipt(string? id) => id switch
            {
                "queued" => new(id, "Queued", now),
                "future" => new(id, "Delivered", now, DeliveredAtUtc: now.AddSeconds(1)),
                null => null,
                _ => new(id, "Delivered", now, DeliveredAtUtc: now)
            };
            Assert.True(sink.Publish([eth, noAlert, blockedEth, gbpSweep, queued, future, silver, .. higherTimeframe], [vtb, brent, wti],
                Receipt, Receipt, file, now));
            using var envelope = JsonDocument.Parse(File.ReadAllText(file));
            using var decoded = JsonDocument.Parse(Convert.FromBase64String(envelope.RootElement.GetProperty("payload").GetString()!));
            var payload = decoded.RootElement;
            Assert.Empty(payload.GetProperty("signals").EnumerateArray());
            Assert.Empty(payload.GetProperty("telegramSignals").EnumerateArray());
            Assert.Equal(gateEnabled, payload.TryGetProperty("gateSignals", out var gate));
            if (gateEnabled)
            {
                var intents = gate.EnumerateArray().ToArray();
                var expectedIds = higherTimeframe.Select(e => "main:" + e.Id).Concat(["main:eth", "vtb:bitcoin"]).Order();
                Assert.Equal(expectedIds, intents.Select(i => i.GetProperty("id").GetString()).Order());
                foreach (var entry in higherTimeframe)
                {
                    var intent = Assert.Single(intents, i => i.GetProperty("id").GetString() == "main:" + entry.Id);
                    Assert.Equal(entry.Timeframe, intent.GetProperty("timeframe").GetString());
                    var minimum = intent.GetProperty("minimumRewardRisk");
                    if (entry.SetupModel == "LiquiditySweepReversal")
                        Assert.Equal(1.5m, minimum.GetDecimal());
                    else
                        Assert.Equal(JsonValueKind.Null, minimum.ValueKind);
                }
                Assert.All(intents, intent => Assert.Equal(now, intent.GetProperty("telegramDeliveredAtUtc").GetDateTime()));
            }
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }
}
