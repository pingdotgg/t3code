import type { BetterAuthPlugin } from "better-auth";

/**
 * Server half of `@better-auth/expo` 1.7.31 (MIT). React Native cannot set `Origin`, so its client
 * sends `Expo-Origin`; browsers always send their own `Origin` and cannot be confused by it.
 *
 * shortcut: no social or magic-link redirects, use the package once it is a dependency of this app
 * and either is configured.
 */
export const expo = () =>
  ({
    id: "expo",
    onRequest: async (request) => {
      const origin = request.headers.get("expo-origin");
      if (request.headers.get("origin") || !origin) return;
      const headers = new Headers(request.headers);
      headers.set("origin", origin);
      return { request: new Request(request, { headers }) };
    },
  }) satisfies BetterAuthPlugin;
