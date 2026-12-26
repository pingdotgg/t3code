// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect Crypto has no X.509 parser.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);
export const loadUndici = () => requireUndici("undici") as typeof Undici;

/** Node 26 bundles h2-capable undici 8; Node 22/24 and Electron stay on HTTP/1.1 with 6/7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

const AUTOMATIC_NO_PROXY_DEFAULT = "localhost,127.0.0.1,::1";

const firstNonEmpty = (...values: ReadonlyArray<string | undefined>): string | undefined => {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
};

const resolveProxyUrl = (
  lower: string | undefined,
  upper: string | undefined,
): string | undefined => {
  const trimmed = (lower ?? upper)?.trim();
  return trimmed || undefined;
};

/**
 * The automatic env-proxy dispatcher we installed and its proxy options, so derived
 * dispatchers keep the same loopback bypass and repeated installs do not mistake our
 * own agent for Node's --use-env-proxy / NODE_USE_ENV_PROXY agent.
 */
let automaticDispatcher: Undici.Dispatcher | undefined;
let automaticProxy: Undici.EnvHttpProxyAgent.Options | undefined;

const defaultProxyOptions = (
  undici: typeof Undici,
): Undici.EnvHttpProxyAgent.Options | undefined => {
  const dispatcher = undici.getGlobalDispatcher();
  if (dispatcher === automaticDispatcher) return automaticProxy;
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  return dispatcher.constructor.name === "EnvHttpProxyAgent" ? {} : undefined;
};

/**
 * A dispatcher on HTTP/1.1 that uses the proxy settings of --use-env-proxy / NODE_USE_ENV_PROXY
 * when fetch does. `connect` reaches only connections made from here, never a proxy's side.
 */
export function makeHttp1Dispatcher(
  undici: typeof Undici,
  options: Pick<Undici.EnvHttpProxyAgent.Options, "connect" | "proxyTls" | "requestTls"> = {},
  proxy: Undici.EnvHttpProxyAgent.Options | undefined = defaultProxyOptions(undici),
): Undici.Dispatcher {
  return proxy === undefined
    ? new undici.Agent({ ...options, allowH2: false })
    : new undici.EnvHttpProxyAgent({
        ...proxy,
        ...options,
        allowH2: false,
        // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
        clientFactory: (origin) =>
          new undici.Pool(origin, { allowH2: false, connect: options.proxyTls ?? {} }),
      });
}

const isSupportedAutomaticProxyUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    // ProxyAgent / Pool only accepts http: or https: origins without path, query, or fragment.
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
};

const automaticProxyOptions = (
  env: NodeJS.ProcessEnv,
): Undici.EnvHttpProxyAgent.Options | undefined => {
  if (env.NODE_USE_ENV_PROXY !== undefined) return undefined;
  const httpProxy = resolveProxyUrl(env.http_proxy, env.HTTP_PROXY);
  const httpsProxy = resolveProxyUrl(env.https_proxy, env.HTTPS_PROXY);
  if (httpProxy === undefined && httpsProxy === undefined) return undefined;
  if (httpProxy !== undefined && !isSupportedAutomaticProxyUrl(httpProxy)) return undefined;
  if (httpsProxy !== undefined && !isSupportedAutomaticProxyUrl(httpsProxy)) return undefined;
  return {
    httpProxy: httpProxy ?? "",
    httpsProxy: httpsProxy ?? "",
    // A proxy the user never opted Node into must not swallow local server and preview probes.
    noProxy: firstNonEmpty(env.no_proxy, env.NO_PROXY) ?? AUTOMATIC_NO_PROXY_DEFAULT,
  };
};

/**
 * Whether outbound fetch should use the proxy the environment names. Node wires
 * that up only under NODE_USE_ENV_PROXY; an explicit value for it, on or off, is
 * the user's call and wins over this default.
 */
export const shouldUseEnvProxy = (env: NodeJS.ProcessEnv): boolean =>
  automaticProxyOptions(env) !== undefined;

/**
 * Preserves the EnvHttpProxyAgent installed by --use-env-proxy / NODE_USE_ENV_PROXY,
 * and installs one when the environment names a proxy Node would otherwise ignore.
 */
export function installHttp1FetchDispatcher(env: NodeJS.ProcessEnv = process.env): void {
  const undici = loadUndici();
  const current = undici.getGlobalDispatcher();
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  const nodeUsesEnvProxy =
    current !== automaticDispatcher && current.constructor.name === "EnvHttpProxyAgent";
  const autoProxy = nodeUsesEnvProxy ? undefined : automaticProxyOptions(env);
  let dispatcher: Undici.Dispatcher;
  let installedAutoProxy: Undici.EnvHttpProxyAgent.Options | undefined;
  if (nodeUsesEnvProxy) {
    dispatcher = makeHttp1Dispatcher(undici, {}, {});
  } else if (autoProxy !== undefined) {
    try {
      dispatcher = makeHttp1Dispatcher(undici, {}, autoProxy);
      installedAutoProxy = autoProxy;
    } catch {
      dispatcher = new undici.Agent({ allowH2: false });
    }
  } else {
    dispatcher = new undici.Agent({ allowH2: false });
  }
  automaticDispatcher = installedAutoProxy === undefined ? undefined : dispatcher;
  automaticProxy = installedAutoProxy;
  undici.setGlobalDispatcher(dispatcher);
}

/**
 * Avoids uncaught idle-timeout errors on h2 streams (https://github.com/nodejs/undici/issues/5936),
 * and routes fetch through an environment proxy on any Node version.
 */
export function keepOutboundFetchOnHttp1(env: NodeJS.ProcessEnv = process.env): void {
  if (builtinFetchUsesHttp2(process.versions.undici) || shouldUseEnvProxy(env)) {
    installHttp1FetchDispatcher(env);
  }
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

type CaStore = {
  getCACertificates: typeof NodeTls.getCACertificates;
  setDefaultCACertificates?: typeof NodeTls.setDefaultCACertificates | undefined;
};

/** Add the OS roots that a corporate proxy or private server may rely on. */
export function trustSystemCertificates(tls: CaStore = NodeTls): void {
  const current = tls.getCACertificates("default");
  // With --use-openssl-ca only NODE_EXTRA_CA_CERTS is enumerable. Replacing it drops OpenSSL roots.
  if (current.length <= tls.getCACertificates("extra").length) return;
  const known = new Set(current);
  // oxlint-disable-next-line effecttsgo/global-date -- TLS is configured before the CLI runtime starts.
  const now = Date.now();
  // An expired issuer in the trust store can shadow a valid chain sent by the server.
  const added = tls
    .getCACertificates("system")
    .filter(
      (cert) =>
        !known.has(cert) && new NodeCrypto.X509Certificate(cert).validToDate.getTime() > now,
    );
  if (added.length === 0) return;
  const ca = [...current, ...added];
  if (tls.setDefaultCACertificates) {
    tls.setDefaultCACertificates(ca);
    return;
  }
  // Node 22.16-22.18 and 23 need fetch to carry the CAs on direct, proxy and tunneled connections.
  const undici = loadUndici();
  undici.setGlobalDispatcher(
    makeHttp1Dispatcher(undici, { connect: { ca }, proxyTls: { ca }, requestTls: { ca } }),
  );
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
