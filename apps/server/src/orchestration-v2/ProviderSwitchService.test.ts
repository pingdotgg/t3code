import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  WorkspaceRootId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as ProviderSwitch from "./ProviderSwitchService.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { workspaceFixture } from "./testkit/workspaceFixtures.ts";

const driver = ProviderDriverKind.make("codex");
const currentInstanceId = ProviderInstanceId.make("codex_primary");
const singleRootInstanceId = ProviderInstanceId.make("codex_single_root");
const multiRootInstanceId = ProviderInstanceId.make("codex_multi_root");
const currentSessionId = ProviderSessionId.make("session_primary");
const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const capabilitiesWithoutModelSwitch = {
  ...CodexProviderCapabilitiesV2,
  sessions: {
    ...CodexProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: false,
  },
};
const singleRootCapabilities = {
  ...capabilitiesWithoutModelSwitch,
  workspace: { multipleRoots: false, readOnlyRoots: false },
};

function projection(): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: ThreadId.make("thread_switch_service"),
      modelSelection: { instanceId: currentInstanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      worktreePath: "/repo",
    },
    providerSessions: [
      {
        id: currentSessionId,
        providerInstanceId: currentInstanceId,
        status: "ready",
        cwd: "/repo",
        capabilities: capabilitiesWithoutModelSwitch,
        updatedAt: now,
      },
    ],
    providerThreads: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

function multiRootProjection(): OrchestrationV2ThreadProjection {
  const base = projection();
  return {
    ...base,
    thread: { ...base.thread, workspace: workspaceFixture() },
  } as OrchestrationV2ThreadProjection;
}

function configOnlyMultiRootProjection(): OrchestrationV2ThreadProjection {
  const base = projection();
  const root = (name: string) => ({
    id: WorkspaceRootId.make(name),
    alias: name,
    sourcePath: `/repos/${name}`,
    description: "",
    defaultSelected: true,
    accessIntent: "write" as const,
  });
  return {
    ...base,
    thread: {
      ...base.thread,
      workspace: undefined,
      workspaceConfiguration: {
        version: 1,
        primaryRootId: WorkspaceRootId.make("frontend"),
        roots: [root("frontend"), root("backend")],
      },
    },
  } as OrchestrationV2ThreadProjection;
}

function deadSessionRecord(
  id: string,
  status: "stopped" | "error",
  updatedAt: DateTime.Utc = DateTime.add(now, { seconds: 1 }),
) {
  return {
    ...projection().providerSessions[0]!,
    id: ProviderSessionId.make(id),
    status,
    updatedAt,
  };
}

function layerTest(
  metadata: Readonly<Record<string, { continuationKey: string }>>,
  planSelectionTransition: ProviderAdapter.ProviderAdapterV2["Service"]["planSelectionTransition"] = () =>
    Effect.succeed({ type: "restart_session" }),
  capabilitiesFor: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<OrchestrationV2ProviderCapabilities> = () =>
    Effect.succeed(capabilitiesWithoutModelSwitch),
) {
  const adapter = (
    instanceId: ProviderInstanceId,
  ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => capabilitiesFor(instanceId),
    planSelectionTransition,
    openSession: () => Effect.die("ProviderSwitchService tests do not open sessions."),
  });
  const adapters = Object.keys(metadata).map((id) => adapter(ProviderInstanceId.make(id)));
  const continuationKeys = Object.fromEntries(
    Object.entries(metadata).map(([id, value]) => [id, value.continuationKey]),
  );
  return ProviderSwitch.layer.pipe(
    Layer.provide(ProviderAdapterRegistry.layerFromAdapters(adapters, { continuationKeys })),
  );
}

it.effect("releases the newest live session, not the newest record overall", () =>
  Effect.gen(function* () {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const thread = projection();
    const newerLiveSessionId = ProviderSessionId.make("session_newer_live");
    const result = yield* service.plan({
      projection: {
        ...thread,
        providerSessions: [
          ...thread.providerSessions,
          {
            ...thread.providerSessions[0]!,
            id: newerLiveSessionId,
            updatedAt: DateTime.add(now, { seconds: 1 }),
          },
          deadSessionRecord("dead_session", "stopped", DateTime.add(now, { seconds: 2 })),
        ],
      },
      targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.2-codex" },
    });
    assert.equal(result.transition.type, "restart_and_resume");
    assert.deepEqual(result.releaseProviderSessionIds, [newerLiveSessionId]);
  }).pipe(
    Effect.provide(
      layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }),
    ),
  ),
);

function deadNativeThreadProjection(
  status: "stopped" | "error",
  capabilities = capabilitiesWithoutModelSwitch,
): OrchestrationV2ThreadProjection {
  const thread = projection();
  return {
    ...thread,
    thread: {
      ...thread.thread,
      activeProviderThreadId: ProviderThreadId.make("provider-thread:native"),
    },
    providerSessions: [{ ...deadSessionRecord("dead_session", status), capabilities }],
    providerThreads: [
      {
        id: ProviderThreadId.make("provider-thread:native"),
        driver,
        providerInstanceId: currentInstanceId,
        providerSessionId: ProviderSessionId.make("dead_session"),
        appThreadId: thread.thread.id,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: "native-thread:abc",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  } as OrchestrationV2ThreadProjection;
}

it.effect("rejects a model change the dead record never negotiated support for", () =>
  Effect.gen(function* () {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const result = yield* service
      .plan({
        projection: deadNativeThreadProjection("stopped"),
        targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.2-codex" },
      })
      .pipe(Effect.flip);
    assert.instanceOf(result, ProviderSwitch.ProviderSwitchPlanError);
  }).pipe(
    Effect.provide(
      layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }, (input) =>
        Effect.succeed(acpSelectionTransition(input)),
      ),
    ),
  ),
);

it.effect(
  "applies a next-turn selection change when a shared session's cwd is another thread's",
  () =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const thread = projection();
      const result = yield* service.plan({
        projection: {
          ...thread,
          providerSessions: [{ ...thread.providerSessions[0]!, cwd: "/other-thread-worktree" }],
        },
        targetModelSelection: {
          instanceId: currentInstanceId,
          model: "gpt-5.1-codex",
          options: [{ id: "fastMode", value: true }],
        },
      });
      assert.equal(result.transition.type, "switch_model_in_session");
      assert.deepEqual(result.releaseProviderSessionIds, []);
    }).pipe(
      Effect.provide(
        layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }, () =>
          Effect.succeed({ type: "apply_on_next_turn" }),
        ),
      ),
    ),
);

it.effect(
  "rejects switching a multi-repository thread to a provider without multi-root support",
  () =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const error = yield* service
        .plan({
          projection: multiRootProjection(),
          targetModelSelection: { instanceId: singleRootInstanceId, model: "gpt-5.1-codex" },
        })
        .pipe(Effect.flip);
      assert.instanceOf(error, ProviderSwitch.ProviderSwitchPlanError);
      assert.include(
        JSON.stringify(error),
        "This provider does not support multi-repository workspaces.",
      );
    }).pipe(
      Effect.provide(
        layerTest(
          {
            [currentInstanceId]: { continuationKey: "codex:account:primary" },
            [singleRootInstanceId]: { continuationKey: "codex:account:primary" },
          },
          undefined,
          (instanceId) =>
            Effect.succeed(
              instanceId === singleRootInstanceId
                ? singleRootCapabilities
                : capabilitiesWithoutModelSwitch,
            ),
        ),
      ),
    ),
);

it.effect(
  "rejects switching a config-only multi-root thread to a provider without multi-root support",
  () =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const error = yield* service
        .plan({
          projection: configOnlyMultiRootProjection(),
          targetModelSelection: { instanceId: singleRootInstanceId, model: "gpt-5.1-codex" },
        })
        .pipe(Effect.flip);
      assert.instanceOf(error, ProviderSwitch.ProviderSwitchPlanError);
      assert.include(
        JSON.stringify(error),
        "This provider does not support multi-repository workspaces.",
      );
    }).pipe(
      Effect.provide(
        layerTest(
          {
            [currentInstanceId]: { continuationKey: "codex:account:primary" },
            [singleRootInstanceId]: { continuationKey: "codex:account:primary" },
          },
          undefined,
          (instanceId) =>
            Effect.succeed(
              instanceId === singleRootInstanceId
                ? singleRootCapabilities
                : capabilitiesWithoutModelSwitch,
            ),
        ),
      ),
    ),
);

it.effect("switches a multi-repository thread off a provider that cannot enforce it", () =>
  Effect.gen(function* () {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const result = yield* service.plan({
      projection: multiRootProjection(),
      targetModelSelection: { instanceId: multiRootInstanceId, model: "gpt-5.1-codex" },
    });
    assert.notEqual(result.transition.type, "reject");
  }).pipe(
    Effect.provide(
      layerTest(
        {
          [currentInstanceId]: { continuationKey: "codex:account:primary" },
          [multiRootInstanceId]: { continuationKey: "codex:account:primary" },
        },
        undefined,
        (instanceId) =>
          Effect.succeed(
            instanceId === currentInstanceId
              ? singleRootCapabilities
              : capabilitiesWithoutModelSwitch,
          ),
      ),
    ),
  ),
);
