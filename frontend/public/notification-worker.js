self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  if (!event.data) return;
  const {title, body, tag} = event.data.json();
  event.waitUntil(self.registration.showNotification(title, {
    body, tag, icon: new URL('icons/app-192.png', self.registration.scope).href
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const dashboard = self.registration.scope;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    const open = windows.find(client => client.url.startsWith(dashboard));
    if (open) await open.focus();
    else await self.clients.openWindow(dashboard);
  })());
});
