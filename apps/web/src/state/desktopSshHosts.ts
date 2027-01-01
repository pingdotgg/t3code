import type {
  DesktopBridge,
  DesktopDiscoveredSshHost,
  DesktopSshEnvironmentTarget,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";

type DesktopSshDiscoveryBridge = Pick<DesktopBridge, "discoverSshHosts">;

export function unsavedSshHosts(
  hosts: ReadonlyArray<DesktopDiscoveredSshHost>,
  saved: ReadonlyArray<DesktopSshEnvironmentTarget>,
) {
  if (saved.length === 0 || hosts.length === 0) return hosts;
  const configuredPorts = new Map<string, number | null>();
  for (const host of hosts) {
    if (host.configuredPort !== undefined)
      configuredPorts.set(host.alias.toLowerCase(), host.configuredPort);
  }
  const effectivePort = ({ alias, port }: DesktopSshEnvironmentTarget) => {
    const configured = configuredPorts.get(alias.toLowerCase());
    return port ?? (configured === undefined ? 22 : configured);
  };
  const aliases = new Set<string>();
  const addresses = new Set<string>();
  const key = (name: string, port: number | null, username: string | null) =>
    JSON.stringify([name.toLowerCase(), port, username]);
  for (const target of saved) {
    const port = effectivePort(target);
    // Discovery usually omits the user. Keep explicit users distinct when present.
    for (const user of [target.username, null]) {
      aliases.add(key(target.alias, port, user));
      addresses.add(key(target.hostname, port, user));
    }
  }
  return hosts.filter((host) => {
    const port = effectivePort(host);
    // Different config aliases may share an address but have different SSH options.
    return (
      !aliases.has(key(host.alias, port, host.username)) &&
      (host.source === "ssh-config" || !addresses.has(key(host.hostname, port, host.username)))
    );
  });
}

export function filterDiscoveredSshHosts(
  hosts: ReadonlyArray<DesktopDiscoveredSshHost>,
  query: string,
): ReadonlyArray<DesktopDiscoveredSshHost> {
  const normalizedQuery = query.trim().toLowerCase();
  if (normalizedQuery.length === 0) return hosts;

  const prefixMatches: Array<DesktopDiscoveredSshHost> = [];
  const substringMatches: Array<DesktopDiscoveredSshHost> = [];
  for (const host of hosts) {
    const alias = host.alias.toLowerCase();
    if (alias.startsWith(normalizedQuery)) {
      prefixMatches.push(host);
    } else if (
      alias.includes(normalizedQuery) ||
      host.hostname.toLowerCase().includes(normalizedQuery)
    ) {
      substringMatches.push(host);
    }
  }

  return [...prefixMatches, ...substringMatches];
}

class DesktopSshDiscoveryUnavailableError extends Schema.TaggedError<DesktopSshDiscoveryUnavailableError>()(
  "DesktopSshDiscoveryUnavailableError",
  {},
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Desktop SSH host discovery is unavailable.")];
  }
}

class DesktopSshDiscoveryError extends Schema.TaggedError<DesktopSshDiscoveryError>()(
  "DesktopSshDiscoveryError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Failed to discover SSH hosts.")];
  }
}

function getDesktopSshDiscoveryBridge(): DesktopSshDiscoveryBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

function createDesktopSshHostsStateAtom(getBridge: () => DesktopSshDiscoveryBridge | undefined) {
  const discoverDesktopSshHosts = Effect.fn("discoverDesktopSshHosts")(function* () {
    const bridge = getBridge();
    if (!bridge) {
      return yield* new DesktopSshDiscoveryUnavailableError();
    }
    return yield* Effect.tryPromise({
      try: (): Promise<ReadonlyArray<DesktopDiscoveredSshHost>> => bridge.discoverSshHosts(),
      catch: (cause) => new DesktopSshDiscoveryError({ cause }),
    });
  });

  return Atom.make(discoverDesktopSshHosts()).pipe(
    Atom.swr({ staleTime: 30_000, revalidateOnMount: true }),
    Atom.keepAlive,
    Atom.withLabel("desktop:ssh-hosts"),
  );
}

export const desktopSshHostsStateAtom = createDesktopSshHostsStateAtom(
  getDesktopSshDiscoveryBridge,
);
