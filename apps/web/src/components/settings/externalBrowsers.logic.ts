import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { InstalledBrowser } from "@t3tools/contracts/browserImport";
import {
  type ExternalBrowserHostSummary,
  type ExternalBrowserOfflineHost,
  type ExternalBrowserTarget,
  externalBrowserInstallScriptPath,
} from "@t3tools/contracts/externalBrowser";

/** Whether a paired browser is this installed one: "Chrome" is "Google Chrome", "Brave" is "Brave Browser". */
function isSameBrowser(installedName: string, pairedBrowserName: string): boolean {
  const installed = installedName.toLowerCase();
  const paired = pairedBrowserName.toLowerCase();
  return installed.includes(paired) || paired.includes(installed);
}

/** A browser an environment knows: connected, or paired and not running. */
export type PairedHost = ExternalBrowserHostSummary | ExternalBrowserOfflineHost;

export interface BrowserConnection {
  readonly environmentId: EnvironmentId;
  readonly host: PairedHost;
}

export const isConnectedHost = (host: PairedHost): host is ExternalBrowserHostSummary =>
  "connectedAt" in host;

/** One browser, wherever it is connected. */
export interface BrowserEntry {
  readonly key: string;
  readonly name: string;
  /** Tells apart browsers on other machines, such as the name the user gave it there. */
  readonly detail: string | null;
  /** Set for a browser installed on this computer, which T3 Code can open a page in. */
  readonly source: InstalledBrowser | null;
  readonly connections: ReadonlyArray<BrowserConnection>;
}

export interface BrowserEnvironmentHosts {
  readonly environmentId: EnvironmentId;
  /** Runs on this computer, where a local browser connects over loopback. */
  readonly local: boolean;
  readonly hosts: ReadonlyArray<ExternalBrowserHostSummary>;
  /** Paired there, and not connected now. */
  readonly offline?: ReadonlyArray<ExternalBrowserOfflineHost>;
}

/** What the host is, whatever its user named it. */
export const productOf = (host: PairedHost) => host.productName ?? host.browserName;

const chosenNameOf = (host: PairedHost) =>
  host.productName === undefined || host.productName === host.browserName ? null : host.browserName;

/**
 * Merges this computer's installed browsers with the browsers each environment reports. Names only
 * match an installed app to a browser on this computer's own environment. Everything else goes by
 * the id a browser gives itself, so one browser is one entry in every environment, and two that
 * look alike stay apart; a host without an id is an entry of its own.
 */
export function groupBrowsers(
  sources: ReadonlyArray<InstalledBrowser>,
  environments: ReadonlyArray<BrowserEnvironmentHosts>,
): ReadonlyArray<BrowserEntry> {
  const browsers = new Map<string, { hosts: Array<BrowserConnection>; here: string | null }>();
  for (const { environmentId, local, hosts, offline = [] } of environments) {
    for (const host of [...hosts, ...offline]) {
      const id = host.instanceId ?? `${environmentId}\n${host.clientId}`;
      const browser = browsers.get(id) ?? { hosts: [], here: null };
      browser.hosts.push({ environmentId, host });
      if (local && host.loopbackShared) browser.here = productOf(host);
      browsers.set(id, browser);
    }
  }

  const installed = sources.flatMap((source): ReadonlyArray<BrowserEntry> => {
    const name = source.name;
    const key = `source:${source.id}`;
    const found = [...browsers].filter(
      ([, { here }]) => here !== null && isSameBrowser(name, here),
    );
    for (const [id] of found) browsers.delete(id);
    if (found.length === 0) return [{ key, name, detail: null, source, connections: [] }];
    return found.map(([id, { hosts }]) => ({
      key: found.length === 1 ? key : `${key}:${id}`,
      name,
      detail: hosts.map(({ host }) => chosenNameOf(host)).find((chosen) => chosen !== null) ?? null,
      // T3 Code cannot pick which of several profiles a page opens in.
      source: found.length === 1 ? source : null,
      connections: hosts,
    }));
  });

  const others = [...browsers].map(([id, { hosts }]): BrowserEntry => {
    const { host } = hosts[0]!;
    return {
      key: `host:${id}`,
      name: host.browserName,
      detail: host.label === host.browserName ? host.os : host.label,
      source: null,
      connections: hosts,
    };
  });
  return [...installed, ...others];
}

/**
 * Installs the extension on another machine. Null where the connection is not encrypted: anyone on
 * the path could change a script piped into a shell.
 */
export const remoteInstallCommand = (httpBaseUrl: string, target: ExternalBrowserTarget) =>
  httpBaseUrl.startsWith("https:")
    ? `curl -fsSL ${environmentEndpointUrl(httpBaseUrl, externalBrowserInstallScriptPath(target))} | sh`
    : null;
