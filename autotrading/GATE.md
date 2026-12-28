# Gate integration

Gate uses a separate worker, configuration and SQLite journal. It does not share
orders or state with the MetaTrader worker. The scanner only publishes a Gate
stream when its existing signed-feed publication is enabled and
`AutoTrading__GateEnabled=true` is set on the scanner process.

## Account check

Load `GATE_API_KEY` and `GATE_API_SECRET` into the Gate worker's process
environment through the server's credential store. The environment also needs
`REALTOUCH_FEED_KEY` for the signed scanner feed. Keep these values outside
source control and command history. On the existing AWS trading server the
public outbound address was verified as `44.192.40.202`.

Run `python gate_worker.py --check` under the account that will run the worker.
This reads the real Futures account and CFD assets endpoints. It verifies
read access. It cannot verify placement permissions or broker order behavior.

## Preview

Create a separate Gate JSON configuration on the server. This example disables
submissions and leaves position sizes unset.

```json
{
  "executeLive": false,
  "acceptSignalsFromUtc": "2027-01-01T00:00:00Z",
  "maxEntryDriftBps": 20,
  "cfdSymbolSuffix": "",
  "markets": {}
}
```

Set the activation time to the intended UTC start time. Set explicit sizes
in `markets`, keyed by scanner symbol. A Futures market uses a `size` in Gate
contracts. A CFD market uses a `size` and a `sizeStep` in Gate's order volume
units. Set `sizePolicy` to `minimum_or_fixed` for a fixed requested order
size with the venue minimum as a fallback. Under that policy CFD size is in
lots, Futures size is in contracts, and the strategy risk multiplier does
not reduce the fixed order size. Use an empty CFD suffix for ECN and `.s` for Zero-Fee if the symbols on
the account use that suffix. The example drift value is a placeholder.

Run `python gate_worker.py --config PATH --preview` to inspect a fresh signed
snapshot. MAIN uses a single TP2 order, and VTB orders with a fixed target use
that target. Futures uses an IOC limit with attached stop and target. CFD uses
a market order with attached stop and target. Its preflight quote check is
not an exchange-enforced fill price limit.

## Live scope

The submission path runs one snapshot per invocation. A separate explicit
`executeLive` setting and `--execute` are required. The journal reserves each
signal before submitting. Uncertain submissions block that symbol until an
operator reconciles them against Gate. An order acknowledgment is not a fill.

Before scheduling live execution, verify the assigned sizes, account permissions
and attached order protection. `gate_beta.py` reports confirmed Futures fills
and CFD position activity for the Gate account to Beta, using a separate
receipt database and a seven-day maximum lookback. It includes manual Gate
activity on the account. Automated position expiry,
MAIN partial exits, and the targetless VTB SPX channel exit are not implemented
by this worker. The signed Gate stream excludes VTB SPX. No Gate deployment
or credentials are part of this repository change.
