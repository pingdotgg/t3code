import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult } from "@t3tools/contracts/git";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MarkedText } from "../errors/translatable.ts";
import type { ConnectionRegistration } from "../connection/catalog.ts";
import type { DeferredShellSnapshot } from "../state/shellPullRequests.ts";
import type { ConnectionTarget, PersistedConnectionTarget } from "../connection/model.ts";
import type { ShellCacheOrigin } from "./orchestrationCache.ts";

export type { ShellCacheOrigin };

export interface CachedShellSnapshot extends DeferredShellSnapshot {
  readonly origin?: ShellCacheOrigin;
  /**
   * Set when these are only the rows a list draws. Reads the stored shell they were taken from,
   * which has the rest: pull request links, open counts and archived threads. None when it is gone.
   * Until this has run, saving these rows would lose what they leave out.
   */
  readonly loadFull?: Effect.Effect<Option.Option<OrchestrationV2ShellSnapshot>>;
}

/** A config named by its digest, for a host to confirm before anything reads it. */
export interface KnownServerConfig {
  readonly digest: string;
  /** Can give a config with another digest, or none, if this app cannot read all of what it stored. */
  readonly load: Effect.Effect<Option.Option<ServerConfig>, ConnectionPersistenceError>;
}

export class ConnectionPersistenceError extends Schema.TaggedError<ConnectionPersistenceError>()(
  "ConnectionPersistenceError",
  {
    operation: Schema.Literals([
      "list-targets",
      "list-disabled-targets",
      "list-pinned-targets",
      "register-connection",
      "set-connection-routes",
      "remove-connection",
      "set-connection-enabled",
      "set-connection-pinned",
      "load-shell",
      "save-shell",
      "load-thread",
      "save-thread",
      "remove-thread",
      "load-server-config",
      "save-server-config",
      "load-vcs-refs",
      "save-vcs-refs",
      "remove-vcs-refs",
      "clear-vcs-refs",
      "clear-environment",
    ]),
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
  },
) {}

export class ConnectionTargetStore extends Context.Service<
  ConnectionTargetStore,
  {
    /** As stored now, with what other tabs saved. */
    readonly list: Effect.Effect<ReadonlyArray<ConnectionTarget>, ConnectionPersistenceError>;
    readonly listDisabled: Effect.Effect<ReadonlyArray<EnvironmentId>, ConnectionPersistenceError>;
    /** Environments removed on this device and not registered again since. */
    readonly listRemoved: Effect.Effect<ReadonlyArray<EnvironmentId>, ConnectionPersistenceError>;
    /** Environments dropped with `connectOnly` and not registered again since. */
    readonly listUnlisted: Effect.Effect<ReadonlyArray<EnvironmentId>, ConnectionPersistenceError>;
    readonly listPinned: Effect.Effect<ReadonlyArray<EnvironmentId>, ConnectionPersistenceError>;
    readonly listLastConnectedRoutes: Effect.Effect<
      ReadonlyMap<EnvironmentId, string>,
      ConnectionPersistenceError
    >;
  }
>()("@t3tools/client-runtime/platform/persistence/ConnectionTargetStore") {}

export interface ConnectionRemovalOptions {
  readonly preservePin?: boolean;
  readonly connectOnly?: boolean;
  /** Also drop addresses paired with a code issued by the previous account. */
  readonly includeConnectPairings?: boolean;
  /** For connectOnly, recheck the saved routes at write time in case another window replaced them. */
  readonly onlyIfRoutesMatch?: (routes: ReadonlyArray<PersistedConnectionTarget>) => boolean;
}

export class ConnectionRegistrationStore extends Context.Service<
  ConnectionRegistrationStore,
  {
    /**
     * Records of routes missing from `routes` are dropped.
     */
    readonly register: (
      registration: ConnectionRegistration,
      routes: ReadonlyArray<PersistedConnectionTarget>,
      sshTunnelClaim?: string,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * `routes` must not be empty.
     */
    readonly setRoutes: (
      environmentId: EnvironmentId,
      routes: ReadonlyArray<PersistedConnectionTarget>,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * `connectOnly` drops just the T3 Connect routes. It is decided on the stored routes, so one
     * that another tab saved stays. Without any left it is recorded in `listUnlisted` instead.
     */
    readonly remove: (
      environmentId: EnvironmentId,
      options?: ConnectionRemovalOptions,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly setEnabled: (
      environmentId: EnvironmentId,
      enabled: boolean,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /** Empties `listRemoved` and `listUnlisted`. */
    readonly forgetRemoved: Effect.Effect<void, ConnectionPersistenceError>;
    readonly setPinned: (
      environmentId: EnvironmentId,
      pinned: boolean,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly setLastConnectedRoute: (
      environmentId: EnvironmentId,
      routeId: string | null,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
  }
>()("@t3tools/client-runtime/platform/persistence/ConnectionRegistrationStore") {}

export class EnvironmentCacheStore extends Context.Service<
  EnvironmentCacheStore,
  {
    readonly loadShell: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<CachedShellSnapshot>, ConnectionPersistenceError>;
    /** `origin` only when the rows descend from a server snapshot. */
    readonly saveShell: (
      environmentId: EnvironmentId,
      snapshot: OrchestrationV2ShellSnapshot,
      origin?: ShellCacheOrigin,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly loadThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<
      Option.Option<OrchestrationV2ThreadDetailSnapshot>,
      ConnectionPersistenceError
    >;
    readonly saveThread: (
      environmentId: EnvironmentId,
      snapshot: OrchestrationV2ThreadDetailSnapshot,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * Saves a copy fetched for a thread nobody is reading. It writes only while
     * `wanted()` holds and the stored copy is absent, has a lower sequence, or has another
     * `eventLogId`, all checked at the write, and never removes a copy. Returns whether it wrote.
     */
    readonly saveThreadIfNewer: (
      environmentId: EnvironmentId,
      snapshot: OrchestrationV2ThreadDetailSnapshot,
      wanted: () => boolean,
    ) => Effect.Effect<boolean, ConnectionPersistenceError>;
    readonly removeThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly loadServerConfig: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<ServerConfig>, ConnectionPersistenceError>;
    /** The newest config of the environment, when its digest is known without reading it. */
    readonly knownServerConfig?: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<KnownServerConfig | undefined>;
    /**
     * For one session: takes each config its host sends, so that a reconnect can name it before it
     * is saved. Takes none once the environment is cleared.
     */
    readonly keepServerConfigs?: (environmentId: EnvironmentId) => (config: ServerConfig) => void;
    readonly saveServerConfig: (
      environmentId: EnvironmentId,
      config: ServerConfig,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * Query-specific lists are not cached because they are incomplete and unsafe
     * to present as a full picker.
     */
    readonly loadVcsRefs: (
      environmentId: EnvironmentId,
      cwd: string,
    ) => Effect.Effect<Option.Option<VcsListRefsResult>, ConnectionPersistenceError>;
    readonly saveVcsRefs: (
      environmentId: EnvironmentId,
      cwd: string,
      refs: VcsListRefsResult,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly removeVcsRefs: (
      environmentId: EnvironmentId,
      cwd: string,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * Git ref mutations are repository-wide, and linked worktrees may have
     * cached the same refs under different working-directory keys.
     */
    readonly clearVcsRefs: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly clear: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
  }
>()("@t3tools/client-runtime/platform/persistence/EnvironmentCacheStore") {}

export class EnvironmentOwnedDataCleanup extends Context.Reference<{
  readonly clear: (environmentId: EnvironmentId) => Effect.Effect<void>;
}>("@t3tools/client-runtime/platform/persistence/EnvironmentOwnedDataCleanup", {
  defaultValue: () => ({
    clear: () => Effect.void,
  }),
}) {}
