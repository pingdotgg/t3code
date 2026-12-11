import type {
  ChatGptReconnectProfile,
  ChatGptTransferredProfile,
  ProviderAuthRespondInput,
  ProviderAuthState,
  ProviderSetupError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import * as ProviderHost from "./ProviderHost.ts";

const refreshersByHost = new WeakMap<
  ProviderHost.ProviderHost["Service"],
  Map<string, Set<Effect.Effect<void>>>
>();

// Invalidation stops sessions before a CLI changes credentials. Refresh peers after it writes.
export const makeSharedCredentialRefresh = Effect.fn("ProviderAuth.makeSharedCredentialRefresh")(
  function* (key: string, refresh: Effect.Effect<void>) {
    const host = yield* ProviderHost.ProviderHost;
    const byKey = refreshersByHost.get(host) ?? new Map<string, Set<Effect.Effect<void>>>();
    refreshersByHost.set(host, byKey);
    const peers = byKey.get(key) ?? new Set<Effect.Effect<void>>();
    byKey.set(key, peers);
    peers.add(refresh);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        peers.delete(refresh);
        if (peers.size === 0) byKey.delete(key);
      }),
    );
    return Effect.suspend(() =>
      Effect.forEach([...peers], (run) => run, { concurrency: "unbounded", discard: true }),
    );
  },
);

export interface ProviderAuthController {
  readonly credentialBinding?: { readonly owner: "provider" | "t3"; readonly key: string };
  readonly reconnectProfile?: (
    methodId: string,
  ) => Effect.Effect<ChatGptReconnectProfile | null, ProviderSetupError>;
  readonly importProfile?: (
    profile: ChatGptTransferredProfile,
    stopSessions: Effect.Effect<void, ProviderSetupError>,
  ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
  readonly adoptCredentials?: (
    update: Effect.Effect<void, ProviderSetupError>,
    stopSessions: Effect.Effect<void, ProviderSetupError>,
  ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
  readonly isChangingCredentials?: Effect.Effect<boolean>;
  readonly invalidate?: Effect.Effect<void>;
  readonly refreshMethods?: Effect.Effect<void>;
  readonly removeMethod?: (
    methodId: string,
  ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
  readonly withAccess?: <A, E, R>(
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderSetupError, R | Scope.Scope>;
  readonly start: (
    ownerSessionId: string,
    stopSessions?: Effect.Effect<void, ProviderSetupError>,
    methodId?: string,
    returnUrl?: string,
    callbackMode?: "server" | "client",
    stopInstanceSessions?: Effect.Effect<void, ProviderSetupError>,
  ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
  readonly complete: (
    ownerSessionId: string,
    input: { readonly flowId: string; readonly callbackUrl: string },
  ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
  readonly cancel: (
    ownerSessionId: string,
    flowId: string,
  ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
  readonly respond?: (
    ownerSessionId: string,
    input: ProviderAuthRespondInput,
  ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
  readonly logout: (
    stopSessions: Effect.Effect<void, ProviderSetupError>,
    stopInstanceSessions?: Effect.Effect<void, ProviderSetupError>,
  ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
  readonly subscribe: (ownerSessionId: string) => Stream.Stream<ProviderAuthState>;
  readonly isLogoutPrompt?: (text: string, hasAttachments: boolean) => boolean;
}
