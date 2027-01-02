import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BrowserImportSourceId, InstalledBrowser } from "@t3tools/contracts/browserImport";
import {
  type ExternalBrowserHostSummary,
  type ExternalBrowserOfflineHost,
  type ExternalBrowserTarget,
  externalBrowserInstallScriptPath,
} from "@t3tools/contracts/externalBrowser";
import * as Option from "effect/Option";

import { environmentEndpointUrl } from "../environment/endpoint.ts";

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
  /** What `name` leaves out: the name the user gave it, or which browser it is and where. */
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
const productOf = (host: PairedHost) => host.productName ?? host.browserName;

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
      detail: chosenNameOf(host) === null ? host.os : `${productOf(host)} · ${host.os}`,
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

/** Which build of the extension each browser this computer may have loads. */
export const EXTENSION_TARGETS: Readonly<Record<BrowserImportSourceId, ExternalBrowserTarget>> = {
  chrome: "chromium",
  chromium: "chromium",
  edge: "chromium",
  brave: "chromium",
  vivaldi: "chromium",
  opera: "chromium",
  arc: "chromium",
  helium: "chromium",
  firefox: "firefox",
  zen: "firefox",
  safari: "safari",
};

export const isSafariBrowser = (name: string) => /^safari\b/i.test(name);

// Safari unloads its extension when idle; its one-minute alarm reconnects it.
const SAFARI_RECONNECT_WINDOW_MS = 120_000;

/** Until when a Safari among these hosts may still come back on its own; -Infinity without one. */
export const safariReconnectDeadline = (hosts: ReadonlyArray<PairedHost>): number =>
  Math.max(
    -Infinity,
    ...hosts.flatMap((host) =>
      isConnectedHost(host) || !isSafariBrowser(productOf(host))
        ? []
        : [Date.parse(host.lastSeenAt) + SAFARI_RECONNECT_WINDOW_MS],
    ),
  );

/** The environments a browser is connected to now, each once. */
export const connectedEnvironmentIds = (browser: BrowserEntry): ReadonlyArray<EnvironmentId> => [
  ...new Set(
    browser.connections.flatMap(({ environmentId, host }) =>
      isConnectedHost(host) ? [environmentId] : [],
    ),
  ),
];

/** Reached over SSH or T3 Connect, or the session may not share access and operate previews. */
export type PairingBlock = "ssh" | "relay" | "access";

export interface PairingEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly local: boolean;
  /** Why a browser cannot pair here from this app, or null when it can. */
  readonly blocked: PairingBlock | null;
  readonly canRevoke: boolean;
}

/** The connections this client may end, which are the ones Disconnect revokes. */
export const revocableConnections = (
  browser: BrowserEntry,
  environments: ReadonlyArray<PairingEnvironment>,
): ReadonlyArray<BrowserConnection> =>
  browser.connections.filter(({ environmentId }) =>
    environments.some((entry) => entry.environmentId === environmentId && entry.canRevoke),
  );

type ReachedThrough = { readonly target: { readonly _tag: string } };
const UNKNOWN_CONNECTION: ReachedThrough = { target: { _tag: "unknown" } };

/**
 * The extension dials the environment's own address. One reached through the relay does not have
 * one, and an SSH tunnel's is a local port that changes when the desktop app restarts.
 */
export const isReachableByExternalBrowser = (connection: Option.Option<ReachedThrough>): boolean =>
  Option.match(connection, {
    onNone: () => false,
    onSome: ({ target }) =>
      target._tag !== "RelayConnectionTarget" && target._tag !== "SshConnectionTarget",
  });

export const pairingBlock = (input: {
  /** How the environment is saved, while its connection has not said. */
  readonly entry?: ReachedThrough;
  readonly connection: Option.Option<ReachedThrough>;
  readonly canShareAccess: boolean;
  readonly canOperatePreviews: boolean;
}): PairingBlock | null => {
  if (!isReachableByExternalBrowser(input.connection)) {
    const { target } = input.entry ?? Option.getOrElse(input.connection, () => UNKNOWN_CONNECTION);
    return target._tag === "SshConnectionTarget" ? "ssh" : "relay";
  }
  return input.canShareAccess && input.canOperatePreviews ? null : "access";
};

/** The environment to pair with until the user picks one: this computer, or the first that can. */
export const defaultPairingEnvironment = (
  environments: ReadonlyArray<PairingEnvironment>,
  pickedId: EnvironmentId | null,
): PairingEnvironment | undefined =>
  environments.find(({ environmentId }) => environmentId === pickedId) ??
  environments.find(({ local, blocked }) => local && blocked === null) ??
  environments.find(({ blocked }) => blocked === null) ??
  environments[0];

/**
 * Where a browser is connected and where it can still pair. `launchable` is whether T3 Code can
 * open a page in browsers on this computer; `picked` holds only what the user changed, so the rest
 * follows each environment's state as it arrives.
 */
export function planBrowserPairing(
  browser: BrowserEntry,
  environments: ReadonlyArray<PairingEnvironment>,
  input: {
    readonly launchable: boolean;
    readonly picked: ReadonlyMap<EnvironmentId, boolean>;
  },
) {
  // The page that pairs the others pairs this computer first, so it takes access here too.
  const launchable =
    input.launchable &&
    browser.source !== null &&
    environments.some(({ local, blocked }) => local && blocked === null);
  const rows = environments.map((environment) => {
    const connections = browser.connections.filter(
      (connection) => connection.environmentId === environment.environmentId,
    );
    const connected = connections.length > 0;
    const pairable = launchable && environment.blocked === null && !connected;
    // The page opens from this computer, so it always pairs here. Set up offers every other
    // environment it may pair; once the browser is paired somewhere, the user picks additions.
    const checked =
      pairable &&
      (environment.local ||
        (input.picked.get(environment.environmentId) ?? browser.connections.length === 0));
    return {
      environment,
      connections,
      connected,
      online: connections.filter(({ host }) => isConnectedHost(host)),
      pairable,
      checked,
    };
  });
  const checked = rows.filter((row) => row.checked);
  return {
    launchable,
    rows,
    /** The environments to pair besides this computer. */
    extra: checked.flatMap(({ environment }) => (environment.local ? [] : [environment])),
    canPair: checked.length > 0,
    offersPair: rows.some((row) => row.pairable),
  };
}

export function searchEnvironmentRows<
  Row extends { readonly environment: { readonly label: string } },
>(rows: ReadonlyArray<Row>, query: string): ReadonlyArray<Row> {
  const needle = query.trim().toLowerCase();
  return needle === ""
    ? rows
    : rows.filter(({ environment }) => environment.label.toLowerCase().includes(needle));
}
