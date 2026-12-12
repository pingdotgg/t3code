// @effect-diagnostics nodeBuiltinImport:off - undici must be loaded with require; see requireUndici.
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import type * as Undici from "undici";

import { GH_PROCESS_CONCURRENCY } from "./GitHubCredentials.ts";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);

/** An authority without `:port`, checked before `URL` drops a default port such as `:80`. */
const PORTLESS_AUTHORITY = /^[a-z][\w+.-]*:\/\/(?:[^@/?#]*@)?(?:\[[^\]]*\]|[^:/?#]*)(?:[/?#]|$)/iu;

/**
 * git's `http.<url>.proxy` value as the URL undici dials, or null when undici cannot. git reads a
 * bare `host:port` as HTTP, `socks://` as SOCKS4, and leaves a missing port to libcurl's 1080
 * (443 for an HTTPS proxy). `socks5h` (DNS at the proxy) is what undici's SOCKS5 agent always does.
 */
export function proxyUrl(configured: string): URL | null {
  const withScheme = configured.includes("://") ? configured : `http://${configured}`;
  try {
    const url = new URL(withScheme.replace(/^socks5h:/iu, "socks5:"));
    if (!["http:", "https:", "socks5:"].includes(url.protocol)) return null;
    if (url.protocol !== "https:" && PORTLESS_AUTHORITY.test(withScheme)) url.port = "1080";
    return url;
  } catch {
    return null;
  }
}

/** Whether `host`, an IP literal, is in the `address/bits` subnet curl 7.86+ accepts in NO_PROXY. */
function inSubnet(host: string, entry: string): boolean {
  const [network = "", bits = ""] = entry.split("/");
  const family = NodeNet.isIP(network);
  if (family === 0 || family !== NodeNet.isIP(host) || !/^\d+$/u.test(bits)) return false;
  const type = family === 6 ? "ipv6" : "ipv4";
  const subnet = new NodeNet.BlockList();
  try {
    subnet.addSubnet(network, Number(bits), type);
  } catch {
    return false;
  }
  return subnet.check(host, type);
}

/**
 * Whether curl's NO_PROXY list, which git applies on top of `http.proxy`, sends `hostname` direct:
 * `*` matches every host, an IP matches an equal address or a CIDR entry, and a name matches itself
 * and its subdomains (leading and trailing `.` are ignored).
 */
export function bypassesProxy(noProxy: string, hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "")
    .toLowerCase();
  const isIp = NodeNet.isIP(host) !== 0;
  return noProxy
    .split(/[\s,]+/u)
    .map((entry) => entry.replace(/^\.|\.$/gu, "").toLowerCase())
    .some((entry) => {
      if (entry === "*") return true;
      if (isIp) {
        const bits = NodeNet.isIP(entry) === 6 ? 128 : 32;
        return inSubnet(host, entry.includes("/") ? entry : `${entry}/${bits}`);
      }
      return entry !== "" && !entry.includes("/") && (host === entry || host.endsWith(`.${entry}`));
    });
}

// git applies NO_PROXY and then no_proxy, so the lowercase variable wins when both are set.
const NoProxyConfig = Config.String("no_proxy").pipe(
  Config.orElse(() => Config.String("NO_PROXY")),
  Config.withDefault(""),
);

/**
 * Requests take the proxy git is configured to use for their origin. A GitHub Enterprise host that
 * is only reachable through a proxy is otherwise unreachable here while `git` and `gh` reach it.
 */
const withGitProxy = Effect.fn("GitHubHttpClient.withGitProxy")(function* (
  client: HttpClient.HttpClient,
) {
  const host = yield* SourceControlHost.SourceControlHost;
  const cwd = yield* HostProcess.WorkingDirectory;
  const noProxy = yield* Effect.suspend(() => NoProxyConfig).pipe(Effect.orDie);
  const agents = new Map<
    string,
    { readonly agent: Undici.Dispatcher; readonly fetch: typeof fetch }
  >();
  yield* Effect.addFinalizer(() =>
    Effect.promise(() =>
      Promise.allSettled([...agents.values()].map(({ agent }) => agent.close())),
    ),
  );

  // A dispatcher only works with the fetch of the undici copy that made it, not Node's built-in one.
  const fetchThrough = (url: URL) => {
    const existing = agents.get(url.href);
    if (existing !== undefined) return existing.fetch;
    const undici = requireUndici("undici") as typeof Undici;
    // h2 through the tunnel would bring back the idle-timeout crash outboundHttp.ts avoids. The
    // proxy's own client ignores allowH2, so an HTTPS proxy needs the HTTP/1.1 pool too.
    const agent =
      url.protocol === "socks5:"
        ? new undici.Socks5ProxyAgent(url)
        : new undici.ProxyAgent({
            uri: url.href,
            allowH2: false,
            clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
          });
    const proxied = ((input: Undici.RequestInfo, init?: Undici.RequestInit) =>
      undici.fetch(input, { ...init, dispatcher: agent })) as unknown as typeof fetch;
    agents.set(url.href, { agent, fetch: proxied });
    return proxied;
  };

  // `git config --get-urlmatch` falls back to plain `http.proxy` and exits 1 when nothing is set.
  const proxies = yield* Cache.makeWith(
    Effect.fn("GitHubHttpClient.proxy")(function* (origin: string) {
      if (bypassesProxy(noProxy, new URL(origin).hostname)) return null;
      const configured = yield* host.process
        .run({
          operation: "GitHubHttpClient.proxy",
          command: "git",
          args: ["config", "--get-urlmatch", "http.proxy", origin],
          cwd,
          timeoutMs: 10_000,
        })
        .pipe(
          Effect.map((output) => output.stdout.trim()),
          Effect.orElseSucceed(() => ""),
        );
      if (configured === "") return null;
      const url = proxyUrl(configured);
      if (url === null) {
        yield* Effect.logWarning("Ignoring a git http.proxy that GitHub requests cannot use.", {
          origin,
        });
        return null;
      }
      return fetchThrough(url);
    }),
    { capacity: 64, timeToLive: () => Duration.minutes(5) },
  );

  return HttpClient.transform(client, (effect, request) =>
    Cache.get(proxies, new URL(request.url).origin).pipe(
      Effect.flatMap((proxied) =>
        proxied === null ? effect : Effect.provideService(effect, FetchHttpClient.Fetch, proxied),
      ),
    ),
  );
});

export const layer = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const fallback = yield* HttpClient.HttpClient;
    const host = yield* SourceControlHost.SourceControlHost;
    const cwd = yield* HostProcess.WorkingDirectory;
    const socketPath = yield* host.process
      .run({
        operation: "GitHubHttpClient.config",
        command: "gh",
        args: ["config", "get", "http_unix_socket"],
        cwd,
        env: { GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
        timeoutMs: 10_000,
        concurrency: GH_PROCESS_CONCURRENCY,
      })
      .pipe(
        Effect.map((output) => output.stdout.trim()),
        Effect.orElseSucceed(() => ""),
      );
    if (socketPath === "") return yield* withGitProxy(fallback);

    const agent = yield* NodeHttpClient.makeAgent({ socketPath, keepAlive: false });
    const client = yield* NodeHttpClient.makeNodeHttp.pipe(
      Effect.provideService(NodeHttpClient.HttpAgent, agent),
    );
    return HttpClient.make((initialRequest, initialUrl) =>
      Effect.gen(function* () {
        let request = initialRequest;
        let originalUrl = initialUrl;
        for (let redirects = 0; ; redirects++) {
          const url = new URL(originalUrl);
          // gh sends plain HTTP over the socket while preserving the API authority.
          url.protocol = "http:";
          const response = yield* client.execute(
            request.pipe(
              HttpClientRequest.setUrl(url),
              HttpClientRequest.setHeader("host", originalUrl.host),
            ),
          );
          const location = response.headers.location;
          if (
            ![301, 302, 303, 307, 308].includes(response.status) ||
            !location ||
            redirects >= 10
          ) {
            return response;
          }
          const destination = new URL(location, originalUrl);
          if (destination.origin !== originalUrl.origin) {
            if (request.body._tag !== "Empty") return response;
            request = request.pipe(
              HttpClientRequest.removeHeader("authorization"),
              HttpClientRequest.removeHeader("proxy-authorization"),
              HttpClientRequest.removeHeader("cookie"),
            );
          }
          if (
            ((response.status === 301 || response.status === 302) && request.method === "POST") ||
            (response.status === 303 && request.method !== "GET" && request.method !== "HEAD")
          ) {
            request = request.pipe(
              HttpClientRequest.setMethod("GET"),
              HttpClientRequest.setBody(HttpBody.empty),
            );
          }
          yield* Effect.scoped(Effect.asVoid(Stream.toPull(response.stream)));
          request = HttpClientRequest.setUrl(request, destination);
          originalUrl = destination;
        }
      }),
    );
  }).pipe(
    // Resolve the gh CLI socket concurrently with server boot; only GitHub requests await it.
    Effect.forkScoped,
    Effect.map((configuredClient) =>
      HttpClient.makeWith(
        (request: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
          Effect.flatMap(Fiber.join(configuredClient), (client) =>
            Effect.flatMap(request, client.execute),
          ),
        Effect.succeed,
      ),
    ),
  ),
);
