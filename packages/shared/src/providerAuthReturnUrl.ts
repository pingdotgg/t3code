import { isLoopbackHost } from "./preview.ts";

const ALLOWED_SETTINGS_PARAMS = new Set([
  "machine",
  "project",
  "checkout",
  "environmentId",
  "instanceId",
]);

function isDesktopAppUrl(url: URL): boolean {
  return (url.protocol === "t3code:" || url.protocol === "t3code-dev:") && url.host === "app";
}

function parseProviderAuthRouteUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    const desktop = isDesktopAppUrl(url);
    const web =
      (url.protocol === "http:" || url.protocol === "https:") &&
      (isLoopbackHost(url.hostname) || url.origin === "https://app.t3.codes");
    if (!desktop && !web) return undefined;
    // Electron runs TanStack hash history (`t3code://app/#/settings/providers?...`).
    if (
      desktop &&
      url.pathname === "/" &&
      url.hash.startsWith("#/") &&
      !url.hash.startsWith("#//")
    ) {
      const route = new URL(url.hash.slice(1), `${url.protocol}//${url.host}`);
      if (
        route.protocol !== url.protocol ||
        route.host !== url.host ||
        route.username ||
        route.password
      ) {
        return undefined;
      }
      return route;
    }
    return url;
  } catch {
    return undefined;
  }
}

export function providerAuthReturnUrl(value: string | undefined): string | undefined {
  const url = parseProviderAuthRouteUrl(value);
  if (
    !url ||
    (url.pathname !== "/welcome" &&
      url.pathname !== "/settings" &&
      !url.pathname.startsWith("/settings/"))
  )
    return undefined;
  for (const key of Array.from(url.searchParams.keys())) {
    if (url.pathname === "/welcome" || !ALLOWED_SETTINGS_PARAMS.has(key)) {
      url.searchParams.delete(key);
    }
  }
  if (url.pathname !== "/welcome" || !/^#agents:[\w-]+$/u.test(url.hash)) url.hash = "";
  return url.toString();
}

export function buildProviderAuthReturnUrl(
  href: string,
  target: { readonly environmentId: string; readonly instanceId: string },
): string | undefined {
  const url = parseProviderAuthRouteUrl(href);
  if (!url) return undefined;
  if (url.pathname === "/welcome") url.hash = `agents:${target.environmentId}`;
  if (url.pathname === "/settings/providers") {
    url.searchParams.set("instanceId", target.instanceId);
  }
  return providerAuthReturnUrl(url.toString());
}

/** Validates a desktop provider auth return link and translates it to Electron's hash-route URL. */
export function desktopProviderAuthReturnUrl(
  value: string | undefined,
  isDevelopment: boolean,
): string | undefined {
  const destination = providerAuthReturnUrl(value);
  if (!destination) return undefined;
  const expectedProtocol = isDevelopment ? "t3code-dev:" : "t3code:";
  const url = new URL(destination);
  if (url.protocol !== expectedProtocol || url.host !== "app") return undefined;
  return `${url.protocol}//${url.host}/#${url.pathname}${url.search}${url.hash}`;
}
