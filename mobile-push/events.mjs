export const kinds = ['pending', 'triggered', 'take-profit', 'stop-loss', 'expired'];
export const timeframes = ['15m', '1H', '4H', 'Daily', 'Weekly'];

function plannedLevels(row) {
  return [
    ['Entry', row.preferredEntry ?? row.entry],
    ['SL', row.stop],
    ['TP1', row.tp1],
    ['TP2', row.tp2],
    ['TP3', row.tp3]
  ].filter(([, value]) => Number.isFinite(value) && value > 0)
    .map(([label, value]) => ({label, value: Number(value.toPrecision(9))}));
}

export function signalEvents(snapshot, ledger) {
  const output = [];
  const append = (row, id, kind, label, time, detail) => {
    const at = Date.parse(time);
    const strategy = row.setupModel;
    const timeframe = row.analysisTimeframe ?? row.timeframe;
    if (!id || !row.symbol || !strategy || !timeframe || !Number.isFinite(at)) return;
    const strategyName = strategy.replace(/([a-z])([A-Z])/g, '$1 $2');
    const levels = plannedLevels(row);
    const bodyParts = kind === 'pending'
      ? [levels.map(({label, value}) => `${label} ${value}`).join(' · '), row.direction, strategyName]
      : [strategyName, row.direction, detail];
    output.push({
      id: [id, label].join(':'), kind, at,
      title: [row.symbol, timeframe, label].join(' · '),
      body: bodyParts.filter(value => value != null && value !== '').join(' · '),
      details: {strategy: strategyName, direction: row.direction, at, levels, eventPrice: detail},
      symbol: row.symbol, timeframe, strategy
    });
  };
  for (const {success, signal} of snapshot.results) {
    if (!success || !signal || !['A+', 'A', 'B'].includes(signal.grade)) continue;
    const id = signal.sourceSetupId ?? signal.signalId;
    if (signal.status === 'Expired') {
      append(signal, id, 'expired', 'Expired', signal.expiryUtc);
    } else if (signal.triggered === false && ['Watchlist', 'Armed'].includes(signal.status) &&
        Date.parse(signal.expiryUtc) > Date.parse(snapshot.generatedAtUtc)) {
      append(signal, id, 'pending', 'Pending', signal.detectedAtUtc);
    }
  }
  for (const row of ledger) {
    append(row, row.id, 'triggered', 'Triggered', row.entryTimeUtc ?? row.qualifiedAtUtc, row.entry);
    for (const name of ['tp1', 'tp2', 'tp3']) {
      append(row, row.id, 'take-profit', name.toUpperCase(), row[name + 'HitAtUtc'], row[name]);
    }
    append(row, row.id, 'stop-loss', 'Stop Loss', row.stopHitAtUtc, row.finalStop ?? row.stop);
    if (row.status === 'Expired') {
      append(row, row.id, 'expired', 'Expired', row.closedAtUtc);
    }
  }
  return output.sort((a, b) => a.at - b.at);
}

export function matches(event, prefs) {
  return prefs.kinds.includes(event.kind) &&
    (!prefs.symbols.length || prefs.symbols.includes(event.symbol)) &&
    (!prefs.strategies.length || prefs.strategies.includes(event.strategy)) &&
    (!prefs.timeframes?.length || prefs.timeframes.includes(event.timeframe));
}

export function validSubscription(subscription) {
  try {
    const url = new URL(subscription.endpoint);
    const knownHost = ['fcm.googleapis.com', 'updates.push.services.mozilla.com',
      'push.services.mozilla.com', 'web.push.apple.com'].includes(url.hostname) ||
      url.hostname.endsWith('.push.apple.com');
    return knownHost && url.protocol === 'https:' && !url.port &&
      !url.username && !url.password && !url.hash && url.pathname !== '/' &&
      /^[A-Za-z0-9_-]{87}$/.test(subscription.keys?.p256dh) &&
      /^[A-Za-z0-9_-]{22}$/.test(subscription.keys?.auth);
  } catch {
    return false;
  }
}
