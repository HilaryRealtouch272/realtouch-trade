using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Hosting.Internal;
using Microsoft.Extensions.Logging.Abstractions;
using RealtouchSmartTrade.Api.Services;
using Xunit;

namespace RealtouchSmartTrade.Tests;

public class GateSignalPublicationTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void GateStreamIsOptInAndCanPublishWithoutTelegramDelivery(bool gateEnabled)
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
            var cake = new QualificationLogEntry("cake", "CAKE/USDT", "1H", "Short",
                "LiquiditySweepReversal", "A", 87, 1.5m, 1.6m, 1.4m, 1.3m, 1.2m,
                2m, now, now.AddHours(1), "Open", null, null, null, null);
            var file = Path.Combine(root.FullName, "feed.json");
            Assert.True(sink.Publish([cake], [], _ => null, _ => null, file, now));
            using var envelope = JsonDocument.Parse(File.ReadAllText(file));
            using var decoded = JsonDocument.Parse(Convert.FromBase64String(envelope.RootElement.GetProperty("payload").GetString()!));
            var payload = decoded.RootElement;
            Assert.Empty(payload.GetProperty("signals").EnumerateArray());
            Assert.Empty(payload.GetProperty("telegramSignals").EnumerateArray());
            Assert.Equal(gateEnabled, payload.TryGetProperty("gateSignals", out var gate));
            if (gateEnabled)
                Assert.Equal("CAKE/USDT", Assert.Single(gate.EnumerateArray()).GetProperty("symbol").GetString());
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }
}
