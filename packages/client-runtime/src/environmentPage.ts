import type { ServerConfig } from "@t3tools/contracts/server";
import { shortReleaseVersion } from "@t3tools/shared/cliRelease";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./connection/catalog.ts";
import type { ConnectionTarget, SupervisorConnectionState } from "./connection/model.ts";
import { connectionListStatus, type EnvironmentPresentation } from "./connection/presentation.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  type ConnectionRouteKind,
  connectionRouteLabelText,
  connectionRoutes,
  hasRelayRoute,
} from "./connection/routes.ts";
import { managedUpdatesDenial } from "./contractLabels.ts";
import {
  refusedUpdateReason,
  serverUpdateFailureText,
  type ServerUpdateState,
} from "./state/server.ts";
import { managedMachineUpdateDenial, supportsServerUpdate } from "./updateServers.ts";

export type EnvironmentTone = "good" | "danger" | "warning" | "muted";

export interface EnvironmentStatusLine {
  readonly text: string;
  readonly tone: EnvironmentTone;
}

export const CONNECTION_ROUTE_ICONS = {
  relay: "cloud",
  loopback: "desktopcomputer",
  lan: "wifi",
  tailnet: "point.3.connected.trianglepath.dotted",
  vpn: "lock",
  public: "globe",
  ssh: "terminal",
} as const satisfies Record<ConnectionRouteKind, string>;

/** The route the live connection runs over, or null while there is none. */
export function activeConnectionRoute(
  entry: ConnectionCatalogEntry,
  connected: boolean,
  target: ConnectionTarget | null,
): ConnectionRoute | null {
  if (!connected || target === null) return null;
  const id = connectionRouteId(target);
  return connectionRoutes(entry).find((route) => connectionRouteId(route.target) === id) ?? null;
}

interface EnvironmentStatusInput {
  readonly entry: Pick<ConnectionCatalogEntry, "enabled">;
  readonly connection: Pick<EnvironmentPresentation["connection"], "phase" | "error"> & {
    readonly awaitingApproval?: boolean | undefined;
    readonly expectedOffline?: boolean | undefined;
  };
}

const isThisDevice = (route: ConnectionRoute) => connectionRouteKind(route) === "loopback";

/** An environment's one line in the list: how it is reached, or what is wrong. */
export function environmentListLine(
  { entry, connection }: EnvironmentStatusInput,
  route: ConnectionRoute | null,
  resolve: M = mSource,
): EnvironmentStatusLine {
  if (entry.enabled && connection.phase === "connected" && route !== null) {
    return {
      text: isThisDevice(route)
        ? resolve(msg("Connected on this device"))
        : connectionRouteLabelText(route, resolve),
      tone: "muted",
    };
  }
  const failed =
    entry.enabled &&
    connection.error !== null &&
    connection.awaitingApproval !== true &&
    connection.expectedOffline !== true;
  return {
    text: connectionListStatus(connection, entry.enabled, resolve),
    tone: failed || connection.phase === "unsupported" ? "danger" : "muted",
  };
}

/** The line under an environment's name on its page. */
export function environmentPageLine(
  presentation: EnvironmentStatusInput,
  route: ConnectionRoute | null,
  /** Seconds until the next try, while it waits for one. */
  retryInSeconds: number | null,
  resolve: M = mSource,
): EnvironmentStatusLine {
  const { entry, connection } = presentation;
  if (entry.enabled && connection.phase === "connected") {
    return {
      text:
        route === null
          ? connectionListStatus(connection, entry.enabled, resolve)
          : isThisDevice(route)
            ? resolve(msg("Connected on this device"))
            : resolve(
                msg`Connected through ${{ route: connectionRouteLabelText(route, resolve) }}`,
              ),
      tone: "good",
    };
  }
  const line = environmentListLine(presentation, null, resolve);
  if (
    entry.enabled &&
    connection.expectedOffline === true &&
    retryInSeconds !== null &&
    retryInSeconds > 0
  ) {
    const minutes = Math.ceil(retryInSeconds / 60);
    return { ...line, text: resolve(msg`Offline · checks again in ${{ minutes }} min`) };
  }
  return retryInSeconds === null || retryInSeconds <= 0 || line.tone !== "danger"
    ? line
    : {
        ...line,
        text: resolve(msg`Can't connect · trying again in ${{ seconds: retryInSeconds }} s`),
      };
}

/**
 * Whether a machine is reached another way than through its saved tunnel. Its connection then says
 * nothing about the tunnel, so a page that shows one asks T3 Connect.
 */
export const isReachedPastTunnel = (
  entry: ConnectionCatalogEntry,
  active: ConnectionRoute | null,
): boolean =>
  active !== null && active.target._tag !== "RelayConnectionTarget" && hasRelayRoute(entry);

/** A route's state in one or two words. Null where this device knows nothing about it. */
export function connectionRouteStatus(
  route: ConnectionRoute,
  input: {
    readonly enabled: boolean;
    readonly connected: boolean;
    readonly active: ConnectionRoute | null;
    readonly refusedRouteIds: ReadonlyArray<string>;
    readonly failure: SupervisorConnectionState["lastFailure"];
    /** T3 Connect's own word on the machine's tunnel, null until it was asked. */
    readonly relayStatus: "online" | "offline" | null;
  },
  resolve: M = mSource,
): EnvironmentStatusLine | null {
  const id = connectionRouteId(route.target);
  if (!input.enabled) return { text: resolve(msg("Not used")), tone: "muted" };
  if (input.active !== null && connectionRouteId(input.active.target) === id) {
    return { text: resolve(msg("In use")), tone: "good" };
  }
  if (input.refusedRouteIds.includes(id)) {
    return { text: resolve(msg("Sign-in refused")), tone: "danger" };
  }
  const relay = route.target._tag === "RelayConnectionTarget";
  if (relay && input.relayStatus === "offline") {
    return { text: resolve(msg({ context: "connection status" })`Offline`), tone: "danger" };
  }
  if (input.connected) {
    if (relay && input.relayStatus === null) return null;
    return { text: resolve(msg({ context: "a route that can be used" })`Ready`), tone: "muted" };
  }
  // A failed try went over every route, but the failure only speaks for the kind it names.
  const { failure } = input;
  const unanswered =
    failure !== null &&
    (failure.reason === "network" ||
      failure.reason === "timeout" ||
      failure.reason === "transport" ||
      failure.reason === "remote-unavailable" ||
      failure.reason === "endpoint-unavailable");
  return unanswered && (failure.via === undefined || (failure.via === "relay") === relay)
    ? { text: resolve(msg("No answer")), tone: "danger" }
    : null;
}

export type EnvironmentAction =
  | "pin"
  | "unpin"
  | "rename"
  | "reconnect"
  | "turn-off"
  | "turn-on"
  | "copy-mcp-url"
  | "copy-diagnostics"
  | "remove";

export const ENVIRONMENT_ACTIONS = {
  pin: { title: msg({ context: "verb, keep the environment at the top" })`Pin`, icon: "pin" },
  unpin: { title: msg({ context: "verb, stop keeping at the top" })`Unpin`, icon: "pin.slash" },
  rename: { title: msg("Rename"), icon: "pencil" },
  reconnect: { title: msg("Reconnect"), icon: "arrow.clockwise" },
  "turn-off": { title: msg("Turn off"), icon: "power" },
  "turn-on": { title: msg("Turn on"), icon: "power" },
  "copy-mcp-url": { title: msg("Copy MCP URL"), icon: "doc.on.doc" },
  "copy-diagnostics": { title: msg("Copy diagnostics"), icon: "stethoscope" },
  remove: { title: msg("Remove from this device"), icon: "trash" },
} as const satisfies Record<
  EnvironmentAction,
  { readonly title: string | Msg; readonly icon: string }
>;

interface EnvironmentActionState {
  readonly enabled: boolean;
  readonly pinned: boolean;
  /** False for a server this app can't talk to, whose switch would do nothing. */
  readonly canSwitch: boolean;
}

const switchActions = ({ enabled, canSwitch }: EnvironmentActionState): EnvironmentAction[] =>
  canSwitch ? [enabled ? "turn-off" : "turn-on"] : [];
const pinAction = ({ pinned }: EnvironmentActionState): EnvironmentAction =>
  pinned ? "unpin" : "pin";

/** The swipe actions of a row, the full swipe's first. */
export const environmentSwipeActions = (
  state: EnvironmentActionState,
): ReadonlyArray<EnvironmentAction> => [...switchActions(state), pinAction(state), "remove"];

/** What holding a row offers. */
export const environmentRowActions = (
  state: EnvironmentActionState & { readonly canRename: boolean },
): ReadonlyArray<EnvironmentAction> => [
  pinAction(state),
  ...(state.canRename ? (["rename"] as const) : []),
  ...(state.enabled ? (["reconnect"] as const) : []),
  ...switchActions(state),
  "remove",
];

/** What the environment page's menu offers. */
export const environmentPageActions = (state: {
  readonly enabled: boolean;
  readonly hasMcpUrl: boolean;
  readonly hasDiagnostics: boolean;
}): ReadonlyArray<EnvironmentAction> => [
  ...(state.enabled ? (["reconnect"] as const) : []),
  ...(state.hasMcpUrl ? (["copy-mcp-url"] as const) : []),
  ...(state.hasDiagnostics ? (["copy-diagnostics"] as const) : []),
  "remove",
];

export interface EnvironmentUpdateCheck {
  readonly fromVersion: string;
  readonly targetVersion: string | null;
}

/** Longer text behind a tap. */
export interface EnvironmentNote {
  readonly title: string;
  readonly text: string;
  readonly link?: { readonly title: string; readonly url: string };
}

export interface EnvironmentUpdateView {
  /** The T3 Code row's value, or null before the server said its version. */
  readonly version: string | null;
  readonly note: EnvironmentNote | null;
  /** The update section, only when there is something to do or to know about one. */
  readonly offer: {
    readonly kind: "install" | "running" | "blocked" | "required";
    readonly title: string;
    readonly line: string | null;
    readonly footer: string | null;
    /** Why it can't be or was not installed, behind a tap. */
    readonly problem: string | null;
    readonly targetVersion: string | null;
  } | null;
}

/** What an environment's page says and offers about its T3 Code version. */
export function environmentUpdateView(
  input: {
    readonly config: Pick<ServerConfig, "environment" | "managedPolicy" | "refusedUpdates"> | null;
    readonly connected: boolean;
    /** A server too old for this app: it only answers for an update. */
    readonly outdated: boolean;
    readonly check: EnvironmentUpdateCheck | null;
    readonly checking: boolean;
    readonly checkError: string | null;
    readonly update: ServerUpdateState;
    /** Why this device can't maintain the environment, or null. */
    readonly accessNote: string | null;
  },
  resolve: M = mSource,
): EnvironmentUpdateView {
  const { config, outdated, update } = input;
  const version = (outdated ? null : config?.environment.serverVersion) ?? input.check?.fromVersion;
  const release = input.check !== null && input.check.fromVersion === version ? input.check : null;
  const policy = config?.managedPolicy;
  const denial = managedUpdatesDenial(policy, resolve) ?? null;
  const target = denial === null ? (release?.targetVersion ?? null) : null;
  const upToDate = release !== null && release.targetVersion === null && input.checkError === null;

  const shortVersion = version === undefined ? null : shortReleaseVersion(version);
  const shortTarget = target === null ? null : shortReleaseVersion(target);

  const problemNote = ((): EnvironmentNote | null => {
    if (policy !== undefined) {
      const { organization, supportUrl } = policy;
      return {
        title: resolve(msg`Managed by ${{ organization }}`),
        text: [denial, input.accessNote, input.checkError].filter(Boolean).join("\n\n"),
        ...(supportUrl === undefined
          ? {}
          : { link: { title: resolve(msg`Get help from ${{ organization }}`), url: supportUrl } }),
      };
    }
    if (input.accessNote !== null)
      return { title: resolve(msg("Can't be updated from here")), text: input.accessNote };
    return input.checkError === null
      ? null
      : { title: resolve(msg("Could not check for updates")), text: input.checkError };
  })();
  // The row shows a nightly's short name, so a tap shows the rest of it.
  const note: EnvironmentNote | null =
    version === undefined || version === shortVersion
      ? problemNote
      : {
          ...problemNote,
          title: problemNote?.title ?? "T3 Code",
          text: [version, problemNote?.text].filter(Boolean).join("\n\n"),
        };

  const suffix =
    denial !== null
      ? resolve(msg({ context: "an organization controls this server" })`Managed`)
      : input.checking
        ? resolve(msg("Checking…"))
        : upToDate
          ? resolve(msg("Up to date"))
          : input.checkError !== null
            ? resolve(msg("Not checked"))
            : null;

  const offer = ((): EnvironmentUpdateView["offer"] => {
    const base = { line: null, footer: null, problem: null, targetVersion: target };
    if (update.status === "running") {
      const title =
        update.stage === "resuming"
          ? resolve(msg("Restarting and reconnecting…"))
          : update.stage === "installing"
            ? resolve(msg("Installing update…"))
            : resolve(msg("Downloading update…"));
      return { ...base, kind: "running", title };
    }
    if (!input.connected && !outdated) return null;
    if (target === null || shortTarget === null) {
      if (!outdated) return null;
      return {
        ...base,
        kind: "required",
        title: resolve(msg("Update required")),
        line: input.checking
          ? resolve(msg("Checking for updates…"))
          : upToDate
            ? resolve(msg("No newer version is available yet."))
            : resolve(msg("This app needs a newer T3 Code there.")),
        problem: input.checkError,
      };
    }
    const now =
      shortVersion === null
        ? null
        : shortVersion === shortTarget
          ? resolve(msg("A newer build of this version"))
          : resolve(msg`Now on ${{ version: shortVersion }}`);
    const capabilities = config?.environment.capabilities;
    const refusal =
      (config === null
        ? undefined
        : managedMachineUpdateDenial(
            config,
            capabilities?.serverSelfUpdate === "desktop-managed" ? undefined : target,
            resolve,
          )) ?? refusedUpdateReason(config, target);
    const blocked =
      refusal ??
      (outdated ? null : input.accessNote) ??
      (outdated || (capabilities !== undefined && supportsServerUpdate(capabilities))
        ? null
        : capabilities?.serverSelfUpdate === "desktop-managed"
          ? resolve(msg("Update the desktop app on this machine."))
          : resolve(msg`Update and restart ${{ product: "T3 Code" }} on this machine.`));
    if (blocked !== null) {
      return {
        ...base,
        kind: "blocked",
        title: resolve(msg`Version ${{ version: shortTarget }} is available`),
        line: resolve(msg("Can't be updated from here")),
        problem: blocked,
      };
    }
    const failure = update.status === "failed" ? serverUpdateFailureText(update, resolve) : null;
    return {
      ...base,
      kind: "install",
      title: resolve(msg`Update to ${{ version: shortTarget }}`),
      line: failure === null ? now : resolve(msg("The last try failed")),
      footer:
        capabilities?.serverSelfUpdate === "desktop-managed" && !outdated
          ? resolve(msg("The desktop app on this machine closes and relaunches to update."))
          : resolve(msg("Restarts T3 Code. Running threads may be interrupted.")),
      problem: failure,
    };
  })();

  return {
    version:
      shortVersion === null || suffix === null ? shortVersion : `${shortVersion} · ${suffix}`,
    note,
    offer,
  };
}

/** Pinned environments first, then the others, each in the saved order. */
export function groupEnvironments<Item>(
  items: Iterable<Item>,
  isPinned: (item: Item) => boolean,
): { readonly pinned: ReadonlyArray<Item>; readonly others: ReadonlyArray<Item> } {
  const pinned: Item[] = [];
  const others: Item[] = [];
  for (const item of items) (isPinned(item) ? pinned : others).push(item);
  return { pinned, others };
}
