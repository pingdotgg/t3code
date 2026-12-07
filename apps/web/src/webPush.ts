import type { EnvironmentId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";

const SERVICE_WORKER_URL = `${import.meta.env.BASE_URL}web-push-sw.js`;

/** Each environment pushes with its own key, so each gets a registration of its own. */
const scopeFor = (environmentId: EnvironmentId) =>
  new URL(
    `${import.meta.env.BASE_URL}web-push/${encodeURIComponent(environmentId)}/`,
    window.location.origin,
  ).href;

export type WebPushSupport = "supported" | "unsupported" | "denied";

export function webPushSupport(): WebPushSupport {
  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    // The desktop app shows native notifications while it runs and has no push service.
    window.desktopBridge !== undefined ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    typeof Notification === "undefined"
  ) {
    return "unsupported";
  }
  return Notification.permission === "denied" ? "denied" : "supported";
}

const decodeBase64Url = (value: string) => {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (char) =>
    char.charCodeAt(0),
  );
};

const encodeBase64Url = (value: ArrayBuffer | null) => {
  if (value === null) throw new Error("The browser returned a push subscription without keys.");
  let binary = "";
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
};

const sameKey = (left: ArrayBuffer | null, right: Uint8Array) =>
  left !== null &&
  left.byteLength === right.byteLength &&
  new Uint8Array(left).every((byte, index) => byte === right[index]);

/** This browser's push endpoint for an environment, if it has one. */
export async function currentPushEndpoint(environmentId: EnvironmentId): Promise<string | null> {
  if (webPushSupport() === "unsupported") return null;
  const registration = await navigator.serviceWorker.getRegistration(scopeFor(environmentId));
  const subscription = await registration?.pushManager.getSubscription();
  return subscription?.endpoint ?? null;
}

/** Asks for permission when needed and subscribes this browser with the server's key. */
export async function subscribeThisDevice(environmentId: EnvironmentId, publicKey: string) {
  if ((await Notification.requestPermission()) !== "granted") return null;
  const registration = await navigator.serviceWorker.register(SERVICE_WORKER_URL, {
    scope: scopeFor(environmentId),
  });
  const key = decodeBase64Url(publicKey);
  const existing = await registration.pushManager.getSubscription();
  // A server whose key changed cannot push to the old subscription.
  if (existing !== null && !sameKey(existing.options.applicationServerKey, key)) {
    await existing.unsubscribe();
  }
  const subscription =
    existing !== null && sameKey(existing.options.applicationServerKey, key)
      ? existing
      : await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        });
  return {
    endpoint: subscription.endpoint,
    keys: {
      p256dh: encodeBase64Url(subscription.getKey("p256dh")),
      auth: encodeBase64Url(subscription.getKey("auth")),
    },
  };
}

/** Drops this browser's subscription for an environment; returns the endpoint it had. */
export async function unsubscribeThisDevice(environmentId: EnvironmentId) {
  const registration = await navigator.serviceWorker.getRegistration(scopeFor(environmentId));
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return null;
  await subscription.unsubscribe();
  return subscription.endpoint;
}

/** Names this device in a server's subscription list. */
export function deviceLabel(): string {
  const agent = navigator.userAgent;
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /Firefox\//.test(agent)
      ? "Firefox"
      : /Chrome\//.test(agent)
        ? "Chrome"
        : /Safari\//.test(agent)
          ? "Safari"
          : "Browser";
  const platform = /Android/.test(agent)
    ? "Android"
    : /iPhone|iPad/.test(agent)
      ? "iOS"
      : /Mac OS X/.test(agent)
        ? "macOS"
        : /Windows/.test(agent)
          ? "Windows"
          : /Linux/.test(agent)
            ? "Linux"
            : null;
  return platform === null ? browser : `${browser} on ${platform}`;
}

/**
 * The app address a push's path names, under the app's base like the service worker's
 * `new URL(path.slice(1), appBase)`, so a click reaches the same page either way.
 */
function webPushTargetHref(path: string, base = import.meta.env.BASE_URL): string {
  const url = new URL(path.slice(1), new URL(base, window.location.origin));
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Opens the thread a clicked push names; the worker posts it because it controls no page. */
export function startWebPushNavigation(router: AnyRouter): () => void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return () => {};
  const onMessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (
      typeof data !== "object" ||
      data === null ||
      !("type" in data) ||
      data.type !== "t3:open-thread" ||
      !("path" in data) ||
      typeof data.path !== "string" ||
      !data.path.startsWith("/")
    ) {
      return;
    }
    void router.navigate({ href: webPushTargetHref(data.path) });
  };
  navigator.serviceWorker.addEventListener("message", onMessage);
  return () => navigator.serviceWorker.removeEventListener("message", onMessage);
}
