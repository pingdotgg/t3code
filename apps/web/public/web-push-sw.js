// Shows thread alerts a T3 Code server pushes over Web Push. Registered once per environment,
// each under its own scope, because a push subscription is bound to one server's key. The
// scopes match no page, so this worker never controls or intercepts the app.

const appBase = new URL("./", self.location.href);

function readMessage(event) {
  try {
    const message = event.data?.json();
    if (
      message?.version !== 1 ||
      typeof message.title !== "string" ||
      typeof message.body !== "string" ||
      typeof message.path !== "string" ||
      typeof message.tag !== "string" ||
      !message.path.startsWith("/")
    ) {
      return null;
    }
    return message;
  } catch {
    return null;
  }
}

function appWindows() {
  return self.clients.matchAll({ type: "window", includeUncontrolled: true });
}

self.addEventListener("push", (event) => {
  const message = readMessage(event);
  if (message === null) return;
  event.waitUntil(
    (async () => {
      // A focused T3 window shows the alert itself.
      const windows = await appWindows();
      if (windows.some((client) => client.focused && client.visibilityState === "visible")) return;
      await self.registration.showNotification(message.title, {
        body: message.body,
        tag: message.tag,
        renotify: true,
        icon: new URL("icon-192x192.png", appBase).href,
        badge: new URL("favicon-32x32.png", appBase).href,
        data: { path: message.path },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = event.notification.data?.path;
  if (typeof path !== "string" || !path.startsWith("/")) return;
  const url = new URL(path.slice(1), appBase).href;
  event.waitUntil(
    (async () => {
      const [existing] = await appWindows();
      if (existing === undefined) {
        await self.clients.openWindow(url);
        return;
      }
      // This worker controls no page, so the page routes itself to the thread.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage takes no target origin.
      existing.postMessage({ type: "t3:open-thread", path });
      await existing.focus();
    })(),
  );
});
