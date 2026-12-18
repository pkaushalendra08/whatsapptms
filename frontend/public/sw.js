/* No application responses, identities, or API data are stored by this worker. */
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.mode !== 'navigate' || event.request.method !== 'GET' ||
      url.origin !== self.location.origin || /^\/api(?:\/|$)/.test(url.pathname)) return;
  event.respondWith(fetch(event.request, { cache: 'no-store' }).catch(() => new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TMS offline</title><main><h1>You are offline</h1><p>Reconnect and reload to open TMS.</p></main></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  )));
});
self.addEventListener('push', event => {
  let body;
  try {
    const payload = event.data?.json();
    if (typeof payload?.body === 'string' && payload.body.trim()) body = payload.body;
  } catch { /* Legacy or malformed payloads still display a TMS notification. */ }
  event.waitUntil(self.registration.showNotification('TMS', {
    body: body ?? 'Open TMS to check your task updates.', icon: '/tms-192.png', tag: 'tms-task-updates',
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/tasks'));
});
