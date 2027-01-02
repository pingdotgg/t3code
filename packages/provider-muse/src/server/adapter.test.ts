import { assert, describe, it } from "@effect/vitest";
import { MspError } from "@muse-code/sdk";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { MUSE_DEFAULT_MODEL } from "@t3tools/contracts/model";
import {
  TOOL_STOPPED_AWAITING_APPROVAL,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { makeMuseAdapter } from "./adapter.ts";
import {
  ENABLED_MUSE_SETTINGS,
  MUSE_DRIVER,
  MUSE_TEST_LAYER,
  makeFakeMuse,
  openMuseHarness,
  pendingPromise,
  type FakeMuse,
} from "./fakeMuseHost.ts";
import type { MuseItem, MuseSubscriptionUsage } from "./protocol.ts";
import { museWorkspaceRoot } from "./sdk.ts";

const INSTANCE_ID = ProviderInstanceId.make("muse_work");
const THREAD_ID = ThreadId.make("thread-muse-test");
const MODEL = "muse-spark-1.3-contributor";
const MODEL_SELECTION = {
  instanceId: INSTANCE_ID,
  model: MODEL,
  options: [{ id: "reasoningEffort", value: "max" }],
};
const SUBSCRIPTION_USAGE = {
  window: { usedPercent: 0, windowDurationMins: 300, resetsAtMs: 1791465557000 },
  weekly: { usedPercent: 5, resetsAtMs: 1791763200000 },
  tier: "tier-1",
  observedAtMs: 1791447762610,
} satisfies MuseSubscriptionUsage;
const QUOTA_MESSAGE =
  "API error 429: Subscription quota exhausted. Your usage window resets soon. (rate_limit_error)";

const approval = (turnId: string, approvalId = "approval-1") => ({
  approvalId,
  turnId,
  currentRequirementId: { approvalId, sourceIndex: 0 },
  availableChoices: [
    { choiceId: "once", label: "Allow once", decision: "approved", scope: "once" },
    { choiceId: "deny", label: "Deny", decision: "denied", scope: "once" },
  ],
  subject: { kind: "shell", command: "touch result.txt" },
});

const subagentItem = (turnId: string, extra: Record<string, unknown> = {}) => ({
  itemId: "sub-1",
  kind: "subagent",
  revision: 1,
  status: "inProgress",
  turnId,
  subagentId: "subagent-1",
  controlStatus: "running",
  childSessionId: "child-session-1",
  ...extra,
});

const makeMuse = (idPrefix = "native") => makeFakeMuse({ idPrefix, defaultModelId: MODEL });

const openMuse = (
  fake: FakeMuse,
  options: Omit<Parameters<typeof openMuseHarness>[1], "modelSelection"> = {},
) => openMuseHarness(fake, { modelSelection: MODEL_SELECTION, ...options });

const startTurn = Effect.fn("MuseTest.startTurn")(function* (
  thread: AdapterHarness.ThreadHandle,
  fake: FakeMuse,
  text = "Hello Muse",
) {
  const turn = yield* thread.startTurn(text);
  const call = yield* fake.takeCall("turn/start");
  const providerTurn = yield* turn.awaitStarted();
  return { turn, nativeId: call.commandId!, providerTurn };
});

const assertFails = Effect.fn("MuseTest.assertFails")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  assert.strictEqual((yield* Effect.exit(effect))._tag, "Failure");
});

const awaitNext = <T extends ProviderAdapter.ProviderAdapterEvent["type"]>(
  harness: AdapterHarness.AdapterHarness,
  type: T,
  seen: ReadonlySet<unknown>,
  predicate: (event: Extract<ProviderAdapter.ProviderAdapterEvent, { type: T }>) => boolean = () =>
    true,
) => harness.awaitEventOf(type, (event) => !seen.has(event) && predicate(event));

describe("MuseAdapter", () => {
  it.effect("connects the thread's MCP credential on native start and resume", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const baseConfig = {
        environmentId: EnvironmentId.make("test-environment"),
        threadId: THREAD_ID,
        providerSessionId: "test-session",
        providerInstanceId: INSTANCE_ID,
        endpoint: "http://127.0.0.1:43210/mcp",
        authorizationHeader: "Bearer thread-scoped-test-token",
        browserToolsAvailable: true,
      };
      for (const nativeId of [undefined, "saved-native-session"]) {
        const browser = nativeId === undefined;
        yield* sessions.set({ ...baseConfig, capabilities: new Set(browser ? ["preview"] : []) });
        const fake = yield* makeMuse();
        fake.host.initializeResult.grantedCapabilities.push("sessionMcp");
        const { harness, thread } = yield* openMuse(fake, { initialNativeThreadId: nativeId });
        const call = yield* fake.takeCall(nativeId ? "session/resume" : "session/start");
        assert.deepStrictEqual(call.params.config, {
          mcpServers: {
            "t3-code": {
              transport: "streamableHttp",
              mode: "optional",
              url: "http://127.0.0.1:43210/mcp",
              headers: { Authorization: "Bearer thread-scoped-test-token" },
            },
          },
        });
        yield* sessions.clear(THREAD_ID);
        yield* harness.session.startTurn({
          appThread: thread.appThread,
          threadId: thread.threadId,
          runId: RunId.make("run-feedback-1"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-feedback-1"),
          rootNodeId: NodeId.make("root-feedback-1"),
          providerThread: thread.currentProviderThread(),
          message: AdapterHarness.turnMessage("Hello Muse", {
            messageId: MessageId.make("message-feedback-1"),
          }),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: harness.defaultRuntimePolicy,
          agentFeedback: "auto",
        });
        const turnInputJson = JSON.stringify((yield* fake.takeCall("turn/start")).params.input);
        assert.match(turnInputJson, /t3_feedback/);
        assert.equal(turnInputJson.includes("## T3 Code browser"), browser);
      }
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("selects the runtime mode's permission profile on native start and resume", () =>
    Effect.gen(function* () {
      for (const [runtimeMode, profile, approvalMode] of [
        ["approval-required", ":ask-me", "promptUnmatched"],
        ["auto", ":auto-review", "promptUnmatched"],
        ["full-access", ":unrestricted", "allowAll"],
      ] as const) {
        const fresh = yield* makeMuse();
        yield* openMuse(fresh, { runtimePolicy: { runtimeMode } });
        const started = yield* fresh.takeCall("session/start");
        assert.strictEqual(started.params.permissionProfile, profile);
        assert.strictEqual(started.params.approvalMode, approvalMode);

        const saved = yield* makeMuse();
        yield* openMuse(saved, {
          initialNativeThreadId: "saved-session",
          runtimePolicy: { runtimeMode },
        });
        assert.strictEqual(
          (yield* saved.takeCall("session/resume")).params.permissionProfile,
          profile,
        );
        assert.strictEqual(
          (yield* saved.takeCall("session/setApprovalMode")).params.mode,
          approvalMode,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("retries a missing native session with a cleared ref on the same healthy host", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const allocated: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("preallocated-muse-thread"),
        driver: MUSE_DRIVER,
        providerInstanceId: INSTANCE_ID,
        providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
        appThreadId: THREAD_ID,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        // Its process is gone, so nothing would report this task's end.
        pendingBackgroundTasks: [{ taskId: "lost-workflow", kind: "background_task" }],
        createdAt: now,
        updatedAt: now,
      };
      for (const kind of ["sessionNotFound", "notFound"] as const) {
        const fake = yield* makeMuse();
        const adapter = yield* makeMuseAdapter({
          instanceId: INSTANCE_ID,
          settings: ENABLED_MUSE_SETTINGS,
          environment: { PATH: "/fake/bin" },
          createHost: async () => fake.host,
        });
        const harness = yield* AdapterHarness.open(adapter, {
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make(`missing-${kind}`),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: { runtimeMode: "full-access", cwd: null },
          initialNativeThreadId: "missing-session",
        });
        fake.queueResponse(
          "session/resume",
          new MspError({ code: -32000, message: "Saved session is absent", data: { kind } }),
        );
        yield* assertFails(
          harness.ensureThread({
            existingProviderThread: {
              ...allocated,
              nativeThreadRef: {
                driver: MUSE_DRIVER,
                nativeId: "missing-session",
                strength: "strong",
              },
            },
          }),
        );
        assert.strictEqual(fake.closeCount(), 0);

        const thread = yield* harness.ensureThread({ existingProviderThread: allocated });
        assert.strictEqual(thread.currentProviderThread().id, allocated.id);
        assert.deepStrictEqual(thread.currentProviderThread().pendingBackgroundTasks, []);
        assert.notStrictEqual(
          thread.currentProviderThread().nativeThreadRef?.nativeId,
          "missing-session",
        );
        assert.strictEqual(fake.closeCount(), 0);
        const turn = yield* thread.startTurn("Hello Muse");
        const admitted = yield* fake.takeCall("turn/start");
        assert.strictEqual(admitted.params.reasoningEffort, "max");
        yield* fake.emit("turn/completed", { turnId: admitted.commandId, terminal: "completed" });
        assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      }
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("pins Windows turns to Muse's verbatim root and starts Muse in the plain path", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      let hostCwd: string | undefined;
      const { thread } = yield* openMuse(fake, {
        runtimePolicy: {
          cwd: "C:\\work\\repo",
          workspace: { folders: [], extraRoots: ["C:\\work\\api"] },
        },
        adapterOverrides: {
          createHost: async (options) => {
            hostCwd = options.cwd;
            return fake.host;
          },
        },
      });
      yield* startTurn(thread, fake);
      const turnStart = fake.calls.find((call) => call.method === "turn/start");
      // Muse 1.4.3 accepts only verbatim canonical roots; muse.cmd requires a plain cwd.
      assert.deepStrictEqual(turnStart?.params.workspaceRoots, [
        "\\\\?\\C:\\work\\repo",
        "\\\\?\\C:\\work\\api",
      ]);
      assert.strictEqual(hostCwd, "C:\\work\\repo");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.scoped,
      Effect.provide(MUSE_TEST_LAYER),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "sends one root when extra roots name a link and its target",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-muse-repo-" });
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-muse-roots-" });
        const target = path.join(base, "target");
        const link = path.join(base, "link");
        yield* fs.makeDirectory(target);
        yield* fs.symlink(target, link);
        const fake = yield* makeMuse();
        const { thread } = yield* openMuse(fake, {
          runtimePolicy: { cwd: repo, workspace: { folders: [], extraRoots: [link, target] } },
        });
        yield* startTurn(thread, fake);
        const turnStart = fake.calls.find((call) => call.method === "turn/start");
        // WorkspaceFolders lists a link and its target; Muse rejects a turn that repeats a root.
        assert.deepStrictEqual(turnStart?.params.workspaceRoots, [
          yield* museWorkspaceRoot(repo),
          yield* museWorkspaceRoot(target),
        ]);
      }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("stops at a Meta usage limit until every exhausted window resets", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const reports: Array<ProviderUsageLimitsReport> = [];
      const { harness, thread } = yield* openMuse(fake, {
        adapterOverrides: {
          onUsageLimits: (report) => Effect.sync(() => void reports.push(report)),
        },
      });
      yield* fake.emitHostWide("usage/changed", {
        ...SUBSCRIPTION_USAGE,
        window: { ...SUBSCRIPTION_USAGE.window, usedPercent: 103 },
      });
      const first = yield* startTurn(thread, fake);
      yield* fake.emit("turn/completed", {
        turnId: first.nativeId,
        terminal: "failed",
        reason: QUOTA_MESSAGE,
        error: { kind: "modelError", message: QUOTA_MESSAGE, retryable: false },
      });
      const terminal = yield* first.turn.awaitTerminal();
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "reusable");
      assert.strictEqual(terminal.failure?.class, "usage_limit");
      assert.strictEqual(terminal.failure?.resetAt, "2026-10-08T13:19:17.000Z");
      assert.deepStrictEqual(
        reports.map((report) => [report.authLabel, report.windows[0]?.usedPercent]),
        [[undefined, 100]],
      );
      // The orchestrator stores the failure row from the terminal event.
      assert.isFalse(harness.turnItems(first.turn).some((item) => item.type === "error"));

      const second = yield* startTurn(thread, fake);
      yield* fake.emit("turn/completed", {
        turnId: second.nativeId,
        terminal: "failed",
        error: { message: "API error 429: Rate limit exceeded. (rate_limit_error)" },
      });
      assert.strictEqual((yield* second.turn.awaitTerminal()).failure?.class, "provider_error");
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("limits a stop Muse types as quota at the reset it reports", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { thread } = yield* openMuse(fake);
      const { turn, nativeId } = yield* startTurn(thread, fake);
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        error: {
          kind: "modelError",
          message: "Model request refused.",
          quota: { limitKind: "tierLimit", resetsAtMs: SUBSCRIPTION_USAGE.window.resetsAtMs },
          retryable: true,
        },
      });
      const terminal = yield* turn.awaitTerminal();
      assert.strictEqual(terminal.failure?.class, "usage_limit");
      assert.strictEqual(terminal.failure?.resetAt, "2026-10-08T13:19:17.000Z");
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("moves a resumed session on another model back to the catalog default", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { thread } = yield* openMuse(fake, {
        initialNativeThreadId: "saved-session",
        adapterOverrides: {
          modelCatalog: Effect.succeed([
            {
              slug: "account-default",
              name: "Default",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
            { slug: MODEL, name: "Other", isCustom: false, isDefault: false, capabilities: null },
          ]),
        },
      });
      yield* thread.startTurn("Hello Muse", {
        modelSelection: { ...MODEL_SELECTION, model: MUSE_DEFAULT_MODEL },
      });
      assert.deepStrictEqual((yield* fake.takeCall("session/setModel")).params.model, {
        modelId: "account-default",
        providerId: "meta",
      });
      yield* fake.takeCall("turn/start");
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("settles partial messages and pending approvals before a provider failure", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const { turn, nativeId } = yield* startTurn(thread, fake);
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "partial",
          turnId: nativeId,
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Partial answer",
        },
      });
      yield* fake.emit("approval/requested", approval(nativeId));
      yield* turn.awaitRequest();
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        error: { message: "Provider rejected this turn: api_key=abc123" },
      });
      const terminal = yield* turn.awaitTerminal();
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "reusable");
      assert.strictEqual(
        terminal.failure?.message,
        "Provider rejected this turn: api_key=[REDACTED]",
      );
      assert.strictEqual(
        harness.eventsOf("provider_session.updated").at(-1)?.providerSession.lastError,
        terminal.failure?.message,
      );
      assert.isTrue(
        harness
          .eventsOf("message.updated")
          .some((event) => !event.message.streaming && event.message.text === "Partial answer"),
      );
      assert.isTrue(harness.requests().some((request) => request.status === "cancelled"));
      yield* startTurn(thread, fake);
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect.each([false, true])(
    "marks an edit stopped at its approval as never run (approved first: %s)",
    (approved) =>
      Effect.gen(function* () {
        const fake = yield* makeMuse();
        const { harness, thread } = yield* openMuse(fake);
        const { turn, nativeId } = yield* startTurn(thread, fake);
        yield* fake.emit("item/started", {
          item: {
            itemId: "edit-1",
            turnId: nativeId,
            kind: "toolCall",
            status: "inProgress",
            revision: 1,
            tool: "edit_file",
            args: JSON.stringify({ path: "a.ts" }),
          },
        });
        yield* fake.emit("approval/requested", { ...approval(nativeId), itemId: "edit-1" });
        yield* turn.awaitRequest();
        if (approved)
          yield* fake.emit("approval/resolved", { approvalId: "approval-1", decision: "approved" });
        const interrupt = yield* turn.interrupt().pipe(Effect.forkScoped);
        yield* fake.takeCall("turn/interrupt");
        yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "cancelled" });
        yield* Fiber.join(interrupt);
        yield* turn.awaitTerminal();
        const edit = harness.turnItems(turn).find(({ type }) => type === "file_change");
        assert.include(["interrupted", "cancelled"], edit?.status);
        assert.equal(
          edit?.toolNonExecutionKind,
          approved ? undefined : TOOL_STOPPED_AWAITING_APPROVAL,
        );
      }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect.each(["normal", "inherited pipe"] as const)(
    "closes its SDK host exactly once on session teardown with %s shutdown",
    (shutdown) =>
      Effect.gen(function* () {
        const fake = yield* makeMuse();
        const pipeClosed = pendingPromise<void>();
        if (shutdown === "inherited pipe") fake.holdClose(pipeClosed.promise);
        let hostExited = false;
        void fake.host.exited.then(() => {
          hostExited = true;
        });
        const stopped: Array<{ unit: string; hostExited: boolean }> = [];
        const release = openMuse(fake).pipe(
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) =>
              Effect.succeed({ command, args, unit: "t3code-muse-test.scope" }),
            stop: (unit) =>
              Effect.sync(() => {
                stopped.push({ unit, hostExited });
                pipeClosed.resolve();
              }),
          }),
        );
        if (shutdown === "inherited pipe") {
          yield* Effect.gen(function* () {
            const releasing = yield* release.pipe(Effect.forkChild({ startImmediately: true }));
            yield* Effect.promise(() => fake.closing);
            yield* TestClock.adjust("12999 millis");
            assert.strictEqual(fake.closeCount(), 1);
            assert.deepStrictEqual(stopped, []);
            yield* TestClock.adjust("1 millis");
            assert.deepStrictEqual(
              [...stopped],
              [{ unit: "t3code-muse-test.scope", hostExited: false }],
            );
            yield* Fiber.join(releasing);
          }).pipe(Effect.ensuring(Effect.sync(() => pipeClosed.resolve())));
        } else {
          yield* release;
        }
        assert.strictEqual(fake.closeCount(), 1);
        assert.deepStrictEqual(stopped, [
          { unit: "t3code-muse-test.scope", hostExited: shutdown === "normal" },
        ]);
        yield* Effect.promise(() => fake.host.exited);
        assert.isTrue(hostExited);
      }).pipe(Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect(
    "settles an active turn and reaps its scope on raw exit before inherited stdio closes",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeMuse();
        const pipeClosed = pendingPromise<void>();
        fake.holdClose(pipeClosed.promise);
        const stopped = yield* Deferred.make<void>();
        const units: Array<string> = [];
        let hostExited = false;
        let connectionClosed = false;
        void fake.host.exited.then(() => {
          hostExited = true;
        });
        void fake.host.connection.closed.then(() => {
          connectionClosed = true;
        });
        yield* Effect.gen(function* () {
          const { harness, thread } = yield* openMuse(fake);
          const { turn, nativeId } = yield* startTurn(thread, fake);
          yield* fake.emit("approval/requested", approval(nativeId));
          yield* turn.awaitRequest();
          yield* fake.exitProcess();
          yield* Deferred.await(stopped);
          assert.deepStrictEqual(units, ["t3code-muse-exit.scope"]);
          const terminal = yield* turn.awaitTerminal();
          assert.strictEqual(terminal.status, "failed");
          assert.strictEqual(terminal.threadDisposition, "broken");
          assert.isFalse(hostExited);
          assert.isFalse(connectionClosed);
          assert.isTrue(harness.requests().some((request) => request.status === "cancelled"));
          pipeClosed.resolve();
          yield* fake.disconnect();
          yield* harness.awaitStreamExit();
          yield* assertFails(thread.startTurn("After exit"));
          assert.lengthOf(harness.terminals(), 1);
          assert.lengthOf(
            fake.calls.filter((call) => call.method === "turn/start"),
            1,
          );
        }).pipe(
          Effect.ensuring(Effect.sync(() => pipeClosed.resolve())),
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) =>
              Effect.succeed({ command, args, unit: "t3code-muse-exit.scope" }),
            stop: (unit) =>
              Effect.sync(() => units.push(unit)).pipe(
                Effect.andThen(Deferred.succeed(stopped, undefined)),
              ),
          }),
        );
        assert.deepStrictEqual(units, ["t3code-muse-exit.scope"]);
      }).pipe(Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("settles an active turn once when both the connection and host exit unexpectedly", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const first = yield* startTurn(thread, fake);
      yield* fake.emit("item/started", {
        turnId: first.nativeId,
        item: subagentItem(first.nativeId, {
          itemId: "background-child",
          objective: "Finish in the background",
        }),
      });
      const child = yield* harness.awaitEventOf("app_thread.created");
      yield* fake.emit("turn/completed", { turnId: first.nativeId, terminal: "completed" });
      yield* first.turn.awaitTerminal();

      const second = yield* startTurn(thread, fake);
      yield* fake.emit("approval/requested", approval(second.nativeId));
      yield* second.turn.awaitRequest();
      yield* fake.disconnect();
      const terminal = yield* second.turn.awaitTerminal();
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "broken");
      assert.isTrue(harness.requests().some((request) => request.status === "cancelled"));
      assert.strictEqual((yield* harness.awaitStreamExit())._tag, "Failure");
      assert.isTrue(
        harness
          .subagents()
          .some((sub) => sub.childThreadId === child.appThread.id && sub.status === "failed"),
      );
      assert.isTrue(
        harness
          .eventsOf("node.updated")
          .some(
            (event) =>
              event.node.threadId === child.appThread.id &&
              event.node.kind === "root_turn" &&
              event.node.status === "failed",
          ),
      );
      yield* assertFails(thread.startTurn("After crash"));
      assert.lengthOf(
        harness.terminals().filter((event) => event.runOrdinal === 2),
        1,
      );
      assert.lengthOf(
        fake.calls.filter((call) => call.method === "turn/start"),
        2,
      );
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("turns a delivery gap into a broken terminal and rejects subsequent work", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const { turn } = yield* startTurn(thread, fake);
      yield* fake.emit("view/gap", {});
      const terminal = yield* turn.awaitTerminal();
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "broken");
      yield* Effect.promise(() => fake.host.exited);
      assert.strictEqual(fake.closeCount(), 1);
      yield* harness.awaitStreamExit();
      yield* assertFails(thread.startTurn("After gap"));
      assert.lengthOf(
        fake.calls.filter((call) => call.method === "turn/start"),
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("uses the latest native approval requirement and cleans up on native resolution", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const { turn, nativeId } = yield* startTurn(thread, fake);
      yield* fake.emit("approval/requested", approval(nativeId));
      const first = yield* turn.awaitRequest();
      const seenPending = new Set(harness.eventsOf("runtime_request.updated"));
      yield* fake.emit("approval/updated", {
        ...approval(nativeId),
        currentRequirementId: { approvalId: "approval-1", sourceIndex: 1 },
      });
      const refreshed = yield* awaitNext(
        harness,
        "runtime_request.updated",
        seenPending,
        (event) => event.runtimeRequest.status === "pending",
      );
      assert.strictEqual(refreshed.runtimeRequest.id, first.id);
      yield* turn.respond({ requestId: first.id, decision: "accept" });
      const decision = yield* fake.takeCall("approval/decide");
      assert.deepStrictEqual(decision.params.requirementId, {
        approvalId: "approval-1",
        sourceIndex: 1,
      });
      assert.strictEqual(decision.params.choiceId, "once");
      assert.isFalse(
        harness
          .eventsOf("runtime_request.updated")
          .some((event) => event.runtimeRequest.status === "resolved"),
      );
      const seenSessions = new Set(harness.eventsOf("provider_session.updated"));
      yield* fake.emit("approval/resolved", { approvalId: "approval-1", turnId: nativeId });
      yield* awaitNext(
        harness,
        "provider_session.updated",
        seenSessions,
        (event) => event.providerSession.status === "running",
      );
      assert.isFalse(
        harness
          .eventsOf("runtime_request.updated")
          .some((event) => event.runtimeRequest.status === "resolved"),
      );
      yield* assertFails(turn.respond({ requestId: first.id, decision: "accept" }));
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect.each([true, false])(
    "only opens the next approval stage when the in-flight decision permits it, terminal=%s",
    (terminal) =>
      Effect.gen(function* () {
        const fake = yield* makeMuse();
        const { harness, thread } = yield* openMuse(fake);
        const { turn, nativeId } = yield* startTurn(thread, fake);
        const firstStage = {
          ...approval(nativeId),
          subject: { kind: "shell", command: "touch first.txt && touch second.txt" },
          availableChoices: [
            ...approval(nativeId).availableChoices,
            {
              choiceId: "session",
              label: "Allow for session",
              decision: "approvedForSession",
              scope: "session",
            },
          ],
        };
        const milestone = Effect.fnUntraced(function* (text: string) {
          yield* fake.emit("item/completed", {
            turnId: nativeId,
            item: {
              itemId: text,
              turnId: nativeId,
              kind: "agentMessage",
              revision: 1,
              status: "completed",
              text,
            },
          });
          yield* harness.awaitEventOf("message.updated", (event) => event.message.text === text);
        });
        yield* fake.emit("approval/requested", firstStage);
        const first = yield* turn.awaitRequest();
        yield* harness.awaitEventOf(
          "provider_session.updated",
          (event) => event.providerSession.status === "waiting",
        );
        const afterFirstCard = harness.events().length;
        const acknowledgement = pendingPromise<Record<string, unknown>>();
        fake.queueResponse("approval/decide", acknowledgement.promise);
        const responding = yield* turn
          .respond({ requestId: first.id, decision: "acceptForSession" })
          .pipe(Effect.forkScoped);
        const firstDecision = yield* fake.takeCall("approval/decide");
        assert.deepStrictEqual(firstDecision.params.requirementId, firstStage.currentRequirementId);
        assert.strictEqual(firstDecision.params.choiceId, "session");
        assert.containSubset((yield* thread.readSnapshot()).runtimeRequests, [
          { id: first.id, status: "resolved", decision: "acceptForSession" },
        ]);

        const nextStage = {
          ...firstStage,
          currentRequirementId: { approvalId: "approval-1", sourceIndex: 1 },
          change: { kind: "stageResolved" },
        };
        yield* fake.emit("approval/updated", nextStage);
        // Ingestion must progress while the decide reply is held, without locking notifications.
        yield* milestone("update ingested before decide acknowledgement");
        acknowledgement.resolve({
          approvalId: "approval-1",
          commandId: "decision-1",
          status: "accepted",
          terminal,
        });
        yield* Fiber.join(responding);
        yield* milestone("decide acknowledgement handled");
        const afterAcknowledgement = yield* thread.readSnapshot();
        const laterEvents = harness.events().slice(afterFirstCard);
        const nextRequests = laterEvents.filter(
          (event) => event.type === "runtime_request.updated",
        );
        if (terminal) {
          assert.lengthOf(nextRequests, 0, "A terminal decision must not create a phantom stage");
          assert.isFalse(
            laterEvents.some(
              (event) =>
                (event.type === "node.updated" && event.node.kind === "approval_request") ||
                (event.type === "turn_item.updated" &&
                  event.turnItem.type === "approval_request") ||
                (event.type === "provider_session.updated" &&
                  event.providerSession.status === "waiting"),
            ),
          );
          assert.isFalse(afterAcknowledgement.runtimeRequests.some((r) => r.status === "pending"));
        } else {
          assert.lengthOf(nextRequests, 1);
          const next = nextRequests[0]!.runtimeRequest;
          assert.notStrictEqual(next.id, first.id);
          assert.notStrictEqual(next.nodeId, first.nodeId);
          assert.strictEqual(next.status, "pending");
          assert.deepStrictEqual(afterAcknowledgement.runtimeRequests, [next]);
          yield* assertFails(turn.respond({ requestId: first.id, decision: "acceptForSession" }));
          assert.lengthOf(
            fake.calls.filter((call) => call.method === "approval/decide"),
            1,
          );
          fake.queueResponse("approval/decide", {
            approvalId: "approval-1",
            commandId: "decision-2",
            status: "accepted",
            terminal: true,
          });
          yield* turn.respond({ requestId: next.id, decision: "decline" });
          const nextDecision = yield* fake.takeCall("approval/decide");
          assert.deepStrictEqual(nextDecision.params.requirementId, nextStage.currentRequirementId);
          assert.strictEqual(nextDecision.params.choiceId, "deny");
          assert.containSubset((yield* thread.readSnapshot()).runtimeRequests, [
            { id: next.id, status: "resolved", decision: "decline" },
          ]);
        }
        const seenSessions = new Set(harness.eventsOf("provider_session.updated"));
        yield* fake.emit("approval/resolved", {
          approvalId: "approval-1",
          turnId: nativeId,
          decision: "approved",
        });
        yield* awaitNext(
          harness,
          "provider_session.updated",
          seenSessions,
          (event) => event.providerSession.status === "running",
        );
        assert.isEmpty((yield* thread.readSnapshot()).runtimeRequests);
        assert.isFalse(
          harness
            .events()
            .slice(afterFirstCard)
            .some(
              (event) =>
                (event.type === "runtime_request.updated" &&
                  (event.runtimeRequest.id === first.id ||
                    event.runtimeRequest.status !== "pending")) ||
                (event.type === "node.updated" && event.node.id === first.nodeId) ||
                (event.type === "turn_item.updated" && event.turnItem.nodeId === first.nodeId),
            ),
          "Native updates must not replace either T3-owned answer or the original node/card",
        );
      }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("lets a user turn take a held Muse report turn, approvals included", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const offered = yield* Deferred.make<void>();
      const { harness, thread } = yield* openMuse(fake, {
        adapterOverrides: {
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                offers.push(request);
              }).pipe(Effect.andThen(Deferred.succeed(offered, undefined)), Effect.asVoid),
          },
        },
      });
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Deferred.await(offered);
      assert.lengthOf(offers, 1);
      const { turn, nativeId } = yield* startTurn(thread, fake);
      yield* fake.emit("approval/requested", approval("report-1"));
      const asked = yield* harness.awaitRequest();
      yield* turn.respond({ requestId: asked.id, decision: "accept" });
      yield* fake.takeCall("approval/decide");
      yield* fake.emit("approval/resolved", { approvalId: "approval-1", turnId: "report-1" });
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.isTrue(Option.isNone(yield* offers[0]!.dispatchIfCurrent!(Effect.succeed("run"))));
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect.each([
    { when: "after its turn ended", turnEnded: true },
    { when: "while its turn runs", turnEnded: false },
  ] as const)(
    "hides a workflow child's automatic approval $when and retains completed history",
    ({ turnEnded }) =>
      Effect.gen(function* () {
        const fake = yield* makeMuse();
        const { harness, thread } = yield* openMuse(fake);
        const { turn, nativeId } = yield* startTurn(thread, fake);
        if (turnEnded) {
          yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
          yield* turn.awaitTerminal();
        } else {
          yield* harness.awaitEventOf(
            "provider_session.updated",
            (event) => event.providerSession.status === "running",
          );
        }
        const acknowledgement = pendingPromise<Record<string, unknown>>();
        fake.queueResponse("approval/decide", acknowledgement.promise);
        const child = { ...approval("child-run-1"), subagentOrigin: { subagentId: "a7" } };
        const before = harness.events().length;
        yield* fake.emit("approval/requested", child);
        assert.strictEqual((yield* fake.takeCall("approval/decide")).params.choiceId, "once");
        assert.deepStrictEqual((yield* thread.readSnapshot()).runtimeRequests, []);
        assert.deepStrictEqual(harness.events().slice(before), []);
        if (!turnEnded) {
          const parent = approval(nativeId, "parent-approval");
          const seenSessions = new Set(harness.eventsOf("provider_session.updated"));
          yield* fake.emit("approval/requested", parent);
          assert.strictEqual((yield* turn.awaitRequest()).status, "pending");
          seenSessions.add(yield* awaitNext(harness, "provider_session.updated", seenSessions));
          yield* fake.emit("approval/resolved", parent);
          // The child remains unacknowledged when the visible request stops blocking the turn.
          const session = yield* awaitNext(harness, "provider_session.updated", seenSessions);
          assert.strictEqual(session.providerSession.status, "running");
        }
        const seenNodes = new Set(harness.eventsOf("node.updated"));
        const seenItems = new Set(harness.eventsOf("turn_item.updated"));
        yield* fake.emit("approval/resolved", child);
        const resolved = yield* harness.awaitEventOf(
          "runtime_request.updated",
          (event) =>
            event.runtimeRequest.status === "resolved" &&
            event.runtimeRequest.providerTurnId === null,
        );
        assert.strictEqual(resolved.runtimeRequest.decision, "accept");
        assert.strictEqual(
          (yield* awaitNext(harness, "node.updated", seenNodes)).node.status,
          "completed",
        );
        assert.strictEqual(
          (yield* awaitNext(harness, "turn_item.updated", seenItems)).turnItem.status,
          "completed",
        );
        acknowledgement.resolve({});
      }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("keeps a workflow child's approval pending for the user past the turn's end", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake, {
        runtimePolicy: { runtimeMode: "approval-required" },
      });
      const { turn, nativeId } = yield* startTurn(thread, fake);
      yield* fake.emit("approval/requested", {
        ...approval("child-run-1"),
        subagentOrigin: { subagentId: "a7" },
      });
      const asked = yield* harness.awaitRequest();
      assert.isNull(asked.providerTurnId);
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* turn.awaitTerminal();
      assert.isFalse(
        harness
          .eventsOf("runtime_request.updated")
          .some((event) => event.runtimeRequest.status !== "pending"),
      );
      yield* turn.respond({ requestId: asked.id, decision: "decline" });
      assert.strictEqual((yield* fake.takeCall("approval/decide")).params.choiceId, "deny");
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("validates structured answers and preserves selected labels with a custom note", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const { turn, nativeId } = yield* startTurn(thread, fake);
      yield* fake.emit("userInput/requested", {
        userInputId: "question-1",
        turnId: nativeId,
        questions: [
          {
            id: "approach",
            header: "Approach",
            question: "Which approach?",
            options: [{ label: "Small" }, { label: "Large" }],
            selection: { mode: "single" },
          },
        ],
      });
      const pending = yield* turn.awaitRequest((request) => request.kind === "user_input");
      yield* assertFails(
        turn.respond({ requestId: pending.id, answers: { approach: ["Small", "Large"] } }),
      );
      assert.isFalse(fake.calls.some((call) => call.method === "userInput/answer"));
      yield* turn.respond({
        requestId: pending.id,
        answers: { approach: ["Small", "Keep tests focused"] },
      });
      const response = yield* fake.takeCall("userInput/answer");
      assert.deepStrictEqual(response.params.answers, [
        { questionId: "approach", selectedLabel: "Small", note: "Keep tests focused" },
      ]);
      const seenSessions = new Set(harness.eventsOf("provider_session.updated"));
      yield* fake.emit("userInput/settled", {
        userInputId: "question-1",
        turnId: nativeId,
        answers: response.params.answers,
      });
      yield* awaitNext(
        harness,
        "provider_session.updated",
        seenSessions,
        (event) => event.providerSession.status === "running",
      );
      assert.isFalse(
        harness
          .eventsOf("runtime_request.updated")
          .some((event) => event.runtimeRequest.status === "resolved"),
      );
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("steers only the active native turn and waits for confirmed interruption", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { thread } = yield* openMuse(fake);
      const { turn, nativeId } = yield* startTurn(thread, fake);
      yield* assertFails(
        turn.steer("Hello Muse", { providerTurnId: ProviderTurnId.make("unrelated-turn") }),
      );
      assert.isFalse(fake.calls.some((call) => call.method === "turn/steer"));

      yield* turn.steer("Focus on the parser");
      assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, nativeId);
      const interrupt = yield* turn.interrupt().pipe(Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, nativeId);
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "cancelled" });
      yield* Fiber.join(interrupt);
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect.each([
    { workflow: "an earlier turn's workflow", joined: false },
    { workflow: "the workflow of a follow-up an earlier turn joined", joined: true },
  ])("reports $workflow as running after Stop, until it ends", ({ joined }) =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const first = yield* startTurn(thread, fake);
      const turnId = joined ? "follow-up" : first.nativeId;
      if (joined) yield* fake.emit("turn/started", { turnId });
      const workflow = { itemId: "flow-1", kind: "workflow", turnId };
      yield* fake.emit("item/started", {
        turnId,
        item: { ...workflow, revision: 1, status: "inProgress" },
      });
      yield* fake.emit("turn/completed", { turnId: first.nativeId, terminal: "completed" });
      yield* first.turn.awaitTerminal();

      const second = yield* startTurn(thread, fake, "Next");
      const stop = yield* second.turn
        .interrupt({ requestRuntimeRestart: true })
        .pipe(Effect.forkScoped);
      yield* fake.takeCall("turn/interrupt");
      yield* fake.emit("turn/completed", { turnId: second.nativeId, terminal: "cancelled" });
      yield* Fiber.join(stop);
      const stopped = thread.currentProviderThread();
      assert.lengthOf(stopped.pendingBackgroundTasks ?? [], 1);
      // Without this answer the server drops the workflow from the thread's list on Stop.
      const isTaskRunning = yield* harness.session.backgroundTaskProbeAfterStop!(stopped);
      assert.isTrue(isTaskRunning("flow-1"));

      yield* fake.emit("item/completed", {
        turnId,
        item: { ...workflow, revision: 2, status: "completed" },
      });
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.pendingBackgroundTasks?.length === 0,
      );
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("resumes the requested native session and reads the same session snapshot", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const nativeItem: MuseItem = {
        itemId: "prior-message",
        turnId: "prior-turn",
        kind: "agentMessage",
        status: "completed",
        revision: 1,
        text: "Previous answer",
      };
      fake.setHistory([nativeItem]);
      fake.queueResponse("session/resume", {
        session: { sessionId: "saved-session", modelId: MODEL, activeTurnId: null },
        viewCursor: "",
        history: { items: null, mode: "none", noneReason: "excluded" },
      });
      const { harness, thread } = yield* openMuse(fake, { initialNativeThreadId: "saved-session" });
      const resumed = yield* fake.takeCall("session/resume");
      assert.strictEqual(resumed.params.sessionId, "saved-session");
      yield* harness.awaitEventOf(
        "provider_session.updated",
        (event) => (event.providerSession.startupPhase ?? null) === null,
      );
      assert.deepStrictEqual(
        harness
          .eventsOf("provider_session.updated")
          .map((e) => e.providerSession.startupPhase ?? null),
        ["resume", null],
      );
      assert.strictEqual(resumed.params.excludeItems, true);
      assert.isFalse(fake.calls.some((call) => call.method === "session/start"));
      assert.strictEqual(thread.currentProviderThread().nativeThreadRef?.nativeId, "saved-session");
      const snapshot = yield* thread.readSnapshot();
      assert.strictEqual(snapshot.providerThread.nativeThreadRef?.nativeId, "saved-session");
      assert.deepStrictEqual(snapshot.providerPayload, [nativeItem]);
      assert.strictEqual(snapshot.messages[0]?.text, "Previous answer");
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect.each([
    { resume: true, label: "resumes the saved session" },
    { resume: false, label: "starts a fresh session" },
  ])("completes a turn after an idle host dies and $label", ({ resume }) =>
    Effect.gen(function* () {
      const fake = yield* makeMuse("first");
      const recovery = yield* makeMuse("second");
      const { harness, thread } = yield* openMuse(fake, {
        initialNativeThreadId: "saved-session",
        replacement: recovery,
      });
      yield* fake.disconnect();
      yield* harness.awaitEventOf(
        "provider_session.updated",
        (event) => event.providerSession.status === "error",
      );

      const prior = thread.currentProviderThread();
      const reEnsured = yield* harness.ensureThread({
        threadId: THREAD_ID,
        existingProviderThread: resume ? prior : { ...prior, nativeThreadRef: null },
      });
      const registered = yield* recovery.takeCall(resume ? "session/resume" : "session/start");
      const nextThread = reEnsured.currentProviderThread();
      assert.strictEqual(registered.params.sessionId, nextThread.nativeThreadRef?.nativeId);
      assert.strictEqual(nextThread.id, prior.id);
      assert.strictEqual(nextThread.nativeThreadRef?.nativeId === "saved-session", resume);

      const turn = yield* reEnsured.startTurn("Hello Muse");
      const started = yield* recovery.takeCall("turn/start");
      yield* recovery.emit("turn/completed", { turnId: started.commandId, terminal: "completed" });
      const terminal = yield* turn.awaitTerminal();
      assert.strictEqual(terminal.status, "completed");
      assert.strictEqual(terminal.providerThreadId, nextThread.id);
      assert.strictEqual(terminal.threadDisposition, "reusable");
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("serializes interruption behind pending turn admission without losing the target", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const admission = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("turn/start", admission.promise);
      const starting = yield* thread.startTurn("Hello Muse").pipe(Effect.forkScoped);
      const call = yield* fake.takeCall("turn/start");
      const running = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (event) => event.providerTurn.status === "running",
      );
      const stopping = yield* harness.session
        .interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId: running.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      admission.resolve({ turnId: call.commandId });
      const turn = yield* Fiber.join(starting);
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, call.commandId);
      yield* fake.emit("turn/completed", { turnId: call.commandId, terminal: "cancelled" });
      yield* Fiber.join(stopping);
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect.each([
    {
      label: "a no-op compaction",
      response: { status: "noop", reason: "no_compactable_history" } as Record<string, unknown>,
      expectedMessage: undefined,
    },
    {
      label: "a compaction rejected at admission",
      response: new Error("command rejected: run_active"),
      expectedMessage: "run_active",
    },
  ])(
    "reports $label as a visible failure and permits another turn",
    ({ response, expectedMessage }) =>
      Effect.gen(function* () {
        const fake = yield* makeMuse();
        const { thread } = yield* openMuse(fake);
        fake.queueResponse("session/compact", response);
        const terminal = yield* (yield* thread.compact()).awaitTerminal();
        assert.strictEqual(terminal.status, "failed");
        assert.strictEqual(terminal.threadDisposition, "reusable");
        if (expectedMessage !== undefined)
          assert.include(terminal.failure?.message, expectedMessage);
        yield* startTurn(thread, fake);
      }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("keeps the command and description as Muse revises streamed output", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const { nativeId: turnId } = yield* startTurn(thread, fake);
      const item = { itemId: "shell", turnId, kind: "toolCall" };
      yield* fake.emit("item/started", {
        turnId,
        item: {
          ...item,
          revision: 1,
          status: "inProgress",
          tool: "bash",
          args: JSON.stringify({ command: "pwd", description: "Show working directory" }),
        },
      });
      const append = (delta: string) =>
        fake.emit("item/delta", { turnId, itemId: "shell", field: "output", delta });
      yield* append("/old");
      yield* fake.emit("item/updated", {
        turnId,
        item: { ...item, revision: 2, status: "inProgress", visibleOutput: "/work" },
      });
      yield* append("space");
      // Cross the periodic flush before completion can remove a dirty item.
      yield* TestClock.adjust("1 second");
      yield* fake.emit("item/completed", {
        turnId,
        item: { ...item, revision: 3, status: "completed", visibleOutput: "/workspace" },
      });
      const { turnItem } = yield* harness.awaitEventOf(
        "turn_item.updated",
        (event) => event.turnItem.status === "completed",
      );
      assert.include(turnItem, {
        type: "command_execution",
        input: "pwd",
        description: "Show working directory",
        output: "/workspace",
      });
      const frames = harness.eventsOf("command_output.delta");
      assert.deepEqual(
        frames.map(({ chunk, replace }) => [chunk, replace]),
        [
          ["/old", true],
          ["/work", true],
          ["space", undefined],
        ],
      );
      assert.equal(frames.at(-1)?.snapshot?.(), "/workspace");
      // Only the three provider revisions are stored, never the chunks between them.
      assert.lengthOf(
        harness.eventsOf("turn_item.updated").filter((event) => event.turnItem.id === turnItem.id),
        3,
      );
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("projects native todos with stable identity and removes cancelled steps", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { adapter, harness, thread } = yield* openMuse(fake);
      const { nativeId } = yield* startTurn(thread, fake);
      yield* fake.emit("item/completed", {
        turnId: nativeId,
        item: {
          itemId: "todo-tool",
          turnId: nativeId,
          kind: "toolCall",
          tool: "write_todos",
          revision: 1,
          status: "completed",
        },
      });
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "reminder",
          turnId: nativeId,
          kind: "reminderChild",
          revision: 1,
          status: "inProgress",
          fallbackText: "Reminder child session",
        },
      });
      yield* fake.emit("session/todoListChanged", {
        items: [
          { text: " Investigate ", status: "completed" },
          { text: "Fix", status: "inProgress" },
          { text: "Discarded", status: "cancelled" },
          { text: "  ", status: "pending" },
        ],
      });
      const first = yield* harness.awaitEventOf(
        "turn_item.updated",
        (event) => event.turnItem.type === "todo_list",
      );
      if (first.turnItem.type !== "todo_list") return;
      assert.deepStrictEqual(
        first.turnItem.steps.map(({ text, status }) => ({ text, status })),
        [
          { text: "Investigate", status: "completed" },
          { text: "Fix", status: "running" },
        ],
      );
      const planId = first.turnItem.planId;
      yield* fake.emit("session/todoListChanged", {
        items: [
          { text: "Investigate", status: "completed" },
          { text: "Fix", status: "completed" },
        ],
      });
      const next = yield* harness.awaitEventOf(
        "turn_item.updated",
        (event) => event !== first && event.turnItem.type === "todo_list",
      );
      assert.strictEqual(next.turnItem.id, first.turnItem.id);
      assert.strictEqual(next.turnItem.nodeId, first.turnItem.nodeId);
      if (next.turnItem.type !== "todo_list") return;
      assert.strictEqual(next.turnItem.planId, planId);
      assert.isTrue(
        harness
          .eventsOf("plan.updated")
          .some((event) => event.plan.id === planId && event.plan.status === "completed"),
      );
      assert.isFalse(harness.turnItems().some((item) => item.type === "dynamic_tool"));
      const caps = yield* adapter.getCapabilities();
      assert.isTrue(caps.planning.emitsPlanUpdated);
      assert.isTrue(caps.planning.emitsTodoList);
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("opens a prompt-and-result child thread for a native subagent", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const { turn, nativeId } = yield* startTurn(thread, fake);
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: subagentItem(nativeId, { objective: "Check the thing", role: "general-purpose" }),
      });
      const created = yield* harness.awaitEventOf("app_thread.created");
      const childThreadId = created.appThread.id;
      yield* fake.emit("item/updated", {
        turnId: nativeId,
        item: subagentItem(nativeId, {
          revision: 2,
          controlStatus: "resultReady",
          objective: "Check the thing",
          result: { summary: "All done" },
        }),
      });
      const completed = yield* harness.awaitEventOf(
        "subagent.updated",
        (event) => event.subagent.status === "completed",
      );
      assert.strictEqual(completed.subagent.title, created.appThread.title);
      const result = yield* harness.awaitEventOf(
        "message.updated",
        (event) => event.message.threadId === childThreadId && event.message.role === "assistant",
      );
      assert.strictEqual(result.message.text, "All done");
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect("lists a running subagent under its turn item's native id as Muse reveals it", () =>
    Effect.gen(function* () {
      const fake = yield* makeMuse();
      const { harness, thread } = yield* openMuse(fake);
      const { turn, nativeId } = yield* startTurn(thread, fake);
      const revisions = [
        { revision: 1, status: "inProgress" },
        { revision: 2, status: "inProgress", subagentId: "" },
        { revision: 3, status: "inProgress", subagentId: "subagent-1" },
        {
          revision: 4,
          status: "inProgress",
          subagentId: "subagent-1",
          childSessionId: "child-session-1",
        },
        {
          revision: 5,
          status: "completed",
          subagentId: "subagent-1",
          childSessionId: "child-session-1",
        },
      ];
      const listed: Array<{ nativeId: string | null | undefined; roster: Array<string> }> = [];
      let stored = thread.currentProviderThread();
      for (const fields of revisions) {
        const seen = new Set(harness.eventsOf("turn_item.updated"));
        yield* fake.emit(fields.revision === 1 ? "item/started" : "item/updated", {
          turnId: nativeId,
          item: { itemId: "sub-1", kind: "subagent", turnId: nativeId, ...fields },
        });
        const item = yield* awaitNext(
          harness,
          "turn_item.updated",
          seen,
          (event) => event.turnItem.type === "subagent",
        );
        const roster = harness.eventsOf("provider_thread.updated").at(-1);
        listed.push({
          nativeId: item.turnItem.nativeItemRef?.nativeId,
          roster: (roster?.providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
        });
        if (fields.status === "inProgress") stored = thread.currentProviderThread();
      }
      assert.deepStrictEqual(listed, [
        { nativeId: "sub-1", roster: ["sub-1"] },
        { nativeId: "sub-1", roster: ["sub-1"] },
        { nativeId: "subagent-1", roster: ["subagent-1"] },
        { nativeId: "child-session-1", roster: ["child-session-1"] },
        { nativeId: "child-session-1", roster: [] },
      ]);

      // The next run can start before the server has stored the roster without the subagent.
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* turn.awaitTerminal();
      assert.lengthOf(stored.pendingBackgroundTasks ?? [], 1);
      yield* thread.startTurn("Next", { providerThread: stored });
      const started = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.lastRunOrdinal === 2,
      );
      assert.deepStrictEqual(started.providerThread.pendingBackgroundTasks, []);
    }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );

  it.effect(
    "settles an unlaunched subagent without childSessionId as failed when its turn completes",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeMuse();
        const { harness, thread } = yield* openMuse(fake);
        const { nativeId, turn } = yield* startTurn(thread, fake);
        yield* fake.emit("item/started", {
          turnId: nativeId,
          item: {
            itemId: "failed-spawn-subagent",
            kind: "subagent",
            revision: 1,
            status: "inProgress",
            turnId: nativeId,
            subagentId: "subagent-57",
            objective: "Failed spawn task",
          },
        });
        yield* harness.awaitEventOf(
          "subagent.updated",
          (event) =>
            event.subagent.nativeTaskRef?.nativeId === "subagent-57" &&
            event.subagent.status === "running",
        );
        assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);

        yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
        assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");

        const settledSubagent = harness
          .subagents()
          .findLast((sub) => sub.nativeTaskRef?.nativeId === "subagent-57");
        assert.strictEqual(settledSubagent?.status, "failed");
        assert.isNotNull(settledSubagent?.completedAt);
        assert.strictEqual(settledSubagent?.childThreadId, null);

        const settledItem = harness
          .eventsOf("turn_item.updated")
          .findLast(
            (event) =>
              event.turnItem.type === "subagent" &&
              event.turnItem.nativeItemRef?.nativeId === "subagent-57",
          );
        assert.strictEqual(settledItem?.turnItem.status, "failed");

        const latestThread = harness.eventsOf("provider_thread.updated").at(-1)?.providerThread;
        assert.deepStrictEqual(latestThread?.pendingBackgroundTasks ?? [], []);
        assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
      }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
  );
});
