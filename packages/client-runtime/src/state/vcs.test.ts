import {
  EnvironmentId,
  WS_METHODS,
  type VcsListRefsInput,
  type VcsListRefsResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { makeCachedVcsRefsChanges } from "./vcs.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("env-vcs-refs"),
  label: "Refs test",
  httpBaseUrl: "https://refs.example.test",
  wsBaseUrl: "wss://refs.example.test",
});

const REFS: VcsListRefsResult = {
  refs: [
    { name: "main", isRemote: false, current: true, isDefault: true, worktreePath: null },
  ] as unknown as VcsListRefsResult["refs"],
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: 1,
};

const makeHarness = Effect.fn(function* () {
  const session: RpcSession = {
    client: {
      [WS_METHODS.vcsListRefs]: () => Effect.succeed(REFS),
    } as unknown as WsRpcProtocolClient,
    initialConfig: Effect.never,
    subscribeServerConfig: () => Stream.empty,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.some(session)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  // Mobile defers cache writes while a list is marked scrolling (environment-cache-store.ts);
  // on Android that mark can stay set, so the write never finishes.
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    saveThreadIfNewer: () => Effect.succeed(false),
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.never,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const registry = AtomRegistry.make();
  const firstRefs = (input: VcsListRefsInput) =>
    makeCachedVcsRefsChanges(input, 0, registry).pipe(
      Effect.flatMap(Stream.runHead),
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.provideService(Persistence.EnvironmentCacheStore, cache),
      Effect.timeoutOption("1 second"),
      Effect.map(Option.flatten),
    );
  return { firstRefs };
});

describe("makeCachedVcsRefsChanges", () => {
  it.live("shows refs the server returned while the cache write is still pending", () =>
    Effect.gen(function* () {
      const { firstRefs } = yield* makeHarness();
      const refs = yield* firstRefs({ cwd: "/repo", limit: 100 });
      expect(Option.getOrNull(refs)).toEqual(REFS);
    }),
  );
});
