import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);
export const loadUndici = () => requireUndici("undici") as typeof Undici;

/** Node 26 bundles h2-capable undici 8; Node 22/24 and Electron stay on HTTP/1.1 with 6/7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

/**
 * A dispatcher on HTTP/1.1 that uses the proxy settings of --use-env-proxy / NODE_USE_ENV_PROXY
 * when fetch does. `connect` reaches only connections made from here, never a proxy's side.
 */
export function makeHttp1Dispatcher(
  undici: typeof Undici,
  options: Pick<Undici.Agent.Options, "connect"> = {},
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  proxy: Undici.EnvHttpProxyAgent.Options | undefined = undici.getGlobalDispatcher().constructor
    .name === "EnvHttpProxyAgent"
    ? {}
    : undefined,
): Undici.Dispatcher {
  return proxy === undefined
    ? new undici.Agent({ ...options, allowH2: false })
    : new undici.EnvHttpProxyAgent({
        ...proxy,
        ...options,
        allowH2: false,
        // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
        clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
      });
}

/** Preserves the EnvHttpProxyAgent installed by --use-env-proxy / NODE_USE_ENV_PROXY. */
export function installHttp1FetchDispatcher(): void {
  const undici = loadUndici();
  undici.setGlobalDispatcher(makeHttp1Dispatcher(undici));
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// Where Node's built-in fetch and undici 8 keep the global dispatcher.
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.2");

/**
 * Avoids uncaught idle-timeout errors on h2 streams (https://github.com/nodejs/undici/issues/5936).
 * Loading undici costs startup time, so the dispatcher goes in when the first request that could
 * negotiate h2 starts.
 */
export function keepOutboundFetchOnHttp1(): void {
  if (!builtinFetchUsesHttp2(process.versions.undici)) return;
  const builtinFetch = globalThis.fetch;
  let installed = false;
  const fetchOnHttp1: typeof fetch = async (input, init) => {
    // h2 needs TLS, so a plain http request without a proxy agent stays on HTTP/1.1 unless it
    // follows a redirect. On a redirect, install and send it again.
    if (
      !installed &&
      [undefined, "Agent"].includes(
        (globalThis as { [GLOBAL_DISPATCHER]?: object })[GLOBAL_DISPATCHER]?.constructor.name,
      ) &&
      (typeof input === "string" || input instanceof URL) &&
      URL.parse(String(input))?.protocol === "http:" &&
      !(init?.body instanceof ReadableStream)
    ) {
      const follows = (init?.redirect ?? "follow") === "follow";
      // oxlint-disable-next-line effecttsgo/global-fetch -- This wrapper stands in for the global fetch.
      const response = await builtinFetch(input, follows ? { ...init, redirect: "manual" } : init);
      if (!follows || !REDIRECT_STATUSES.has(response.status)) return response;
      await response.body?.cancel();
    }
    if (!installed) {
      installHttp1FetchDispatcher();
      installed = true;
      if (globalThis.fetch === fetchOnHttp1) globalThis.fetch = builtinFetch;
    }
    // oxlint-disable-next-line effecttsgo/global-fetch -- This wrapper stands in for the global fetch.
    return builtinFetch(input, init);
  };
  globalThis.fetch = fetchOnHttp1;
}

// @types/node does not declare setTypeOfService yet.
type TypeOfServiceSocket = {
  setTypeOfService?: (this: NodeNet.Socket, typeOfService: number) => NodeNet.Socket;
};

// Bundled undici calls this from a socket callback without catching. On macOS,
// EINVAL after a peer reset must not exit the server over an optional QoS hint.
export function ignoreMacosTypeOfServiceEinval(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before ACP dispatch without loading the Effect graph.
  platform = process.platform,
  socketPrototype: TypeOfServiceSocket = NodeNet.Socket.prototype as TypeOfServiceSocket,
): void {
  if (platform !== "darwin") return;
  const setTypeOfService = socketPrototype.setTypeOfService;
  if (typeof setTypeOfService !== "function") return;
  socketPrototype.setTypeOfService = function (...args) {
    try {
      return setTypeOfService.apply(this, args);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EINVAL") return this;
      throw error;
    }
  };
}

/**
 * Node's 250 ms Happy Eyeballs attempt timeout abandons a working-but-slow IPv4
 * connect when IPv6 is advertised but unroutable, which broke the ACP registry
 * fetch. A larger `--network-family-autoselection-attempt-timeout` still wins.
 */
export function extendConnectionAttemptTimeout(): void {
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(NodeNet.getDefaultAutoSelectFamilyAttemptTimeout(), 1_000),
  );
}
