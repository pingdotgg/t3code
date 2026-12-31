import { isWildcardHost } from "@t3tools/shared/hostClassification";
import { isLoopbackHost } from "@t3tools/shared/preview";

/** The port of an http(s) URL on a loopback or wildcard host; null for any other URL. */
export function loopbackWebPort(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHost(parsed.hostname) && !isWildcardHost(parsed.hostname)) return null;
    return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
  }
}

/** Whether `url` is on the loopback origin this client reaches the environment's own server at, such as an SSH tunnel's local end. */
function isPreparedLoopbackOrigin(httpBaseUrl: string | undefined, url: string): boolean {
  if (httpBaseUrl === undefined) return false;
  try {
    const origin = new URL(httpBaseUrl);
    const parsed = new URL(url);
    return (
      isLoopbackHost(origin.hostname) &&
      isLoopbackHost(parsed.hostname) &&
      origin.protocol === parsed.protocol &&
      loopbackWebPort(httpBaseUrl) === loopbackWebPort(url)
    );
  } catch {
    return false;
  }
}

export interface SystemBrowserRouteInput {
  readonly url: string;
  readonly isElectron: boolean;
  /** Where this client reaches the environment's server; undefined with no environment or connection. */
  readonly httpBaseUrl: string | undefined;
  /** Desktop carries this environment's loopback through the preview tunnel. */
  readonly tunnelsLoopback: boolean;
  /** A forward can start now: connected, permitted and allowed by policy. */
  readonly forwardable: boolean;
  /** The environment is known to run on this computer. */
  readonly local: boolean;
  /** `url` at the environment's private address; throws when this client has no such route. */
  readonly privateAddressUrl: () => string;
}

export type SystemBrowserRoute =
  | { readonly kind: "open"; readonly url: string }
  /** Open through a forward of `port`, or as written if starting it finds the environment here. */
  | { readonly kind: "forward"; readonly port: number }
  | { readonly kind: "unreachable"; readonly port: number };

/**
 * How the system browser reaches a URL from an environment's output. It reaches another machine's
 * loopback only through a desktop forward or the environment's private address.
 */
export function systemBrowserRoute(input: SystemBrowserRouteInput): SystemBrowserRoute {
  const { url } = input;
  const port = loopbackWebPort(url);
  if (port === null || isPreparedLoopbackOrigin(input.httpBaseUrl, url)) {
    return { kind: "open", url };
  }
  if (input.isElectron) {
    if (input.local || !input.tunnelsLoopback) return { kind: "open", url };
    if (input.forwardable) return { kind: "forward", port };
  }
  let reachable: string;
  try {
    reachable = input.privateAddressUrl();
  } catch {
    return { kind: "unreachable", port };
  }
  // A loopback route to a tunnelled environment (an SSH tunnel) carries only its server, not this port.
  return input.isElectron && isLoopbackHost(new URL(reachable).hostname)
    ? { kind: "unreachable", port }
    : { kind: "open", url: reachable };
}
