self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  if (!event.data) return;
  const {title, body, tag, details} = event.data.json();
  event.waitUntil(self.registration.showNotification(title, {
    body, tag, data: details, icon: new URL('icons/app-192.png', self.registration.scope).href
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const dashboard = self.registration.scope;
  const {title, body, data: details} = event.notification;
  const signal = {title, body, details};
  const url = new URL(dashboard);
  url.hash = 'signal-notification=' + encodeURIComponent(JSON.stringify(signal));
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    const open = windows.find(client => client.url.startsWith(dashboard));
    if (open) {
      try {
        await open.focus();
        if (await openSignalCard(open, signal)) return;
        // A tab opened before this release may not handle notification messages.
        // A distinct URL forces it to load the current app rather than only changing its hash.
        url.searchParams.set('notification-open', String(Date.now()));
        const refreshed = await open.navigate(url.href);
        if (refreshed) {
          await refreshed.focus();
          return;
        }
      } catch { /* The dashboard may have closed while the notification was tapped. */ }
    }
    await self.clients.openWindow(url.href);
  })());
});

function openSignalCard(client, signal) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = opened => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(opened);
    };
    const timeout = setTimeout(() => finish(false), 1200);
    channel.port1.onmessage = event => finish(event.data === 'opened');
    try {
      client.postMessage({type: 'realtouch-signal', signal}, [channel.port2]);
    } catch {
      channel.port2.close();
      finish(false);
    }
  });
}
