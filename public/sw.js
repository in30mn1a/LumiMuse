self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  const show = async () => {
    let payload = {
      title: 'LumiMuse',
      body: '有角色发来了一条主动关心消息',
      icon: '/icons/icon-192x192.png',
      tag: 'lumimuse-proactive',
      data: { url: '/' },
    };

    if (event.data) {
      try {
        const parsed = event.data.json();
        if (parsed && typeof parsed === 'object') {
          payload = { ...payload, ...parsed };
        }
      } catch {
        const text = event.data.text();
        if (text) payload.body = text;
      }
    }

    await self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: payload.icon || '/icons/icon-192x192.png',
      tag: payload.tag || 'lumimuse-proactive',
      data: payload.data || { url: '/' },
    });
  };

  event.waitUntil(show());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = typeof data.url === 'string' && data.url ? data.url : '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.focus();
          if (data.characterId && data.conversationId) {
            client.postMessage({
              type: 'OPEN_CONVERSATION',
              characterId: data.characterId,
              conversationId: data.conversationId,
              messageId: data.messageId || null,
            });
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    }),
  );
});
