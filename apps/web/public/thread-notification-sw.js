const ACTIVATE_MESSAGE_TYPE = "t3:thread-notification-activate";

function isSafeAppUrl(value) {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.startsWith("/\\")
  ) {
    return false;
  }
  try {
    return new URL(value, self.location.origin).origin === self.location.origin;
  } catch {
    return false;
  }
}

function isSameOriginClient(client) {
  if (!client || typeof client.url !== "string") return false;
  try {
    return new URL(client.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data =
    event.notification &&
    typeof event.notification.data === "object" &&
    event.notification.data !== null
      ? event.notification.data
      : null;
  const environmentId =
    typeof data?.environmentId === "string" && data.environmentId.trim().length > 0
      ? data.environmentId.trim()
      : null;
  const threadId =
    typeof data?.threadId === "string" && data.threadId.trim().length > 0
      ? data.threadId.trim()
      : null;
  const targetUrl = isSafeAppUrl(data?.url) ? data.url : null;

  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const sameOrigin = clients.filter(isSameOriginClient);
      const targetClient = sameOrigin.find((client) => client.focused) ?? sameOrigin[0];
      if (targetClient) {
        if (typeof targetClient.focus === "function") {
          await Promise.resolve(targetClient.focus()).catch(() => undefined);
        }
        if (environmentId && threadId) {
          const message = { type: ACTIVATE_MESSAGE_TYPE, environmentId, threadId };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Service Worker Client.postMessage takes StructuredSerializeOptions, not targetOrigin.
          targetClient.postMessage(message);
        }
        return;
      }
      if (targetUrl !== null && typeof self.clients.openWindow === "function") {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});
