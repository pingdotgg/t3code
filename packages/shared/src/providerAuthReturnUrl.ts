import { isLoopbackHost } from "./preview.ts";

export function providerAuthReturnUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    let url = new URL(value);
    const desktop = ["t3code:", "t3code-dev:"].includes(url.protocol) && url.host === "app";
    const web =
      ["http:", "https:"].includes(url.protocol) &&
      (isLoopbackHost(url.hostname) || url.origin === "https://app.t3.codes");
    if (url.username || url.password || (!desktop && !web)) return undefined;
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
      )
        return undefined;
      url = route;
    }
    if (
      url.pathname !== "/welcome" &&
      url.pathname !== "/settings" &&
      !url.pathname.startsWith("/settings/")
    )
      return undefined;
    for (const key of Array.from(url.searchParams.keys())) {
      if (
        url.pathname === "/welcome" ||
        !["machine", "project", "checkout", "environmentId", "instanceId"].includes(key)
      ) {
        url.searchParams.delete(key);
      }
    }
    if (url.pathname !== "/welcome" || !/^#agents:[\w-]+$/u.test(url.hash)) url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

export function buildProviderAuthReturnUrl(
  href: string,
  target: { readonly environmentId: string; readonly instanceId: string },
): string | undefined {
  const base = providerAuthReturnUrl(href);
  if (!base) return undefined;
  const url = new URL(base);
  if (url.pathname === "/welcome") url.hash = `agents:${target.environmentId}`;
  if (url.pathname === "/settings/providers") url.searchParams.set("instanceId", target.instanceId);
  return providerAuthReturnUrl(url.toString());
}

export function desktopProviderAuthReturnUrl(
  value: string | undefined,
  isDevelopment: boolean,
): string | undefined {
  const destination = providerAuthReturnUrl(value);
  if (!destination) return undefined;
  const url = new URL(destination);
  if (url.protocol !== (isDevelopment ? "t3code-dev:" : "t3code:") || url.host !== "app")
    return undefined;
  return `${url.protocol}//${url.host}/#${url.pathname}${url.search}${url.hash}`;
}
