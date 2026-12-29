import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BrowserImportSource } from "@t3tools/contracts/browserImport";
import type {
  ExternalBrowserHostSummary,
  ExternalBrowserOfflineHost,
} from "@t3tools/contracts/externalBrowser";
import { part, plural, T, useGT } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";

import { createExternalBrowserPairingLink } from "../ExternalBrowserBridge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { toastManager } from "../ui/toast";
import { addBrowserExtensionExtraLinks, resolveBrowserExtensionPairingUrl } from "./pairingUrls";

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

export const isSafariBrowser = (name: string) => /^safari\b/i.test(name);

// Safari unloads its extension when idle; its one-minute alarm reconnects it.
const SAFARI_RECONNECT_WINDOW_MS = 120_000;

/** Whether a Safari among these offline hosts went away recently enough to come back on its own. */
function useSafariReconnecting(hosts: ReadonlyArray<PairedHost>): boolean {
  const until = Math.max(
    -Infinity,
    ...hosts.flatMap((host) =>
      isConnectedHost(host) || !isSafariBrowser(host.browserName)
        ? []
        : [Date.parse(host.lastSeenAt) + SAFARI_RECONNECT_WINDOW_MS],
    ),
  );
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the clock again when Safari's reconnect window ends
  useEffect(() => {
    if (!Number.isFinite(until)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);
  return until > now;
}

/** The status line of a browser that is paired but not connected. */
export function OfflineSummary({ hosts }: { readonly hosts: ReadonlyArray<PairedHost> }) {
  const gt = useGT();
  return useSafariReconnecting(hosts)
    ? gt`Paired · reconnects within a minute`
    : gt`Paired · not running`;
}

/** One browser, wherever it is connected. */
export interface BrowserEntry {
  readonly key: string;
  readonly name: string;
  /** Tells apart browsers on other machines, such as the name the user gave it there. */
  readonly detail: string | null;
  /** Set for a browser installed on this computer, which T3 Code can open a page in. */
  readonly source: BrowserImportSource | null;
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

const hostIdentity = (host: PairedHost) => `${host.label}\n${host.browserName}\n${host.os}`;

/**
 * Merges this computer's installed browsers with the browsers each environment reports. On this
 * computer's environment a browser matches by name over loopback; elsewhere it matches the
 * identity (label, browser, system) the local one reports, or its name when it is paired nowhere
 * here. Every other host is a browser on another machine, one entry per identity.
 */
export function groupBrowsers(
  sources: ReadonlyArray<BrowserImportSource>,
  environments: ReadonlyArray<BrowserEnvironmentHosts>,
): ReadonlyArray<BrowserEntry> {
  const claimed = new Set<string>();
  const claim = (environmentId: EnvironmentId, host: PairedHost) =>
    claimed.add(`${environmentId}\n${host.clientId}`);
  const isClaimed = (environmentId: EnvironmentId, host: PairedHost) =>
    claimed.has(`${environmentId}\n${host.clientId}`);
  const paired = environments.map(({ environmentId, local, hosts, offline = [] }) => ({
    environmentId,
    local,
    hosts: [...hosts, ...offline] as ReadonlyArray<PairedHost>,
  }));

  const installed = sources.map((source): BrowserEntry => {
    const identities = new Set(
      paired.flatMap(({ local, hosts }) =>
        local
          ? hosts
              .filter((host) => host.loopbackShared && isSameBrowser(source.name, host.browserName))
              .map(hostIdentity)
          : [],
      ),
    );
    const connections = paired.flatMap(({ environmentId, local, hosts }) =>
      hosts
        .filter(
          (host) =>
            !isClaimed(environmentId, host) &&
            (local
              ? host.loopbackShared && isSameBrowser(source.name, host.browserName)
              : !host.loopbackShared &&
                (identities.size > 0
                  ? identities.has(hostIdentity(host))
                  : isSameBrowser(source.name, host.browserName))),
        )
        .map((host) => {
          claim(environmentId, host);
          return { environmentId, host };
        }),
    );
    return { key: `source:${source.id}`, name: source.name, detail: null, source, connections };
  });

  const others = new Map<string, BrowserEntry>();
  for (const { environmentId, hosts } of paired) {
    for (const host of hosts) {
      if (isClaimed(environmentId, host)) continue;
      const key = `host:${hostIdentity(host)}`;
      const entry = others.get(key);
      others.set(key, {
        key,
        name: host.browserName,
        detail: host.label === host.browserName ? host.os : host.label,
        source: null,
        connections: [...(entry?.connections ?? []), { environmentId, host }],
      });
    }
  }
  return [...installed, ...others.values()];
}

export interface PairingEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly local: boolean;
  /** Why a browser cannot pair here from this app, or null when it can. */
  readonly blocked: string | null;
  readonly canRevoke: boolean;
}

/**
 * Mints this computer's pairing page plus a link per extra environment, and opens the page in
 * the browser. The page is this computer's own `/pair-browser`, so it always pairs here too; the
 * extension takes the other environments' links only from a page on loopback.
 */
export function usePairInstalledBrowser(localEnvironmentId: EnvironmentId | null) {
  const gt = useGT();
  const openInSystemBrowser = useOpenInSystemBrowser(localEnvironmentId);
  return async (
    source: BrowserImportSource,
    extra: ReadonlyArray<PairingEnvironment>,
  ): Promise<boolean> => {
    if (localEnvironmentId === null) return false;
    // The extension skips an environment it already serves, so the page carries a local token
    // even when only the other environments are new.
    const [page, ...links] = await Promise.all([
      createExternalBrowserPairingLink(localEnvironmentId, resolveBrowserExtensionPairingUrl),
      ...extra.map((environment) => createExternalBrowserPairingLink(environment.environmentId)),
    ]);
    if (page === null || page === undefined) {
      toastManager.add({ type: "error", title: gt`Could not create a pairing link` });
      return false;
    }
    extra.forEach((environment, index) => {
      if (links[index] !== null) return;
      toastManager.add({
        type: "warning",
        title: gt`Could not pair with ${{ environment: environment.label }}`,
      });
    });
    const link = addBrowserExtensionExtraLinks(
      page,
      links.filter((entry): entry is string => entry !== null),
    );
    const opened =
      (await window.desktopBridge?.preview.openUrlInBrowser(source.id, link).catch(() => false)) ??
      false;
    if (opened) return true;
    return openInSystemBrowser(link).then(
      () => {
        toastManager.add({
          type: "info",
          title: gt`Opened in your default browser`,
          description: gt`T3 Code could not open ${{ browser: source.name }} directly.`,
        });
        return true;
      },
      (error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not open the pairing link`,
          ...(error instanceof Error ? { description: error.message } : {}),
        });
        return false;
      },
    );
  };
}

const SEARCH_THRESHOLD = 6;

/**
 * The one place a browser's environments appear: where it is connected, with a way to
 * disconnect, and how to pair it with the rest. A browser on this computer pairs the checked
 * environments in one page; a browser elsewhere gets a pairing link per environment.
 */
export function BrowserEnvironmentsDialog({
  browser,
  environments,
  launchable,
  onOpenChange,
  onPair,
  onDisconnect,
  renderPairingLink,
}: {
  /** Null while closed. */
  readonly browser: BrowserEntry | null;
  /** This computer's environment first. */
  readonly environments: ReadonlyArray<PairingEnvironment>;
  /** Whether T3 Code can open a page in this browser, which needs this computer's environment. */
  readonly launchable: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPair: (
    source: BrowserImportSource,
    extra: ReadonlyArray<PairingEnvironment>,
  ) => Promise<boolean>;
  readonly onDisconnect: (connection: BrowserConnection) => Promise<void>;
  readonly renderPairingLink: (environmentId: EnvironmentId) => ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={browser !== null}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      {browser === null ? null : (
        <BrowserEnvironmentsPopup
          browser={browser}
          environments={environments}
          launchable={launchable && browser.source !== null}
          busy={busy}
          setBusy={setBusy}
          onDone={() => onOpenChange(false)}
          onPair={onPair}
          onDisconnect={onDisconnect}
          renderPairingLink={renderPairingLink}
        />
      )}
    </Dialog>
  );
}

function BrowserEnvironmentsPopup({
  browser,
  environments,
  launchable,
  busy,
  setBusy,
  onDone,
  onPair,
  onDisconnect,
  renderPairingLink,
}: {
  readonly browser: BrowserEntry;
  readonly environments: ReadonlyArray<PairingEnvironment>;
  readonly launchable: boolean;
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly onDone: () => void;
  readonly onPair: (
    source: BrowserImportSource,
    extra: ReadonlyArray<PairingEnvironment>,
  ) => Promise<boolean>;
  readonly onDisconnect: (connection: BrowserConnection) => Promise<void>;
  readonly renderPairingLink: (environmentId: EnvironmentId) => ReactNode;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  // Only what the user changed; the rest follows each environment's state as it arrives.
  const [picked, setPicked] = useState<ReadonlyMap<EnvironmentId, boolean>>(new Map());
  const [disconnecting, setDisconnecting] = useState<ReadonlySet<string>>(new Set());

  const rows = environments.map((environment) => {
    const connections = browser.connections.filter(
      (connection) => connection.environmentId === environment.environmentId,
    );
    const connected = connections.length > 0;
    const online = connections.filter((connection) => isConnectedHost(connection.host));
    const pairable = launchable && environment.blocked === null && !connected;
    // The page opens from this computer, so it always pairs here. Set up offers every other
    // environment it may pair; once the browser is paired somewhere, the user picks additions.
    const checked =
      pairable &&
      (environment.local ||
        (picked.get(environment.environmentId) ?? browser.connections.length === 0));
    return { environment, connections, connected, online, pairable, checked };
  });
  const localRow = rows.find((row) => row.environment.local);
  const extra = rows.filter((row) => !row.environment.local && row.checked);
  const canPair =
    launchable &&
    localRow !== undefined &&
    localRow.environment.blocked === null &&
    (localRow.checked || extra.length > 0);
  const offersPair = launchable && rows.some((row) => row.pairable);
  const needle = query.trim().toLowerCase();
  const visible =
    needle === ""
      ? rows
      : rows.filter((row) => row.environment.label.toLowerCase().includes(needle));
  const name = browser.detail === null ? browser.name : `${browser.name} · ${browser.detail}`;

  const pair = async () => {
    if (busy || !canPair || browser.source === null) return;
    setBusy(true);
    const opened = await onPair(
      browser.source,
      extra.map((row) => row.environment),
    );
    setBusy(false);
    if (opened) onDone();
  };

  const disconnect = async (connection: BrowserConnection) => {
    const key = `${connection.environmentId}\n${connection.host.clientId}`;
    setDisconnecting((current) => new Set(current).add(key));
    await onDisconnect(connection);
    setDisconnecting((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  };

  return (
    <DialogPopup className="max-w-md">
      <DialogHeader>
        <DialogTitle>
          {browser.connections.length === 0
            ? gt`Set up ${{ browser: name }}`
            : gt`Manage ${{ browser: name }}`}
        </DialogTitle>
        <DialogDescription>
          {launchable
            ? gt`Agents on the checked environments can open tabs in ${{ browser: browser.name }}. On supervised threads, you approve each new site.`
            : gt`This browser runs on another machine. Copy a pairing link and paste it in the extension's popup there.`}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-2">
          {environments.length > SEARCH_THRESHOLD ? (
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                size="sm"
                type="search"
                aria-label={gt`Search environments`}
                placeholder={gt`Search environments`}
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
            </InputGroup>
          ) : null}
          <ul
            aria-label={gt`Environments`}
            className="max-h-80 divide-y overflow-y-auto rounded-lg border"
          >
            {visible.map(({ environment, connections, connected, online, pairable, checked }) => (
              <li
                key={environment.environmentId}
                className="flex items-start gap-2.5 px-3 py-2 text-sm"
              >
                {launchable ? (
                  <Checkbox
                    className="mt-0.5"
                    aria-label={environment.label}
                    checked={connected || checked}
                    disabled={busy || !pairable || environment.local}
                    onCheckedChange={(next) =>
                      setPicked((current) =>
                        new Map(current).set(environment.environmentId, next === true),
                      )
                    }
                  />
                ) : null}
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{environment.label}</span>
                  <span className="block text-xs text-muted-foreground">
                    {online.length > 0 ? (
                      <ConnectedSummary connections={online} />
                    ) : connected ? (
                      <OfflineSummary hosts={connections.map((connection) => connection.host)} />
                    ) : environment.blocked !== null ? (
                      environment.blocked
                    ) : environment.local && launchable ? (
                      <T>This computer. The pairing page opens from here.</T>
                    ) : null}
                  </span>
                </span>
                {connected ? (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={
                      !environment.canRevoke ||
                      connections.every((connection) =>
                        disconnecting.has(
                          `${connection.environmentId}\n${connection.host.clientId}`,
                        ),
                      )
                    }
                    onClick={() =>
                      void Promise.all(connections.map((connection) => disconnect(connection)))
                    }
                  >
                    {gt({
                      context: "verb, ends a paired browser's access to an environment",
                    })`Disconnect`}
                  </Button>
                ) : !launchable && environment.blocked === null ? (
                  <div className="flex shrink-0 flex-wrap justify-end gap-2">
                    {renderPairingLink(environment.environmentId)}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          {visible.length === 0 ? (
            <p className="px-1 text-xs text-muted-foreground">
              <T>No environment matches.</T>
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        {offersPair ? (
          <>
            <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button disabled={busy || !canPair} onClick={() => void pair()}>
              {gt({ context: "verb, pairs a browser with environments" })`Pair`}
            </Button>
          </>
        ) : (
          <DialogClose render={<Button variant="outline" type="button" />}>
            {gt({ context: "verb, closes a dialog" })`Done`}
          </DialogClose>
        )}
      </DialogFooter>
    </DialogPopup>
  );
}

function ConnectedSummary({
  connections,
}: {
  readonly connections: ReadonlyArray<BrowserConnection>;
}) {
  const gt = useGT();
  const count = connections.reduce(
    (total, { host }) => total + (isConnectedHost(host) ? host.tabs.length : 0),
    0,
  );
  const tabs = gt`${plural(
    { count },
    {
      "=0": "No agent tabs",
      one: part`${{ count }} agent tab`,
      other: part`${{ count }} agent tabs`,
    },
  )}`;
  return <>{[gt({ context: "state of a connected browser" })`Connected`, tabs].join(" · ")}</>;
}
