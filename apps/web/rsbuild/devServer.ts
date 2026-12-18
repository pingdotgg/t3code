// oxlint-disable effecttsgo/node-builtin-import -- Rsbuild's dev server runs before an Effect runtime exists.
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import type { RequestHandler, RsbuildConfig } from "@rsbuild/core";
import { decodeProviderPluginSelection } from "@t3tools/plugin-api/release";
import { decodeUiPluginSelection } from "@t3tools/plugin-api/ui-release";
import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";
import compression from "compression";

import { desktopFrontendMiddleware } from "./desktopFrontend";
import { thirdPartyLicensesMiddleware } from "./licenses";
import { configuredWsUrl } from "./publicEnv";

function devProxyTarget(): string | undefined {
  const port = Number(process.env.T3CODE_PORT?.trim());
  if (Number.isInteger(port) && port > 0) {
    // Numeric: a `localhost` target can reach another account's listener on the other family.
    const normalized = process.env.T3CODE_HOST?.trim().replace(/^\[|\]$/gu, "");
    // A `::` wildcard can be IPv6-only (bindv6only), but it always answers on ::1.
    const loopback = normalized === "::1" || normalized === "::" ? "[::1]" : "127.0.0.1";
    return `http://${loopback}:${port}/`;
  }

  // dev:desktop connects directly to the backend; derive its target from the explicit WebSocket URL.
  if (!configuredWsUrl) return undefined;
  try {
    const url = new URL(configuredWsUrl);
    if (url.protocol === "wss:") url.protocol = "https:";
    else if (url.protocol === "ws:") url.protocol = "http:";
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

export function devServerConfig(root: string): Pick<RsbuildConfig, "dev" | "server"> {
  const target = devProxyTarget();
  // A previous opt-in build may have left staged remotes in public/.
  const providers = process.env.T3CODE_PROVIDER_PLUGINS?.trim();
  const ui = process.env.T3CODE_UI_PLUGINS?.trim();
  const providerPlugins = providers
    ? decodeProviderPluginSelection(JSON.parse(providers)).plugins
    : [];
  const uiPlugins = ui ? decodeUiPluginSelection(JSON.parse(ui)).plugins : [];
  const unselectedDirectories = (
    plugins: typeof providerPlugins | typeof uiPlugins,
    names: string[],
  ) =>
    names
      .map((name) => `federation/${name}`)
      .filter(
        (directory) =>
          !plugins.some(
            ({ enabled, release }) =>
              enabled && release.artifacts.web.entry.startsWith(`/${directory}/`),
          ),
      );
  const unselected = [
    ...unselectedDirectories(providerPlugins, ["grok", "fixture", "installed"]),
    ...unselectedDirectories(uiPlugins, ["composer-layout", "draft-action"]),
  ];
  // Allow Tailnet hosts for sharing; Tailscale-controlled DNS prevents attacker rebinding.
  const allowedHosts = [
    ".ts.net",
    ...(process.env.T3CODE_DEV_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  ];
  return {
    dev: {
      // Its endpoint takes POSTs, which the desktop's frontend proxy refuses.
      lazyCompilation: false,
      // Without a runner there is no announced URL; the client's direct fallback covers that.
      client: process.env.VITE_DEV_SERVER_URL?.trim()
        ? { webSocketUrlResolver: NodePath.join(import.meta.dirname, "hmrSocketUrl.ts") }
        : {},
    },
    server: {
      publicDir: { ignore: unselected },
      // The dev runner names the address its announced URL uses; a HOST from .env must not move
      // the bind elsewhere, where another account could serve that URL. Numeric, so the dev
      // server and the announced URL name the same socket.
      host: process.env.T3CODE_DEV_WEB_HOST?.trim() || process.env.HOST?.trim() || "127.0.0.1",
      port: Number(process.env.PORT ?? 5733),
      strictPort: true,
      allowedHosts,
      // The middleware below owns brotli; Rsbuild's built-in is gzip-only.
      compress: false,
      ...(target
        ? {
            // Share prefixes with the backend catch-all so the proxy and 404 lists cannot drift.
            proxy: Object.fromEntries(
              DEV_PROXIED_PATH_PREFIXES.filter(
                (prefix) =>
                  prefix !== "/federation/installed" || unselected.includes("federation/installed"),
              ).map((prefix) => [
                prefix,
                {
                  target,
                  // Keep the client's Host: OAuth metadata, cookie Origin checks and DPoP proofs
                  // all compare against the URL the client used.
                  changeOrigin: false,
                  ...(prefix === "/ws" || prefix === "/api" ? { ws: true } : {}),
                },
              ]),
            ),
          }
        : {}),
      setup: ({ action, server }) => {
        if (action !== "dev") return;
        server.middlewares.use(
          // Brotli quality 5 encodes in hundreds of ms; default quality 11 would replace
          // transfer stalls with encode stalls.
          compression({
            brotli: { params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: 5 } },
          }) as RequestHandler,
        );
        server.middlewares.use(desktopFrontendMiddleware(root, (message) => console.info(message)));
        server.middlewares.use(thirdPartyLicensesMiddleware());
      },
    },
  };
}
