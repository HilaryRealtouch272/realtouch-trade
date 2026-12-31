const preferenceKey = 'rst_mobile_notification_prefs';
const strategies = [
  'RangeBoundaryRejection', 'TrendContinuationPullback', 'BreakoutAndRetest', 'LiquiditySweepReversal'
];
const timeframes = ['15m', '1H', '4H', 'Daily', 'Weekly'];
type Preferences = {kinds: string[]; symbols: string[]; strategies: string[]; timeframes: string[]};
const defaults: Preferences = {
  kinds: ['triggered', 'take-profit', 'stop-loss', 'expired'], symbols: [], strategies: [], timeframes: []
};

export function bindAppNotifications(symbols: string[]): void {
  const open = document.querySelector<HTMLButtonElement>('#appNotifications');
  const dialog = document.querySelector<HTMLDialogElement>('#notificationDialog');
  const save = document.querySelector<HTMLButtonElement>('#saveNotifications');
  const disable = document.querySelector<HTMLButtonElement>('#disableNotifications');
  const status = document.getElementById('notificationStatus');
  if (!open || !dialog || !save || !disable || !status) return;
  const base = document.baseURI;
  const inputNames = ['kinds', 'symbols', 'strategies', 'timeframes'] as const;
  const names = {kinds: 'kind', symbols: 'symbol', strategies: 'strategy', timeframes: 'timeframe'};
  let api: URL;
  let key: Uint8Array;
  let registration: ServiceWorkerRegistration;
  let subscription: PushSubscription | null = null;
  let enabled = false;

  function fill(container: string, name: string, values: string[], label: (value: string) => string): void {
    const list = document.getElementById(container);
    for (const value of values) {
      const wrapper = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.name = name;
      input.value = value;
      wrapper.append(input, label(value));
      list?.append(wrapper);
    }
  }
  fill('notificationPairs', 'symbol', symbols, symbol => symbol);
  fill('notificationTimeframes', 'timeframe', timeframes, timeframe => timeframe);
  fill('notificationStrategies', 'strategy', strategies, value => value.replace(/([a-z])([A-Z])/g, '$1 $2'));

  let prefs = defaults;
  try {
    const existing = JSON.parse(localStorage.getItem(preferenceKey) ?? 'null') as Partial<Preferences> | null;
    if (existing) {
      prefs = {...defaults};
      for (const name of inputNames) {
        const values = existing[name];
        if (Array.isArray(values)) prefs[name] = values;
      }
    }
  } catch { /* Storage is optional. */ }
  for (const name of inputNames) {
    dialog.querySelectorAll<HTMLInputElement>(`input[name="${names[name]}"]`).forEach(input => {
      input.checked = prefs[name].includes(input.value);
    });
  }
  const selected = (name: string): string[] => Array.from(
    dialog.querySelectorAll<HTMLInputElement>(`input[name="${name}"]:checked`), input => input.value
  );

  function controls(): void {
    save!.disabled = !registration || Notification.permission === 'denied';
    save!.textContent = enabled ? 'Save' : 'Enable';
    disable!.hidden = !subscription;
    disable!.disabled = !registration;
  }

  open.addEventListener('click', async () => {
    dialog.showModal();
    save.disabled = true;
    disable.disabled = true;
    const browser = navigator as Navigator & {standalone?: boolean};
    const apple = /iPad|iPhone|iPod/.test(browser.userAgent) ||
      (/Macintosh/.test(browser.userAgent) && browser.maxTouchPoints > 1);
    if (apple && !browser.standalone && !matchMedia('(display-mode: standalone)').matches) {
      status.textContent = 'On iPhone or iPad, add Realtouch to your Home Screen and open it there to enable alerts.';
      return;
    }
    if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
      status.textContent = 'This browser does not support background notifications.';
      return;
    }
    status.textContent = 'Checking device notifications…';
    try {
      const config = await fetch(new URL('notification-config.json', base), {cache: 'no-store'});
      if (!config.ok) throw new Error('Configuration unavailable');
      api = new URL((await config.json()).endpoint);
      const response = await fetch(new URL('config', api));
      if (!response.ok) throw new Error('Push service unavailable');
      const vapid = String((await response.json()).publicKey).replace(/-/g, '+').replace(/_/g, '/');
      key = Uint8Array.from(atob(vapid), character => character.charCodeAt(0));
      await navigator.serviceWorker.register(new URL('notification-worker.js', base));
      registration = await navigator.serviceWorker.ready;
      subscription = await registration.pushManager.getSubscription();
      enabled = Boolean(subscription && localStorage.getItem(preferenceKey));
      status.textContent = Notification.permission === 'denied'
        ? 'Allow notifications in your device or browser settings to enable alerts.'
        : enabled ? 'Notifications are on for this device.' : 'Notifications are off for this device.';
      controls();
    } catch {
      status.textContent = 'Notifications are temporarily unavailable.';
    }
  });

  save.addEventListener('click', async () => {
    const next: Preferences = {
      kinds: selected('kind'), symbols: selected('symbol'),
      strategies: selected('strategy'), timeframes: selected('timeframe')
    };
    if (!next.kinds.length) {
      status.textContent = 'Choose at least one event, or turn notifications off.';
      return;
    }
    save.disabled = disable.disabled = true;
    try {
      const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
      if (permission !== 'granted') {
        status.textContent = 'Allow notifications in your device or browser settings to enable alerts.';
        return;
      }
      subscription ??= await registration.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: key});
      const response = await fetch(new URL('subscription', api), {
        method: 'PUT', headers: {'content-type': 'application/json'},
        body: JSON.stringify({subscription, prefs: next})
      });
      if (!response.ok) throw new Error('Subscription rejected');
      localStorage.setItem(preferenceKey, JSON.stringify(next));
      enabled = true;
      status.textContent = 'Notification preferences saved for this device.';
    } catch {
      status.textContent = 'Could not save notifications. Please try again.';
    } finally {
      controls();
    }
  });

  disable.addEventListener('click', async () => {
    if (!subscription) return;
    save.disabled = disable.disabled = true;
    try {
      const response = await fetch(new URL('subscription', api), {
        method: 'DELETE', headers: {'content-type': 'application/json'}, body: JSON.stringify({subscription})
      });
      if (!response.ok) throw new Error('Subscription removal failed');
      await subscription.unsubscribe();
      subscription = null;
      enabled = false;
      localStorage.removeItem(preferenceKey);
      status.textContent = 'Notifications are off for this device.';
    } catch {
      status.textContent = 'Could not turn notifications off. Please try again.';
    } finally {
      controls();
    }
  });
}
