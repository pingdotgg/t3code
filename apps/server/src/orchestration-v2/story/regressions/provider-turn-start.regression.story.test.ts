import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RunAttemptId,
  ScheduledTaskId,
  type OrchestrationV2ThreadProjection,
  type ProviderAuthState,
  type ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { withCheckpointRestoreReservation } from "../../../workspace/workspaceLease.ts";
import { Provider, Story, Thread } from "../Story.ts";

const scripted = Story.make({
  name: "provider-turn-start-errors",
  providers: { codex: { scriptOpenSession: true, scriptResumeThread: true } },
});
const story = Story.make({ name: "provider-turn-start-regressions" });
const retryDelays = [100, 200, 400, 800].map(Duration.millis);

const openError = (requiresSignIn = false) =>
  Story.fail(
    Provider.openSession,
    ({ driver, providerSessionId }) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver,
        providerSessionId,
        ...(requiresSignIn ? { requiresSignIn: true } : {}),
        cause: new Error("Session initialization failed"),
      }),
  );

const closeNativeSession = (threadId: ThreadId) =>
  Story.action(
    "close the live provider process",
    Effect.fn("closeNativeSession")(function* ({ orchestrator, sessions }) {
      const { providerSessions } = yield* orchestrator.getThreadProjection(threadId);
      yield* sessions.close(required(providerSessions[0]).id);
    }),
  );

function required<A>(value: A | undefined): A {
  assert.isDefined(value);
  return value;
}

const updateRun = (
  threadId: ThreadId,
  label: string,
  update: (
    projection: OrchestrationV2ThreadProjection,
  ) => Pick<OrchestrationV2ThreadProjection["runs"][number], "status"> &
    Partial<OrchestrationV2ThreadProjection["runs"][number]>,
) =>
  Story.action(
    label,
    Effect.fn("updateRun")(function* ({ orchestrator, eventSink }) {
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = required(projection.runs.at(-1));
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`fixture:${threadId}:${label}`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: yield* DateTime.now,
            payload: { ...run, ...update(projection) },
          },
        ],
      });
    }),
  );

const replaceAttempt = (threadId: ThreadId) =>
  Story.action(
    "commit the replacement attempt while startup is paused",
    Effect.fn("replaceAttempt")(function* ({ orchestrator, eventSink }) {
      const { runs, attempts } = yield* orchestrator.getThreadProjection(threadId);
      const run = required(runs.at(-1));
      const attempt = required(attempts.find(({ id }) => id === run.activeAttemptId));
      const replacementId = RunAttemptId.make(`replacement:${run.id}`);
      const occurredAt = yield* DateTime.now;
      const event = { threadId, runId: run.id, occurredAt };
      yield* eventSink.write({
        events: [
          {
            ...event,
            id: EventId.make(`superseded:${attempt.id}`),
            type: "run-attempt.updated",
            payload: { ...attempt, status: "superseded", completedAt: occurredAt },
          },
          {
            ...event,
            id: EventId.make(`created:${replacementId}`),
            type: "run-attempt.created",
            payload: {
              ...attempt,
              id: replacementId,
              attemptOrdinal: attempt.attemptOrdinal + 1,
              reason: "steering_restart",
              status: run.status === "starting" ? "pending" : "interrupted",
              startedAt: null,
              completedAt: run.status === "starting" ? null : occurredAt,
            },
          },
          {
            ...event,
            id: EventId.make(`active:${replacementId}`),
            type: "run.updated",
            payload: { ...run, activeAttemptId: replacementId },
          },
        ],
      });
    }),
  );

const assertStartupFailure = (thread: ThreadId, title: string) =>
  Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
    assert.equal(runs.at(-1)?.status, "failed");
    assert.isNull(runs.at(-1)?.startedAt);
    assert.equal(attempts.at(-1)?.status, "failed");
    assert.isNull(attempts.at(-1)?.startedAt);
    assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
    assert.equal(turnItems.findLast((item) => item.type === "error")?.title, title);
  });

describe("Regressions: Provider turn startup", () => {
  it.effect.each([false, true])(
    "settles session-open failure at the right attempt (sign-in = %s)",
    (signIn) => {
      const thread = Thread.ref("session-open");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        openError(signIn),
        signIn
          ? [Story.advance("2 seconds")]
          : retryDelays.flatMap((delay) => [
              Story.runs(thread, ["starting"]),
              Story.advance(delay),
              Story.call(Provider.openSession, { threadId: thread }),
              openError(),
            ]),
        assertStartupFailure(thread, "Provider session failed to open"),
      );
    },
  );

  it.effect("does not replace a native conversation held by another client", () => {
    const thread = Thread.ref("native-in-use");
    const detail = "This conversation is open in another Codex client.";
    const held = [
      Story.call(Provider.resumeThread, {
        threadId: thread,
        nativeThreadId: `native:codex:${thread}`,
      }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterThreadInUseError({
            driver,
            providerThreadId,
            detail,
            cause: new Error("Native conversation already has a writer"),
          }),
      ),
    ];
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Establish conversation")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, "Establish conversation"),
      Story.emit(Provider.turnCompleted(thread)),
      closeNativeSession(thread),

      Story.when(Thread.send(thread, "Continue here")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      held,
      ...retryDelays.map((delay) => [Story.advance(delay), ...held]),
      Story.runs(thread, ["completed", "failed"]),
      Story.projection(thread, ({ contextHandoffs, providerThreads, turnItems }) => {
        assert.deepEqual(
          providerThreads.map((item) => item.nativeThreadRef?.nativeId),
          [`native:codex:${thread}`],
        );
        assert.isEmpty(contextHandoffs);
        assert.equal(turnItems.findLast((item) => item.type === "error")?.failure?.message, detail);
      }),
    );
  });

  it.effect.each([false, true])(
    "drops stale startup work after %s (true = replacement, false = stop)",
    (replaced) => {
      const thread = Thread.ref("stale-start");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Original")),
        Story.call(Provider.openSession, { threadId: thread }),
        replaced
          ? [replaceAttempt(thread), Story.succeed(Provider.openSession)]
          : Story.when(Thread.stop(thread)),
        Story.projection(thread, ({ runs, attempts, providerThreads, providerTurns }) => {
          if (replaced) {
            assert.equal(runs[0]?.activeAttemptId, attempts[1]?.id);
            assert.equal(attempts[0]?.status, "superseded");
            assert.equal(attempts[1]?.status, "pending");
          } else {
            assert.equal(runs[0]?.status, "interrupted");
          }
          assert.isNull(providerThreads[0]?.nativeThreadRef);
          assert.isEmpty(providerTurns);
        }),
      );
    },
  );

  it.effect.each([
    { superseded: false, cleanupFails: false },
    { superseded: true, cleanupFails: false },
    { superseded: false, cleanupFails: true },
  ])(
    "recovers abandoned native work (superseded = $superseded, cleanup fails = $cleanupFails)",
    ({ superseded, cleanupFails }) => {
      const thread = Thread.ref("abandoned-turn");
      const nativeId = `native:codex:${thread}`;
      const cleanup = Story.call(Provider.interruptTurn, {
        threadId: thread,
        requestRuntimeRestart: true,
      });
      const failCleanup = Story.fail(
        Provider.interruptTurn,
        ({ driver, providerThreadId, providerTurnId }) =>
          new ProviderAdapter.ProviderAdapterInterruptError({
            driver,
            providerThreadId,
            providerTurnId,
          }),
      );
      return story(
        Story.runningTurn(thread, "Abandoned request"),
        updateRun(
          thread,
          "settle the app run without a provider terminal event",
          ({ updatedAt }) => ({
            status: superseded ? "interrupted" : "failed",
            completedAt: updatedAt,
          }),
        ),
        superseded ? replaceAttempt(thread) : [],
        Story.when(Thread.send(thread, "Next request")),
        cleanup,
        cleanupFails
          ? [
              failCleanup,
              ...retryDelays.flatMap((delay) => [Story.advance(delay), cleanup, failCleanup]),
              assertStartupFailure(thread, "Provider turn recovery failed"),
            ]
          : [
              Story.succeed(Provider.interruptTurn),
              ...Story.turnStarts(thread, /Next request$/),
              Story.projection(thread, ({ providerThreads, providerTurns, runs }) => {
                assert.equal(providerTurns[0]?.status, "interrupted");
                assert.isNotNull(providerTurns[0]?.completedAt);
                assert.equal(providerThreads[0]?.nativeThreadRef?.nativeId, nativeId);
                assert.equal(runs.at(-1)?.status, "running");
              }),
            ],
      );
    },
  );

  it.effect(
    "does not claim that an external turn stopped when startup retries are exhausted",
    () => {
      const thread = Thread.ref("external-turn");
      const external = ProviderTurnId.make("external-turn-still-running");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        Story.action(
          "record a turn still running on the previous attempt",
          Effect.fn("recordExternalTurn")(function* ({ orchestrator, eventSink }) {
            const { runs, attempts, providerThreads, updatedAt } =
              yield* orchestrator.getThreadProjection(thread);
            const run = required(runs[0]);
            const attempt = required(attempts[0]);
            const providerThread = required(providerThreads[0]);
            const superseded = RunAttemptId.make("external-attempt");
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("external-attempt-superseded"),
                  type: "run-attempt.created",
                  threadId: thread,
                  runId: run.id,
                  occurredAt: updatedAt,
                  payload: { ...attempt, id: superseded, status: "superseded", attemptOrdinal: 2 },
                },
                {
                  id: EventId.make("external-turn-observed"),
                  type: "provider-turn.updated",
                  threadId: thread,
                  runId: run.id,
                  occurredAt: updatedAt,
                  payload: {
                    id: external,
                    providerThreadId: providerThread.id,
                    nodeId: attempt.rootNodeId,
                    runAttemptId: superseded,
                    nativeTurnRef: null,
                    ordinal: 1,
                    status: "running",
                    startedAt: updatedAt,
                    completedAt: null,
                  },
                },
              ],
            });
          }),
        ),
        openError(),
        ...retryDelays.flatMap((delay) => [
          Story.advance(delay),
          Story.call(Provider.openSession, { threadId: thread }),
          openError(),
        ]),
        Story.runs(thread, ["failed"]),
        Story.projection(thread, ({ providerTurns }) => {
          assert.lengthOf(providerTurns, 1);
          assert.equal(providerTurns[0]?.id, external);
          assert.equal(providerTurns[0]?.status, "running");
          assert.isNull(providerTurns[0]?.completedAt);
        }),
      );
    },
  );

  it.effect.each(["resume", "stop"])(
    "waits for an overlapping restore before checking whether to %s startup",
    (afterRestore) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-restore-" });
        const cwd = path.join(root, "packages", "app");
        yield* fs.makeDirectory(cwd, { recursive: true });
        const release = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const thread = Thread.ref("overlapping-restore");
        yield* story(
          Story.when(Thread.create(thread, { worktreePath: cwd })),
          Story.action(
            "pause checkpoint restoration in the parent checkout",
            Effect.fn("pauseCheckpointRestore")(function* () {
              yield* withCheckpointRestoreReservation(
                fs,
                path,
                root,
                Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
              ).pipe(Effect.forkScoped);
              yield* Deferred.await(entered);
            }),
          ),
          Story.when(Thread.send(thread, "Work starts after restore")),
          Story.runs(thread, ["starting"]),
          afterRestore === "stop"
            ? updateRun(
                thread,
                "settle the run while its checkout is reserved",
                ({ updatedAt }) => ({
                  status: "interrupted",
                  completedAt: updatedAt,
                }),
              )
            : [],
          Story.action("finish restoring the checkout", () => Deferred.succeed(release, undefined)),
          afterRestore === "stop"
            ? Story.runs(thread, ["interrupted"])
            : Story.turnStarts(thread, "Work starts after restore"),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([0, 1])(
    "keeps provider startup pending until blocking workspace setup exits (%s)",
    (exitCode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-setup-" });
        const thread = Thread.ref("blocking-setup");
        const release = yield* Deferred.make<void>();
        let pending = true;
        let setupRuns = 0;
        const setupStory = Story.make({
          name: "blocking-workspace-setup",
          providers: { codex: { scriptOpenSession: true } },
          worktreeSetup: {
            pending: ({ projectId, worktreePath }) =>
              Effect.sync(() =>
                pending && worktreePath === cwd
                  ? {
                      worktreePath,
                      project: {
                        id: projectId,
                        title: "Setup project",
                        workspaceRoot: cwd,
                        defaultModelSelection: null,
                        scripts: [],
                        createdAt: "2026-03-24T00:00:00.000Z",
                        updatedAt: "2026-03-24T00:00:00.000Z",
                        deletedAt: null,
                      },
                    }
                  : undefined,
              ),
            run: Effect.fn("completeSetup")(function* () {
              const tracker = yield* Quiescence.Quiescence;
              setupRuns++;
              return {
                status: "started",
                scriptId: "setup",
                scriptName: "Setup",
                scriptCommand: "prepare-workspace",
                terminalId: "setup-terminal",
                cwd,
                async: false,
                completion: tracker.waiting(Deferred.await(release)).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      pending = exitCode !== 0;
                      return { exitCode, durationMs: 0 };
                    }),
                  ),
                ),
              };
            }),
          },
        });
        yield* setupStory(
          Story.when(Thread.create(thread, { worktreePath: cwd })),
          Story.when(Thread.send(thread, "Use the setup output")),
          Story.runs(thread, ["starting"]),
          Story.projection(thread, ({ providerSessions }) => {
            assert.equal(setupRuns, 1);
            assert.isEmpty(providerSessions);
          }),
          Story.action("finish blocking setup", () => Deferred.succeed(release, undefined)),
          exitCode === 0
            ? [
                Story.call(Provider.openSession, { threadId: thread }),
                Story.succeed(Provider.openSession),
                ...Story.turnStarts(thread, "Use the setup output"),
                Story.runs(thread, ["running"]),
              ]
            : [assertStartupFailure(thread, "Couldn't set up restored workspace")],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "allows an independent provider to start while a turn in the same checkout is running",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-shared-" });
        const concurrent = Story.make({
          name: "shared-checkout-start",
          providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
        });
        const first = Thread.ref("first");
        const second = Thread.ref("second");
        const { codex, claude } = concurrent.providers;
        yield* concurrent(
          Story.when(Thread.create(first, { worktreePath: cwd })),
          Story.when(Thread.send(first, "First provider")),
          Story.call(codex.startTurn, { threadId: first, text: "First provider" }),
          Story.runs(first, ["running"]),

          Story.when(
            Thread.create(second, {
              worktreePath: cwd,
              modelSelection: {
                instanceId: ProviderInstanceId.make("claude"),
                model: "claude-test",
              },
            }),
          ),
          Story.when(Thread.send(second, "Second provider")),
          Story.turnStarts(second, "Second provider", { provider: claude }),
          Story.succeed(codex.startTurn),
          Story.runs(second, ["running"]),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["person", "agent", "schedule"])(
    "routes /logout from %s through provider auth",
    (sender) => {
      const codex = ProviderInstanceId.make("codex");
      const driver = ProviderDriverKind.make("codex");
      const idle: ProviderAuthState = {
        instanceId: codex,
        phase: "idle",
        flowId: null,
        authorizationUrl: null,
        expiresAt: null,
        message: null,
      };
      let logouts = 0;
      const instance: ProviderInstance = {
        instanceId: codex,
        driverKind: driver,
        enabled: true,
        displayName: undefined,
        continuationIdentity: { driverKind: driver, continuationKey: codex },
        get snapshot(): never {
          throw new Error("Unexpected provider snapshot read");
        },
        get orchestrationAdapter(): never {
          throw new Error("Use the scripted adapter");
        },
        get textGeneration(): never {
          throw new Error("Unexpected text generation");
        },
        auth: {
          isLogoutPrompt: (text, attachments) => text === "/logout" && !attachments,
          start: () => Effect.die("Unexpected sign-in"),
          complete: () => Effect.die("Unexpected sign-in completion"),
          cancel: () => Effect.die("Unexpected sign-in cancellation"),
          subscribe: () => Stream.succeed(idle),
          logout: (stopSessions) =>
            stopSessions.pipe(
              Effect.andThen(
                Effect.sync(() => {
                  logouts++;
                  return idle;
                }),
              ),
            ),
        },
      };
      const authStory = Story.make({
        name: "provider-logout",
        providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
        providerInstances: {
          getInstance: (id) => Effect.succeed(id === codex ? instance : undefined),
        },
      });
      const thread = Thread.ref("provider-logout");
      const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-test" };
      return authStory(
        Story.runningTurn(thread, "Start native conversation"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.switchProvider(thread, claude)),
        Story.call(Provider.unloadThread, { threadId: thread }),
        Story.succeed(Provider.unloadThread),
        Story.when(
          Thread.send(
            thread,
            "/logout",
            sender === "agent"
              ? { createdBy: "agent", creationSource: "mcp" }
              : sender === "schedule"
                ? { scheduledTaskId: ScheduledTaskId.make("scheduled-logout") }
                : {},
          ),
        ),
        Story.runs(thread, ["completed", sender === "person" ? "completed" : "failed"]),
        Story.projection(thread, ({ providerThreads, providerTurns, turnItems }) => {
          assert.equal(logouts, sender === "person" ? 1 : 0);
          assert.lengthOf(providerTurns, 1);
          assert.equal(
            providerThreads.find((item) => item.providerInstanceId === claude.instanceId)?.status,
            "not_loaded",
          );
          if (sender === "person") {
            assert.isTrue(
              turnItems.some(
                (item) => item.type === "command_execution" && item.title === "Provider signed out",
              ),
            );
          } else {
            assert.match(
              turnItems.findLast((item) => item.type === "error")?.failure?.message ?? "",
              /Only a person can sign out/,
            );
          }
        }),
      );
    },
  );
});
