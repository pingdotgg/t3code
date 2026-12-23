import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderApprovalPushHooks } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { VoiceLiveSessionId } from "@t3tools/contracts/voiceBridge";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VoiceBridge from "./VoiceBridge.ts";
import { formatSnapshotForPrompt } from "./VoiceBridgeHelpers.ts";

const NOW = DateTime.makeUnsafe("2026-12-19T10:00:00.000Z");
const NOW_ISO = IsoDateTime.make("2026-12-19T10:00:00.000Z");

const OWNER_A = AuthSessionId.make("auth-sess-a");
const OWNER_B = AuthSessionId.make("auth-sess-b");
const PROJECT_API = ProjectId.make("proj-api");
const PROJECT_WEB = ProjectId.make("proj-web");
const THREAD_AUTH = ThreadId.make("thread-auth");
const THREAD_BILLING = ThreadId.make("thread-billing");
const THREAD_SECRET = ThreadId.make("thread-secret");
const RUN_AUTH = RunId.make("run-auth-1");
const APPROVAL_AUTH = RuntimeRequestId.make("req-auth-1");
const APPROVAL_SECRET = RuntimeRequestId.make("req-secret-1");
const SESSION_ID = VoiceLiveSessionId.make("live-sess-1");
const AUTH_REPLY =
  "Found the expiry race in `tokenStore.ts`. Running `pnpm test` next.\n```ts\nconst x = 1;\n```";

const layerStore = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(SqlitePersistence.layerMemory),
);

const makeProject = (id: ProjectId, title: string, workspaceRoot: string): Project => ({
  id,
  title,
  workspaceRoot,
  defaultModelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4-mini",
  },
  scripts: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
  deletedAt: null,
});

const makeShell = (
  overrides: Partial<Omit<OrchestrationV2ThreadShell, "latestVisibleMessage">> & {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
  },
): OrchestrationV2ThreadShell => ({
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4-mini",
  },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: overrides.id,
  },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  activeRunId: null,
  activityRunStatus: null,
  status: "idle",
  lastError: null,
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  pendingBackgroundTasks: [],
  providerInstanceHistory: [],
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
  ...overrides,
});

interface TestHarnessOptions {
  readonly enabled?: boolean;
  readonly projects?: ReadonlyArray<Project>;
  readonly shells?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly approvalPromptByRequestId?: Readonly<Record<string, string | undefined>>;
  readonly pushHooks?: ProviderApprovalPushHooks;
  /** Serves shells and records from stored threads instead of `shells`. */
  readonly store?: ProjectionStore.ProjectionStoreV2["Service"];
}

const makeHarness = Effect.fn("VoiceBridge.test.makeHarness")(function* (
  options: TestHarnessOptions = {},
) {
  // Replay covers events published before the bridge's forked watcher subscribes.
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>({ replay: 16 });
  const dispatchedCommands: Array<Record<string, unknown>> = [];
  const launchCalls: Array<Record<string, unknown>> = [];

  const projectList = options.projects ?? [
    makeProject(PROJECT_API, "API Service", "/repos/api-service"),
    makeProject(PROJECT_WEB, "Web App", "/repos/web-app"),
  ];
  const shellList = options.shells ?? [
    makeShell({
      id: THREAD_AUTH,
      projectId: PROJECT_API,
      title: "Fix auth token refresh",
      branch: "fix/auth-refresh",
      status: "running",
      activeRunId: RUN_AUTH,
      latestRunId: RUN_AUTH,
      activityRunStatus: "running",
      pendingRuntimeRequest: {
        id: APPROVAL_AUTH,
        kind: "command",
        createdAt: NOW,
        blocking: true,
        userOnly: false,
      },
    }),
    makeShell({
      id: THREAD_BILLING,
      projectId: PROJECT_WEB,
      title: "Billing checkout copy",
      status: "idle",
    }),
  ];

  const promptByReq: Readonly<Record<string, string | undefined>> =
    options.approvalPromptByRequestId ?? {
      [APPROVAL_AUTH]: "Run pnpm test in api-service",
    };

  const shellById = new Map(shellList.map((shell) => [shell.id, shell]));
  const projectById = new Map(projectList.map((project) => [project.id, project]));

  const orchestratorLayer = Layer.succeed(Orchestrator.OrchestratorV2, {
    getShellSnapshot: () =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 1,
        threads: [...shellById.values()],
        hasMoreOlderSettled: false,
      }),
    getThreadShell: (threadId: ThreadId) => Effect.succeed(shellById.get(threadId) ?? null),
    getThreadProjection: (threadId: ThreadId) => {
      const shell = shellById.get(threadId);
      const pendingReq = shell?.pendingRuntimeRequest;
      const approvalPrompt = pendingReq ? promptByReq[pendingReq.id] : undefined;
      const turnItems =
        pendingReq && approvalPrompt !== undefined
          ? [
              {
                type: "approval_request",
                requestId: pendingReq.id,
                requestKind: pendingReq.kind,
                prompt: approvalPrompt,
                reason: "Needed to run tests",
                pushHooks: options.pushHooks,
              },
            ]
          : [];
      const projection = {
        thread: { id: threadId, title: shell?.title ?? "Thread" },
        messages:
          threadId === THREAD_AUTH
            ? [makeMessage(THREAD_AUTH, MessageId.make("msg-auth-1"), NOW, { text: AUTH_REPLY })]
            : [],
        turnItems,
      } as unknown as OrchestrationV2ThreadProjection;
      return Effect.succeed(projection);
    },
    dispatch: (command: Record<string, unknown>) => {
      dispatchedCommands.push(command);
      return Effect.succeed({ sequence: dispatchedCommands.length, storedEvents: [] });
    },
    streamDomainEvents: Stream.fromPubSub(domainEvents),
    ...(options.store && {
      getShellSnapshot: options.store.getShellSnapshot,
      getThreadShell: options.store.getThreadShell,
      getThreadRecords: options.store.getThreadRecords,
    }),
  } as unknown as Orchestrator.OrchestratorV2["Service"]);

  const launchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
    launch: (input: Record<string, unknown>) => {
      launchCalls.push(input);
      const createdId = ThreadId.make(`thread-new-${launchCalls.length}`);
      return Effect.succeed({
        threadId: createdId,
        resumed: false,
        projection: {
          thread: { id: createdId, title: String(input.title ?? "New thread") },
        } as unknown as OrchestrationV2ThreadProjection,
      });
    },
  } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

  const projectLayer = Layer.succeed(ProjectService.ProjectService, {
    snapshot: Effect.succeed({ projects: projectList, updatedAt: NOW_ISO }),
    getById: (id: ProjectId) => Effect.succeed(Option.fromNullishOr(projectById.get(id))),
  } as unknown as ProjectService.ProjectService["Service"]);

  const providerLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed<ReadonlyArray<ServerProvider>>([]),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"]);

  const settingsLayer = ServerSettings.layerTest({
    voiceLiveEnabled: options.enabled ?? true,
    defaultRuntimeMode: "full-access",
    projectSettingsOverrides: { [PROJECT_WEB]: { defaultRuntimeMode: "approval-required" } },
  });

  const layer = VoiceBridge.layer.pipe(
    Layer.provide(orchestratorLayer),
    Layer.provide(launchLayer),
    Layer.provide(projectLayer),
    Layer.provide(providerLayer),
    Layer.provideMerge(settingsLayer),
  );

  return { layer, domainEvents, dispatchedCommands, launchCalls, shellById };
});

describe("VoiceBridge", () => {
  it.effect("refuses sessions when Labs voiceLiveEnabled is off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ enabled: false });
      const exit = yield* Effect.gen(function* () {
        const bridge = yield* VoiceBridge.VoiceBridge;
        return yield* bridge.openSession({
          sessionId: SESSION_ID,
          ownerSessionId: OWNER_A,
          frontendKind: "gpt-live",
        });
      }).pipe(Effect.provide(harness.layer), Effect.result);

      assert.equal(exit._tag, "Failure");
      if (exit._tag === "Failure") {
        assert.equal(exit.failure._tag, "VoiceBridgeError");
        if (exit.failure._tag === "VoiceBridgeError") {
          assert.equal(exit.failure.reason, "disabled");
        }
      }
    }),
  );

  it.effect("closes a subscribed session when Labs voice is turned off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const bridge = yield* VoiceBridge.VoiceBridge;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* bridge.openSession({
          sessionId: SESSION_ID,
          ownerSessionId: OWNER_A,
          frontendKind: "gpt-live",
        });
        const first = yield* bridge
          .streamEvents(SESSION_ID, OWNER_A)
          .pipe(Stream.runHead, Effect.forkChild({ startImmediately: true }));
        yield* settings.updateSettings({ voiceLiveEnabled: false });
        yield* TestClock.adjust(Duration.minutes(31));
        assert.deepEqual(Option.getOrThrow(yield* Fiber.join(first)), {
          type: "session_closed",
          reason: "disabled",
        });
        yield* settings.updateSettings({ voiceLiveEnabled: true });
        const result = yield* bridge.closeSession(SESSION_ID, OWNER_A).pipe(Effect.result);
        assert.equal(result._tag, "Failure");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("isolates sessions by ownerSessionId and blocks /logout escalation", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const bridge = yield* VoiceBridge.VoiceBridge;
        yield* bridge.openSession({
          sessionId: SESSION_ID,
          ownerSessionId: OWNER_A,
          frontendKind: "gpt-live",
        });

        // Foreign client cannot execute tools, stream events, or close OWNER_A's session.
        const foreignTool = yield* bridge
          .executeTool(SESSION_ID, OWNER_B, {
            callId: "c-foreign",
            name: "voice_status",
            argumentsJson: "{}",
          })
          .pipe(Effect.result);
        assert.equal(foreignTool._tag, "Failure");
        if (foreignTool._tag === "Failure" && foreignTool.failure._tag === "VoiceBridgeError") {
          assert.equal(foreignTool.failure.reason, "session-not-found");
        }

        const foreignClose = yield* bridge.closeSession(SESSION_ID, OWNER_B).pipe(Effect.result);
        assert.equal(foreignClose._tag, "Failure");
        if (foreignClose._tag === "Failure" && foreignClose.failure._tag === "VoiceBridgeError") {
          assert.equal(foreignClose.failure.reason, "session-not-found");
        }

        // /logout is refused in both send and start tools.
        const logoutSend = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
          callId: "c-logout-1",
          name: "voice_send_to_thread",
          argumentsJson: JSON.stringify({ thread: "auth", message: "/logout" }),
        });
        assert.isFalse((JSON.parse(logoutSend.outputJson) as { ok: boolean }).ok);

        const logoutStart = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
          callId: "c-logout-2",
          name: "voice_start_thread",
          argumentsJson: JSON.stringify({ prompt: " /logout ", project: null, title: null }),
        });
        assert.isFalse((JSON.parse(logoutStart.outputJson) as { ok: boolean }).ok);
        assert.equal(harness.dispatchedCommands.length, 0);
        assert.equal(harness.launchCalls.length, 0);

        yield* bridge.closeSession(SESSION_ID, OWNER_A);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "resolves fuzzy targets, reads back concrete approval details, enforces confirmation TTL, and executes tools",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const bridge = yield* VoiceBridge.VoiceBridge;
          const initial = yield* bridge.openSession({
            sessionId: SESSION_ID,
            ownerSessionId: OWNER_A,
            frontendKind: "gpt-live",
          });
          assert.equal(initial.activeProjectId, PROJECT_API);
          assert.equal(initial.threads.length, 2);

          // 1. Status + fuzzy send to "the auth thread"
          const statusRes = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c1",
            name: "voice_status",
            argumentsJson: JSON.stringify({ project: null, thread: null }),
          });
          const statusPayload = JSON.parse(statusRes.outputJson) as {
            ok: boolean;
            runningCount: number;
            pendingApprovalCount: number;
          };
          assert.isTrue(statusPayload.ok);
          assert.equal(statusPayload.runningCount, 1);
          assert.equal(statusPayload.pendingApprovalCount, 1);

          const wrongProject = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "status-other-project",
            name: "voice_status",
            argumentsJson: JSON.stringify({ project: PROJECT_WEB, thread: THREAD_AUTH }),
          });
          assert.isFalse((JSON.parse(wrongProject.outputJson) as { ok: boolean }).ok);

          const inProject = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "status-in-project",
            name: "voice_status",
            argumentsJson: JSON.stringify({ project: PROJECT_WEB, thread: "billing" }),
          });
          const billing = JSON.parse(inProject.outputJson) as { thread: { threadId: ThreadId } };
          assert.equal(billing.thread.threadId, THREAD_BILLING);

          const sendRes = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c2",
            name: "voice_send_to_thread",
            argumentsJson: JSON.stringify({
              thread: "the auth thread",
              message: "Also check refresh token rotation",
            }),
          });
          const sendPayload = JSON.parse(sendRes.outputJson) as { ok: boolean; threadId: string };
          assert.isTrue(sendPayload.ok);
          assert.equal(sendPayload.threadId, THREAD_AUTH);
          assert.equal(harness.dispatchedCommands.length, 1);
          assert.equal(harness.dispatchedCommands[0]?.type, "message.dispatch");

          // 2. Destructive interrupt requires spoken confirmation and hides token from prompt text
          const interruptAsk = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c3",
            name: "voice_interrupt",
            argumentsJson: JSON.stringify({ thread: "auth", confirmationId: null }),
          });
          const interruptAskPayload = JSON.parse(interruptAsk.outputJson) as {
            ok: boolean;
            status: string;
            confirmationId: string;
          };
          assert.isFalse(interruptAskPayload.ok);
          assert.equal(interruptAskPayload.status, "confirmation_required");
          assert.isFalse(
            formatSnapshotForPrompt(interruptAsk.snapshot).includes(
              interruptAskPayload.confirmationId,
            ),
          );

          // Wrong confirmation id is rejected without silently issuing a replacement token
          const interruptWrong = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c4",
            name: "voice_interrupt",
            argumentsJson: JSON.stringify({ thread: "auth", confirmationId: "confirm-bogus" }),
          });
          const interruptWrongPayload = JSON.parse(interruptWrong.outputJson) as {
            ok: boolean;
            status: string;
          };
          assert.isFalse(interruptWrongPayload.ok);
          assert.equal(interruptWrongPayload.status, "confirmation_mismatch");
          assert.equal(harness.dispatchedCommands.length, 1);

          // Confirmation expires after 60s
          yield* TestClock.adjust(Duration.seconds(61));
          const interruptExpired = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c4b",
            name: "voice_interrupt",
            argumentsJson: JSON.stringify({
              thread: "auth",
              confirmationId: interruptAskPayload.confirmationId,
            }),
          });
          assert.equal(
            (JSON.parse(interruptExpired.outputJson) as { status: string }).status,
            "confirmation_mismatch",
          );

          // Fresh confirmation succeeds and cannot be replayed
          const interruptAsk2 = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c5a",
            name: "voice_interrupt",
            argumentsJson: JSON.stringify({ thread: "auth", confirmationId: null }),
          });
          const token2 = (JSON.parse(interruptAsk2.outputJson) as { confirmationId: string })
            .confirmationId;
          const interruptConfirmed = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c5b",
            name: "voice_interrupt",
            argumentsJson: JSON.stringify({ thread: "auth", confirmationId: token2 }),
          });
          assert.isTrue((JSON.parse(interruptConfirmed.outputJson) as { ok: boolean }).ok);
          assert.equal(harness.dispatchedCommands.length, 2);
          assert.equal(harness.dispatchedCommands[1]?.type, "run.interrupt");

          const interruptReplay = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c5c",
            name: "voice_interrupt",
            argumentsJson: JSON.stringify({ thread: "auth", confirmationId: token2 }),
          });
          assert.equal(
            (JSON.parse(interruptReplay.outputJson) as { status: string }).status,
            "confirmation_mismatch",
          );

          // 3. "that approval" includes concrete command detail before confirming
          const approveAsk = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c6",
            name: "voice_respond_approval",
            argumentsJson: JSON.stringify({
              decision: "approve",
              thread: null,
              requestId: null,
              confirmationId: null,
            }),
          });
          const approveAskPayload = JSON.parse(approveAsk.outputJson) as {
            ok: boolean;
            status: string;
            confirmationId: string;
            requestId: string;
            spoken: string;
          };
          assert.isFalse(approveAskPayload.ok);
          assert.equal(approveAskPayload.status, "confirmation_required");
          assert.equal(approveAskPayload.requestId, APPROVAL_AUTH);
          assert.isTrue(approveAskPayload.spoken.includes("Run pnpm test in api-service"));

          const approveConfirmed = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c7",
            name: "voice_respond_approval",
            argumentsJson: JSON.stringify({
              decision: "approve",
              thread: null,
              requestId: null,
              confirmationId: approveAskPayload.confirmationId,
            }),
          });
          assert.isTrue((JSON.parse(approveConfirmed.outputJson) as { ok: boolean }).ok);
          assert.equal(harness.dispatchedCommands.length, 3);
          assert.equal(harness.dispatchedCommands[2]?.type, "runtime-request.respond");
          assert.equal(harness.dispatchedCommands[2]?.decision, "accept");

          // 4. Switch project + start new thread in switched project
          const switchRes = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c8",
            name: "voice_switch_project",
            argumentsJson: JSON.stringify({ project: "web-app" }),
          });
          assert.isTrue((JSON.parse(switchRes.outputJson) as { ok: boolean }).ok);
          assert.equal(switchRes.snapshot.activeProjectId, PROJECT_WEB);

          const startRes = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c9",
            name: "voice_start_thread",
            argumentsJson: JSON.stringify({
              prompt: "Audit mobile header spacing",
              project: null,
              title: "Mobile header audit",
            }),
          });
          assert.isTrue((JSON.parse(startRes.outputJson) as { ok: boolean }).ok);
          assert.equal(harness.launchCalls.length, 1);
          assert.equal(harness.launchCalls[0]?.projectId, PROJECT_WEB);
          assert.equal(harness.launchCalls[0]?.runtimeMode, "approval-required");

          // 5. Summarise strips code blocks and keeps filenames intact
          const summaryRes = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c10",
            name: "voice_summarise",
            argumentsJson: JSON.stringify({ thread: "auth" }),
          });
          const summaryPayload = JSON.parse(summaryRes.outputJson) as {
            ok: boolean;
            spoken: string;
          };
          assert.isTrue(summaryPayload.ok);
          assert.isFalse(summaryPayload.spoken.includes("```"));
          assert.isTrue(summaryPayload.spoken.includes("tokenStore.ts"));

          yield* bridge.closeSession(SESSION_ID, OWNER_A);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("does not stop a replacement run using the first run's confirmation", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const bridge = yield* VoiceBridge.VoiceBridge;
        yield* bridge.openSession({
          sessionId: SESSION_ID,
          ownerSessionId: OWNER_A,
          frontendKind: "gpt-live",
        });
        const interrupt = (confirmationId: string | null) =>
          bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: confirmationId === null ? "ask" : "confirm",
            name: "voice_interrupt",
            argumentsJson: JSON.stringify({ thread: THREAD_AUTH, confirmationId }),
          });
        const ask = yield* interrupt(null);
        harness.shellById.set(THREAD_AUTH, {
          ...harness.shellById.get(THREAD_AUTH)!,
          activeRunId: RunId.make("replacement"),
        });
        const result = yield* interrupt(ask.snapshot.pendingConfirmations[0]!.confirmationId);
        assert.equal(JSON.parse(result.outputJson).status, "confirmation_mismatch");
        assert.isEmpty(harness.dispatchedCommands);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("preserves command syntax and refuses a changed approval", () =>
    Effect.gen(function* () {
      const prompts = { [APPROVAL_AUTH]: "echo test > build_log.txt" };
      const harness = yield* makeHarness({ approvalPromptByRequestId: prompts });
      yield* Effect.gen(function* () {
        const bridge = yield* VoiceBridge.VoiceBridge;
        yield* bridge.openSession({
          sessionId: SESSION_ID,
          ownerSessionId: OWNER_A,
          frontendKind: "gpt-live",
        });
        const approve = (confirmationId: string | null) =>
          bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: confirmationId === null ? "ask" : "confirm",
            name: "voice_respond_approval",
            argumentsJson: JSON.stringify({ decision: "approve", confirmationId }),
          });
        const ask = yield* approve(null);
        assert.equal(JSON.parse(ask.outputJson).detail, prompts[APPROVAL_AUTH]);
        prompts[APPROVAL_AUTH] = "echo test > buildlog.txt";
        const result = yield* approve(ask.snapshot.pendingConfirmations[0]!.confirmationId);
        assert.equal(JSON.parse(result.outputJson).status, "confirmation_mismatch");
        assert.isEmpty(harness.dispatchedCommands);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("refuses app-only, missing and oversized approval details", () =>
    Effect.gen(function* () {
      for (const [userOnly, prompt, pushHooks] of [
        [true, "Run tests"],
        [false, undefined],
        [false, ""],
        [false, "Push changes", { branch: "main", files: ["pre-push"], commands: [] }],
        [false, "echo " + "x".repeat(130) + " > report"],
      ] as const) {
        const harness = yield* makeHarness({
          shells: [
            makeShell({
              id: THREAD_SECRET,
              projectId: PROJECT_API,
              title: "Deploy secrets",
              status: "waiting",
              pendingRuntimeRequest: {
                id: APPROVAL_SECRET,
                kind: "command",
                createdAt: NOW,
                blocking: true,
                userOnly,
              },
            }),
          ],
          approvalPromptByRequestId: { [APPROVAL_SECRET]: prompt },
          ...(pushHooks ? { pushHooks } : {}),
        });
        yield* Effect.gen(function* () {
          const bridge = yield* VoiceBridge.VoiceBridge;
          yield* bridge.openSession({
            sessionId: SESSION_ID,
            ownerSessionId: OWNER_A,
            frontendKind: "gpt-live",
          });
          const result = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
            callId: "c-blind",
            name: "voice_respond_approval",
            argumentsJson: JSON.stringify({
              decision: "approve",
              thread: null,
              requestId: null,
              confirmationId: null,
            }),
          });
          const payload = JSON.parse(result.outputJson) as { ok: boolean; spoken: string };
          assert.isFalse(payload.ok);
          assert.isTrue(payload.spoken.includes("T3 Code app"));
          assert.equal(harness.dispatchedCommands.length, 0);
          yield* bridge.closeSession(SESSION_ID, OWNER_A);
        }).pipe(Effect.provide(harness.layer));
      }
    }),
  );

  it.effect("speaks the finished run's stored reply and drops stale run ordinals", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const harness = yield* makeHarness({ store });
      const run = (ordinal: number, status: "running" | "completed") =>
        makeRun(THREAD_AUTH, RunId.make(`run-auth-${ordinal}`), NOW, { ordinal, status });
      const reply = (ordinal: number, text: string) =>
        messageUpdatedEvent(
          `evt-reply-${ordinal}`,
          makeMessage(THREAD_AUTH, MessageId.make(`msg-auth-${ordinal}`), NOW, {
            runId: RunId.make(`run-auth-${ordinal}`),
            text,
          }),
        );
      const emit = (event: OrchestrationV2DomainEvent) =>
        store.apply(event).pipe(Effect.andThen(PubSub.publish(harness.domainEvents, event)));

      yield* store.apply(
        threadCreatedEvent(
          "evt-thread",
          makeThread(THREAD_AUTH, NOW, { projectId: PROJECT_API, title: "Fix auth token refresh" }),
        ),
      );
      yield* store.apply(runEvent("evt-1", "run.created", run(1, "running")));

      yield* Effect.gen(function* () {
        const bridge = yield* VoiceBridge.VoiceBridge;
        yield* bridge.openSession({
          sessionId: SESSION_ID,
          ownerSessionId: OWNER_A,
          frontendKind: "gpt-live",
        });
        const spokenUpdates = yield* bridge
          .streamEvents(SESSION_ID, OWNER_A)
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }));

        // Run 1 completes after run 2 started, so only run 2 is handed back.
        yield* emit(reply(1, "Stale answer."));
        yield* emit(runEvent("evt-2", "run.updated", run(2, "running")));
        yield* emit(runEvent("evt-3", "run.updated", run(1, "completed")));
        yield* emit(reply(2, AUTH_REPLY));
        yield* emit(runEvent("evt-4", "run.updated", run(2, "completed")));
        // Run 3 says nothing, so run 2's answer must not be spoken as its reply.
        yield* emit(runEvent("evt-5", "run.updated", run(3, "running")));
        yield* emit(runEvent("evt-6", "run.updated", run(3, "completed")));

        const events = [...(yield* Fiber.join(spokenUpdates))];
        assert.deepEqual(
          events.map((event) =>
            event.type === "spoken_update" ? [event.update.kind, event.update.spoken] : event.type,
          ),
          [
            [
              "handback",
              "Fix auth token refresh finished. Found the expiry race in tokenStore.ts.",
            ],
            ["handback", "Fix auth token refresh finished."],
          ],
        );

        const summary = yield* bridge.executeTool(SESSION_ID, OWNER_A, {
          callId: "summary",
          name: "voice_summarise",
          argumentsJson: JSON.stringify({ thread: null }),
        });
        assert.include(
          (JSON.parse(summary.outputJson) as { spoken: string }).spoken,
          "Latest on Fix auth token refresh: Found the expiry race in tokenStore.ts.",
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerStore)),
  );
});
