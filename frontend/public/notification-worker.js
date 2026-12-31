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
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    const open = windows.find(client => client.url.startsWith(dashboard));
    if (open) {
      try {
        await open.focus();
        open.postMessage({type: 'realtouch-signal', signal});
        return;
      } catch { /* The dashboard may have closed while the notification was tapped. */ }
    }
    const url = new URL(dashboard);
    url.hash = 'signal-notification=' + encodeURIComponent(JSON.stringify(signal));
    await self.clients.openWindow(url.href);
  })());
});
