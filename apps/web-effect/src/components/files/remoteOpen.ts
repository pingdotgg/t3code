import {
  connectionRoutes,
  EnvironmentRegistry,
  type ConnectionRoute,
  type ConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EditorId, REMOTE_CAPABLE_EDITOR_IDS, RemoteOpenTarget } from "@t3tools/contracts/editor";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Command from "effect/ui/Command";
import * as Query from "effect/ui/Query";

import { desktopBridge, isElectron } from "../../lib/desktop.ts";
import { storedJson } from "../../lib/storage.ts";
import { browserClientOs, type BrowserIdentity } from "../../services/connection/clientMetadata.ts";
import { desktopLocalConnectionId, hostEnvironmentId } from "../../services/connection/desktop.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";

/** apps/web's remoteOpen: how an editor reaches files on an environment this client is not on. */
export const RemoteOpenHost = Schema.Struct({
  kind: Schema.Literals(["ssh-alias", "tailscale", "mdns"]),
  host: Schema.String,
  username: Schema.optionalKey(Schema.String),
});
export type RemoteOpenHost = typeof RemoteOpenHost.Type;

export const RemoteOpenState = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("local-exec") }),
  Schema.Struct({ mode: Schema.Literal("remote-links"), host: RemoteOpenHost }),
  Schema.Struct({ mode: Schema.Literal("remote-unavailable") }),
]);
export type RemoteOpenState = typeof RemoteOpenState.Type;

const LOCAL_EXEC: RemoteOpenState = { mode: "local-exec" };
const REMOTE_UNAVAILABLE: RemoteOpenState = { mode: "remote-unavailable" };
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);
const DESKTOP_LOCAL_PREFIX = desktopLocalConnectionId("");

const isLoopbackHostname = (hostname: string) =>
  LOOPBACK_HOSTNAMES.has(
    hostname
      .trim()
      .toLowerCase()
      .replace(/^\[(.*)\]$/, "$1"),
  );

const parseHostname = (url: string) => URL.parse(url)?.hostname ?? null;

const firstSshTarget = (routes: ReadonlyArray<ConnectionRoute>) => {
  for (const route of routes) {
    const profile = Option.getOrNull(route.profile);
    if (profile?._tag === "SshConnectionProfile" && profile.target.alias.length > 0) {
      return profile.target;
    }
  }
  return null;
};

/** apps/web's resolveRemoteOpenState. */
export function resolveRemoteOpenState(input: {
  readonly target: ConnectionTarget | null;
  /** The environment's saved routes, preferred route first. */
  readonly routes: ReadonlyArray<ConnectionRoute>;
  readonly remoteOpenTargets: ReadonlyArray<RemoteOpenTarget> | undefined;
  readonly isDesktopRenderer: boolean;
  readonly hostEnvironmentId: string | null;
}): RemoteOpenState {
  const { target } = input;
  if (target === null || target.environmentId === input.hostEnvironmentId) return LOCAL_EXEC;
  if (target._tag === "PrimaryConnectionTarget") {
    // Desktop owns its primary even at a non-loopback WSL2 NAT address.
    if (input.isDesktopRenderer) return LOCAL_EXEC;
    const hostname = parseHostname(target.httpBaseUrl);
    if (hostname !== null && isLoopbackHostname(hostname)) return LOCAL_EXEC;
  } else if (
    target._tag === "BearerConnectionTarget" &&
    target.connectionId.startsWith(DESKTOP_LOCAL_PREFIX)
  ) {
    return LOCAL_EXEC;
  }

  const sshTarget = firstSshTarget(input.routes);
  if (sshTarget !== null) {
    const { alias } = sshTarget;
    const userSeparator = alias.lastIndexOf("@");
    const host = userSeparator === -1 ? alias : alias.slice(userSeparator + 1);
    const username =
      sshTarget.username?.trim() || (userSeparator === -1 ? null : alias.slice(0, userSeparator));
    return {
      mode: "remote-links",
      host: { kind: "ssh-alias", host, ...(username === null ? {} : { username }) },
    };
  }
  const advertised = input.remoteOpenTargets?.[0];
  return advertised === undefined ? REMOTE_UNAVAILABLE : { mode: "remote-links", host: advertised };
}

const sameState = (a: RemoteOpenState, b: RemoteOpenState) =>
  a.mode === "remote-links" && b.mode === "remote-links"
    ? a.host.kind === b.host.kind &&
      a.host.host === b.host.host &&
      a.host.username === b.host.username
    : a.mode === b.mode;

/**
 * One environment's open mode, from its saved connection and the targets its server advertises.
 * Until the registry names the environment, editors run on the server as before.
 */
export class LiveRemoteOpen extends Query.StreamService<LiveRemoteOpen>()("files/LiveRemoteOpen", {
  args: {
    environmentId: EnvironmentId,
    remoteOpenTargets: Schema.Array(RemoteOpenTarget),
  },
  success: Schema.Struct({ state: RemoteOpenState, label: Schema.NullOr(Schema.String) }),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // Hosts without client-runtime's registry (component tests) have no remote environments.
      const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
      const hostId =
        desktopBridge === undefined
          ? Effect.succeed(Option.none<EnvironmentId>())
          : hostEnvironmentId(desktopBridge);
      return ({ environmentId, remoteOpenTargets }) =>
        Option.match(registry, {
          onNone: () => Stream.succeed({ state: LOCAL_EXEC, label: null }),
          onSome: (registry) =>
            Stream.unwrap(
              Effect.map(hostId, (host) =>
                SubscriptionRef.changes(registry.entries).pipe(
                  Stream.map((entries) => {
                    const entry = entries.get(environmentId);
                    return entry === undefined
                      ? { state: LOCAL_EXEC, label: null }
                      : {
                          state: resolveRemoteOpenState({
                            target: entry.target,
                            routes: connectionRoutes(entry),
                            remoteOpenTargets,
                            isDesktopRenderer: isElectron,
                            hostEnvironmentId: Option.getOrNull(host),
                          }),
                          label: entry.target.label,
                        };
                  }),
                  Stream.changesWith((a, b) => a.label === b.label && sameState(a.state, b.state)),
                ),
              ),
            ),
        });
    }),
  );
}

/**
 * apps/web's isClientHostEnvironment: the environment runs on the machine this app runs on, so
 * its files need no download limit. The desktop app's own environment, and a primary served from
 * this device (the desktop's at any address, a browser's at loopback).
 */
export function isClientHostEnvironment(input: {
  readonly environmentId: EnvironmentId;
  readonly hostEnvironmentId: string | null;
  readonly target: ConnectionTarget | null;
  readonly isDesktopRenderer: boolean;
}): boolean {
  if (input.isDesktopRenderer && input.environmentId === input.hostEnvironmentId) return true;
  if (input.target?._tag !== "PrimaryConnectionTarget") return false;
  if (input.isDesktopRenderer) return true;
  const hostname = parseHostname(input.target.httpBaseUrl);
  return hostname !== null && isLoopbackHostname(hostname);
}

/** Whether an environment runs on this machine; see `isClientHostEnvironment`. */
export class LiveClientHostEnvironment extends Query.StreamService<LiveClientHostEnvironment>()(
  "files/LiveClientHostEnvironment",
  { args: { environmentId: EnvironmentId }, success: Schema.Boolean },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
      const hostId =
        desktopBridge === undefined
          ? Effect.succeed(Option.none<EnvironmentId>())
          : hostEnvironmentId(desktopBridge);
      return ({ environmentId }) =>
        Option.match(registry, {
          onNone: () => Stream.succeed(false),
          onSome: (registry) =>
            Stream.unwrap(
              Effect.map(hostId, (host) =>
                SubscriptionRef.changes(registry.entries).pipe(
                  Stream.map((entries) =>
                    isClientHostEnvironment({
                      environmentId,
                      hostEnvironmentId: Option.getOrNull(host),
                      target: entries.get(environmentId)?.target ?? null,
                      isDesktopRenderer: isElectron,
                    }),
                  ),
                  Stream.changes,
                ),
              ),
            ),
        });
    }),
  );
}

const REMOTE_FALLBACK_EDITORS: ReadonlyArray<EditorId> = ["vscode"];

/** Phone and tablet browsers have no desktop editor to receive a vscode:// remote link. */
export const remoteFallbackEditors = (identity: BrowserIdentity): ReadonlyArray<EditorId> => {
  const os = browserClientOs(identity);
  return os === "iOS" || os === "Android" ? [] : REMOTE_FALLBACK_EDITORS;
};

const browserIdentity = (): BrowserIdentity =>
  typeof navigator === "undefined" ? { userAgent: "", platform: "", maxTouchPoints: 0 } : navigator;

/** Editors on this machine that open remote links: desktop probes its PATH, a browser guesses. */
export class GetRemoteCapableEditors extends Query.Service<GetRemoteCapableEditors>()(
  "files/GetRemoteCapableEditors",
  { args: {}, success: Schema.Array(EditorId), staleTime: "Infinity" },
) {
  static readonly layer = this.toLayer(() => {
    const fallback = remoteFallbackEditors(browserIdentity());
    const probe = desktopBridge?.probeRemoteEditors;
    return probe === undefined
      ? Effect.succeed(fallback)
      : Effect.tryPromise({
          try: () => probe(),
          catch: (cause) =>
            new DesktopHost.DesktopHostCallError({ operation: "probe remote editors", cause }),
        }).pipe(
          Effect.map((ids) => ids.filter((id) => REMOTE_CAPABLE_EDITOR_IDS.includes(id))),
          Effect.map((ids) => (ids.length > 0 ? ids : fallback)),
          // A probe that fails leaves the browser's guess, as apps/web's.
          Effect.orElseSucceed(() => fallback),
        );
  });
}

/** Resolves false when the desktop refuses the URL, including unsupported editor schemes. */
export class OpenRemoteEditorUrl extends Command.Service<OpenRemoteEditorUrl>()(
  "files/OpenRemoteEditorUrl",
  { args: { url: Schema.String }, success: Schema.Boolean },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ url }) =>
        host.openExternal(url).pipe(
          Effect.catchTags({
            DesktopHostUnavailableError: () =>
              Effect.sync(() => {
                window.location.assign(url);
                return true;
              }),
          }),
          Effect.orElseSucceed(() => false),
        );
    }),
  );
}

/** apps/web's one-time "Opens over SSH" hint, hidden once a remote link opened. */
export const storedRemoteOpenHintSeen = storedJson("t3code:remote-open-hint-seen", Schema.Boolean);
