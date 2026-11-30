import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderSessionWarmup from "./ProviderSessionWarmup.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const threadId = ThreadId.make("thread-warmup");
const instanceId = ProviderInstanceId.make("claudeAgent");
const driver = ProviderDriverKind.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread-warmup");
const providerSessionId = ProviderSessionId.make("provider-session-warmup");
const modelSelection = { instanceId, model: "claude-opus-5-5" };
const now = DateTime.makeUnsafe("2026-11-30T08:00:00Z");
const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
} satisfies ProviderAdapter.ProviderAdapterV2RuntimePolicy;

const thread: OrchestrationV2AppThread = {
  id: threadId,
  projectId: ProjectId.make("project"),
  title: "Voice thread",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: providerThreadId,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: now,
  deletedAt: null,
};

const providerThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver, nativeId: "native-session", strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  contextUsage: null,
  nativeMetadata: null,
  goal: null,
  createdAt: now,
  updatedAt: now,
};

const context = (
  overrides: {
    readonly thread?: Partial<OrchestrationV2AppThread>;
    readonly providerThread?: Partial<OrchestrationV2ProviderThread>;
  } = {},
): ProjectionStore.ProjectionThreadProviderContext => ({
  thread: { ...thread, ...overrides.thread },
  providerSessions: [],
  providerThreads: [{ ...providerThread, ...overrides.providerThread }],
});

it("warms the provider thread the next turn resumes", () => {
  const target = ProviderSessionWarmup.warmableProviderThread(context());
  assert.strictEqual(target?.providerSessionId, providerSessionId);
  assert.strictEqual(target?.nativeId, "native-session");
});

it.each([
  ["an archived thread", { thread: { archivedAt: now } }],
  ["a thread without a conversation yet", { providerThread: { nativeThreadRef: null } }],
  ["a provider thread without a session", { providerThread: { providerSessionId: null } }],
  ["a broken native thread", { providerThread: { status: "error" as const } }],
  [
    "a thread switched to another provider",
    { thread: { modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "x" } } },
  ],
] as const)("leaves %s to its next turn", (_name, overrides) => {
  assert.isUndefined(ProviderSessionWarmup.warmableProviderThread(context(overrides)));
});

it.effect("opens the session in the background and only once while it opens", () =>
  Effect.gen(function* () {
    const opened =
      yield* Deferred.make<
        Parameters<ProviderSessionManager.ProviderSessionManagerV2Shape["open"]>[0]
      >();
    const release = yield* Deferred.make<void>();
    let opens = 0;
    const layer = ProviderSessionWarmup.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadProviderContext: () => Effect.succeed(context()),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            get: () => Effect.succeedNone,
            open: (input) => {
              opens++;
              return Deferred.succeed(opened, input).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.die("unused runtime")),
              );
            },
          }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({
            resolve: () => Effect.succeed(runtimePolicy),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const warmup = yield* ProviderSessionWarmup.ProviderSessionWarmup;
      yield* warmup.warm(threadId);
      const input = yield* Deferred.await(opened);
      yield* warmup.warm(threadId);
      assert.strictEqual(opens, 1);
      assert.strictEqual(input.providerSessionId, providerSessionId);
      assert.strictEqual(input.initialNativeThreadId, "native-session");
      assert.deepStrictEqual(input.runtimePolicy, runtimePolicy);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.provide(layer));
  }),
);
