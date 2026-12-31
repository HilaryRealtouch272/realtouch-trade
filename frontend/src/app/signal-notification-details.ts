interface SignalNotification {
  title: string;
  body: string;
  details?: {
    direction?: string;
    strategy?: string;
    at?: number;
    eventPrice?: number;
    levels?: { label: string; value: number }[];
  };
}

const notificationHash = '#signal-notification=';

export function bindSignalNotificationDetails(): void {
  const dialog = document.createElement('dialog');
  dialog.className = 'install-dialog signal-notification-dialog';
  dialog.setAttribute('aria-labelledby', 'signalNotificationTitle');
  dialog.innerHTML = `
    <h2 id="signalNotificationTitle"></h2>
    <p class="signal-notification-summary"></p>
    <dl class="signal-notification-prices"></dl>
    <form method="dialog"><button class="btn" type="submit" autofocus>Done</button></form>
  `;
  document.body.append(dialog);
  const title = dialog.querySelector('h2')!;
  const summary = dialog.querySelector('p')!;
  const prices = dialog.querySelector('dl')!;

  const show = (signal: SignalNotification) => {
    if (!signal || typeof signal.title !== 'string' || typeof signal.body !== 'string') return false;
    title.textContent = signal.title;
    prices.replaceChildren();
    const details = signal.details;
    const time = details?.at != null && Number.isFinite(details.at) ? new Date(details.at) : undefined;
    const context = [details?.direction, details?.strategy, time?.toLocaleString()].filter(Boolean);
    summary.textContent = context.length ? context.join(' · ') : signal.body;

    const addPrice = (label: string, value: number) => {
      const pair = document.createElement('div');
      const name = document.createElement('dt');
      const amount = document.createElement('dd');
      name.textContent = label;
      amount.textContent = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 9 }).format(value);
      pair.append(name, amount);
      prices.append(pair);
    };
    if (typeof details?.eventPrice === 'number' && Number.isFinite(details.eventPrice)) {
      addPrice('Alert price', details.eventPrice);
    }
    if (Array.isArray(details?.levels)) {
      for (const level of details.levels) {
        if (level && typeof level.label === 'string' && Number.isFinite(level.value)) addPrice(level.label, level.value);
      }
    }
    prices.hidden = !prices.childElementCount;
    if (!dialog.open) dialog.showModal();
    return true;
  };

  navigator.serviceWorker?.addEventListener('message', event => {
    if (event.data?.type === 'realtouch-signal' && show(event.data.signal)) {
      event.ports[0]?.postMessage('opened');
    }
  });
  if (location.hash.startsWith(notificationHash)) {
    try {
      show(JSON.parse(decodeURIComponent(location.hash.slice(notificationHash.length))));
    } catch { /* A malformed link should still open the dashboard. */ }
    const url = new URL(location.href);
    url.searchParams.delete('notification-open');
    url.hash = '';
    history.replaceState(history.state, '', url);
  }
}
