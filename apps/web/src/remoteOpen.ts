import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  type ConnectionRoute,
  type ConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  REMOTE_CAPABLE_EDITOR_IDS,
  type EditorId,
  type RemoteOpenTarget,
} from "@t3tools/contracts/editor";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";

import { browserClientOs, type BrowserIdentity } from "~/connection/clientMetadata";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isLoopbackHostname } from "~/environments/primary/target";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { environmentSession } from "~/state/session";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";

export interface RemoteOpenHost {
  readonly kind: "ssh-alias" | RemoteOpenTarget["kind"];
  readonly host: string;
  readonly username?: string;
}

export type RemoteOpenState =
  | { readonly mode: "local-exec" }
  | { readonly mode: "remote-links"; readonly host: RemoteOpenHost }
  | { readonly mode: "remote-unavailable" };

export type RemoteOpenMode = RemoteOpenState["mode"];

export interface RemoteOpenResolution {
  readonly state: RemoteOpenState;
  readonly isResolved: boolean;
}

const LOCAL_EXEC: RemoteOpenState = { mode: "local-exec" };
const REMOTE_UNAVAILABLE: RemoteOpenState = { mode: "remote-unavailable" };

interface RouteRemoteOpenResolution extends RemoteOpenResolution {
  readonly connectedRouteId: string | null;
}

const UNRESOLVED_REMOTE_OPEN: RouteRemoteOpenResolution = {
  state: LOCAL_EXEC,
  isResolved: false,
  connectedRouteId: null,
};

function parseHostname(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function sshTargetOf(route: ConnectionRoute | undefined) {
  const profile = route === undefined ? null : Option.getOrNull(route.profile);
  return profile?._tag === "SshConnectionProfile" && profile.target.alias.length > 0
    ? profile.target
    : null;
}

function firstSshTarget(routes: ReadonlyArray<ConnectionRoute>) {
  for (const route of routes) {
    const target = sshTargetOf(route);
    if (target !== null) return target;
  }
  return null;
}

export function resolveRemoteOpenState(input: {
  readonly target: ConnectionTarget | null;
  /** The environment's saved routes, preferred route first. */
  readonly routes: ReadonlyArray<ConnectionRoute>;
  /** The route the client is connected through, which need not be the preferred one. */
  readonly connectedRouteId: string | null;
  readonly remoteOpenTargets: ReadonlyArray<RemoteOpenTarget> | undefined;
  readonly isDesktopRenderer: boolean;
  readonly hostEnvironmentId: string | null;
}): RemoteOpenState {
  const { target } = input;
  if (target === null || target.environmentId === input.hostEnvironmentId) {
    return LOCAL_EXEC;
  }
  const connectedRoute = input.routes.find(
    (route) => connectionRouteId(route.target) === input.connectedRouteId,
  );
  if (connectedRoute !== undefined && connectionRouteKind(connectedRoute) === "loopback") {
    return LOCAL_EXEC;
  }
  if (target._tag === "PrimaryConnectionTarget") {
    // Desktop owns its primary even at a non-loopback WSL2 NAT address.
    if (input.isDesktopRenderer) {
      return LOCAL_EXEC;
    }
    const hostname = parseHostname(target.httpBaseUrl);
    if (hostname !== null && isLoopbackHostname(hostname)) {
      return LOCAL_EXEC;
    }
  } else if (isDesktopLocalConnectionTarget(target)) {
    return LOCAL_EXEC;
  }

  const sshTarget = sshTargetOf(connectedRoute) ?? firstSshTarget(input.routes);
  if (sshTarget !== null) {
    const { alias } = sshTarget;
    const userSeparator = alias.lastIndexOf("@");
    const host = userSeparator === -1 ? alias : alias.slice(userSeparator + 1);
    const username =
      sshTarget.username?.trim() || (userSeparator === -1 ? null : alias.slice(0, userSeparator));
    return {
      mode: "remote-links",
      host: {
        kind: "ssh-alias",
        host,
        ...(username === null ? {} : { username }),
      },
    };
  }
  const advertised = input.remoteOpenTargets?.[0];
  if (advertised !== undefined) {
    return { mode: "remote-links", host: advertised };
  }
  return REMOTE_UNAVAILABLE;
}

function remoteOpenStatesEqual(previous: RemoteOpenState, next: RemoteOpenState): boolean {
  if (previous.mode !== next.mode) return false;
  if (previous.mode !== "remote-links" || next.mode !== "remote-links") return true;
  return (
    previous.host.kind === next.host.kind &&
    previous.host.host === next.host.host &&
    previous.host.username === next.host.username
  );
}

// Config pushes recreate presentations; preserve equal resolutions to avoid re-rendering file links.
// Kept alive and eager so the last connected route outlives the views, and removal clears it.
const remoteOpenResolutionAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): RouteRemoteOpenResolution => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    const entry = presentation?.entry ?? null;
    if (entry === null) {
      return UNRESOLVED_REMOTE_OPEN;
    }
    const previous = Option.getOrNull(get.self<RouteRemoteOpenResolution>());
    const routes = connectionRoutes(entry);
    const connection = Option.getOrNull(
      get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
    // Attempts publish their candidate before it connects, so only a live session moves the route.
    const isConnected = AsyncResult.getOrElse(
      get(environmentSession.transportSessionAtom(environmentId)),
      () => Option.none(),
    ).pipe(Option.isSome);
    const retainedRouteId = previous?.connectedRouteId ?? null;
    const connectedRouteId =
      isConnected && connection !== null
        ? connectionRouteId(connection.target)
        : routes.some((route) => connectionRouteId(route.target) === retainedRouteId)
          ? retainedRouteId
          : null;
    const next: RouteRemoteOpenResolution = {
      state: resolveRemoteOpenState({
        target: entry.target,
        routes,
        connectedRouteId,
        remoteOpenTargets: presentation?.serverConfig?.remoteOpenTargets,
        isDesktopRenderer: window.desktopBridge !== undefined,
        hostEnvironmentId: get(hostEnvironmentIdAtom),
      }),
      isResolved: true,
      connectedRouteId,
    };
    return previous !== null &&
      previous.isResolved &&
      previous.connectedRouteId === connectedRouteId &&
      remoteOpenStatesEqual(previous.state, next.state)
      ? previous
      : next;
  }).pipe(
    Atom.keepAlive,
    Atom.setLazy(false),
    Atom.withLabel(`remote-open-resolution:${environmentId}`),
  ),
);

const UNRESOLVED_REMOTE_OPEN_ATOM = Atom.make(UNRESOLVED_REMOTE_OPEN);

export function useRemoteOpenResolution(environmentId: EnvironmentId | null): RemoteOpenResolution {
  return useAtomValue(
    environmentId === null ? UNRESOLVED_REMOTE_OPEN_ATOM : remoteOpenResolutionAtom(environmentId),
  );
}

export function useRemoteOpenState(environmentId: EnvironmentId | null): RemoteOpenState {
  return useRemoteOpenResolution(environmentId).state;
}

export function readRemoteOpenState(environmentId: EnvironmentId): RemoteOpenState {
  return appAtomRegistry.get(remoteOpenResolutionAtom(environmentId)).state;
}

const REMOTE_FALLBACK_EDITORS: ReadonlyArray<EditorId> = ["vscode"];

// Phone and tablet browsers have no desktop editor to receive a vscode:// remote link.
export function remoteFallbackEditors(identity: BrowserIdentity): ReadonlyArray<EditorId> {
  const os = browserClientOs(identity);
  return os === "iOS" || os === "Android" ? [] : REMOTE_FALLBACK_EDITORS;
}

// Probed once per page: installed editors rarely change, and the probe spawns processes.
const remoteCapableEditorsAtom = Atom.make((get): ReadonlyArray<EditorId> => {
  const probe = window.desktopBridge?.probeRemoteEditors;
  probe?.().then(
    (ids) => {
      const remoteCapable = ids.filter((id) => REMOTE_CAPABLE_EDITOR_IDS.includes(id));
      if (remoteCapable.length > 0) get.setSelf(remoteCapable);
    },
    () => undefined,
  );
  return remoteFallbackEditors(navigator);
}).pipe(Atom.keepAlive, Atom.withLabel("remote-capable-editors"));

export function useRemoteCapableEditors(): ReadonlyArray<EditorId> {
  return useAtomValue(remoteCapableEditorsAtom);
}

/** Resolves false when the desktop refuses the URL, including unsupported editor schemes. */
export async function openRemoteEditorUrl(url: string): Promise<boolean> {
  const bridge = window.desktopBridge;
  if (bridge !== undefined) {
    try {
      return await bridge.openExternal(url);
    } catch {
      return false;
    }
  }
  window.location.assign(url);
  return true;
}

const REMOTE_OPEN_HINT_KEY = "t3code:remote-open-hint-seen";

export function useRemoteOpenHint(): readonly [seen: boolean, markSeen: () => void] {
  const [seen, setSeen] = useLocalStorage(REMOTE_OPEN_HINT_KEY, false, Schema.Boolean);
  return [seen, () => setSeen(true)] as const;
}
