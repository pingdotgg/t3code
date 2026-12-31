import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Provider turn startup", () => {
  const story = Story.make({
    name: "provider-turn-start",
    providers: { codex: { supportsResumeTurn: true } },
  });

  it.effect.each([true, false])(
    "continues the original request with native acceptance = %s",
    (accepted) => {
      const thread = Thread.ref("manual-continuation");
      return story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Original request")),
        Story.call(Provider.startTurn, { threadId: thread, text: "Original request" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnInterrupted(thread, accepted ? {} : { promptDropped: true })),
        Story.runs(thread, ["interrupted"]),

        Story.when(Thread.continue(thread)),
        accepted
          ? [
              Story.call(Provider.resumeTurn, { threadId: thread }),
              Story.succeed(Provider.resumeTurn),
              Story.emit(Provider.turnRunning(thread)),
            ]
          : Story.turnStarts(thread, /Original request$/),
        Story.runs(thread, ["interrupted", "running"]),
      );
    },
  );

  it.effect("resends a message that failed on a missing workspace once the thread moves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-moved-" });
      const thread = Thread.ref("missing-workspace");
      yield* story(
        Story.when(Thread.create(thread, { worktreePath: `${cwd}/removed` })),
        Story.when(Thread.send(thread, "Original request")),
        Story.runs(thread, ["failed"]),

        Story.when(Thread.updateMetadata(thread, { worktreePath: cwd })),
        Story.when(Thread.continue(thread)),
        Story.call(Provider.startTurn, { threadId: thread, text: /Original request$/, cwd }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.runs(thread, ["failed", "running"]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("gives actionable guidance when native resume needs a new message", () => {
    const thread = Thread.ref("resume-unsupported");
    return Story.make({ name: "resume-unsupported" })(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.runs(thread, ["interrupted", "failed"]),
      Story.projection(thread, ({ turnItems }) => {
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(
          error?.failure?.message,
          "This provider cannot resume without a new message. Send a message to continue.",
        );
      }),
    );
  });

  it.effect("uses the new steering instruction when a manual continuation is restarted", () => {
    const thread = Thread.ref("steered-continuation");
    return story(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.call(Provider.resumeTurn, { threadId: thread }),
      Story.succeed(Provider.resumeTurn),
      Story.emit(Provider.turnRunning(thread)),

      Story.when(Thread.restart(thread, "New steering instruction")),
      Story.turnInterrupts(thread),
      Story.turnStarts(thread, "New steering instruction"),
      Story.projection(thread, ({ attempts }) => {
        assert.equal(attempts.at(-1)?.reason, "steering_restart");
      }),
    );
  });

  it.effect("carries side-chat context past a rejected prompt and delivers it once", () => {
    const parent = Thread.ref("parent");
    const side = Thread.ref("side");
    return story(
      Story.runningTurn(parent, "Investigate the workspace"),
      Story.emit(Provider.assistantMessage(parent, "SIDE_CHAT_FINDING")),
      Story.when(Thread.fork(parent, side, { sideChat: true })),

      Story.when(Thread.send(side, "First question")),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.succeed(Provider.forkThread),
      Story.call(Provider.startTurn, {
        threadId: side,
        text: /SIDE_CHAT_FINDING[\s\S]*First question/,
      }),
      Story.fail(
        Provider.startTurn,
        Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
      ),
      Story.runs(side, ["failed"]),
      Story.projection(side, ({ contextHandoffs }) => {
        assert.lengthOf(contextHandoffs, 1);
        assert.isUndefined(contextHandoffs[0]?.delivery);
      }),

      Story.when(Thread.send(side, "Second question")),
      Story.turnStarts(side, /SIDE_CHAT_FINDING[\s\S]*Second question/),
      Story.emit(Provider.turnCompleted(side)),
      Story.projection(side, ({ contextHandoffs, runs }) => {
        assert.equal(contextHandoffs[0]?.delivery?.status, "inline");
        assert.equal(contextHandoffs[0]?.delivery?.runId, runs[1]?.id);
      }),

      Story.when(Thread.send(side, "Follow-up without copied context")),
      Story.turnStarts(side, "Follow-up without copied context"),
    );
  });

  const sideQuestion = "What did the parent find?";
  const parentWorks = (parent: ThreadId) => [
    Story.runningTurn(parent, "Old request"),
    Story.emit(Provider.assistantMessage(parent, "SHARED_FINDING")),
  ];
  const askSide = (parent: ThreadId, side: ThreadId, modelSelection?: ModelSelection) => [
    Story.when(Thread.fork(parent, side, { sideChat: true })),
    Story.when(
      Thread.send(side, sideQuestion, modelSelection === undefined ? {} : { modelSelection }),
    ),
  ];
  // The saved summary goes out either way, so losing the native fork loses only tool output.
  const sideStarts = (side: ThreadId, forkedLive: boolean) => [
    Story.turnStarts(side, /SHARED_FINDING[\s\S]*What did the parent find\?$/),
    Story.projection(side, ({ providerThreads }) => {
      const forkedFrom = providerThreads.at(-1)?.forkedFrom;
      assert.equal(forkedFrom != null, forkedLive);
      assert.isUndefined(forkedFrom?.runAttemptId);
    }),
  ];
  const on = (model: string, contextWindow?: string): ModelSelection => ({
    instanceId: ProviderInstanceId.make(model.startsWith("claude") ? "claude" : "codex"),
    model,
    ...(contextWindow === undefined
      ? {}
      : { options: [{ id: "contextWindow", value: contextWindow }] }),
  });

  it.effect.each(["succeeds", "fails", "never answers"])(
    "[#55369] forks the parent's running first turn for a side chat (fork %s)",
    (outcome) => {
      const parent = Thread.ref("first-turn-parent");
      const side = Thread.ref("first-turn-side");
      return story(
        ...parentWorks(parent),
        ...askSide(parent, side),
        Story.call(Provider.forkThread, { threadId: side, sourceTurnOrdinal: undefined }),
        outcome === "succeeds"
          ? Story.succeed(Provider.forkThread)
          : outcome === "fails"
            ? Story.fail(Provider.forkThread, Provider.forkError("native session expired"))
            : Story.advance("121 seconds"),
        ...sideStarts(side, outcome === "succeeds"),
        Story.runs(parent, ["running"]),
      );
    },
  );

  it.effect.each(["continued", "moved to a new session"])(
    "[#55369] drops a side chat's fork when the parent was %s before it finished",
    (change) => {
      const parent = Thread.ref("changed-parent");
      const side = Thread.ref("changed-side");
      return story(
        ...parentWorks(parent),
        ...askSide(parent, side),
        Story.call(Provider.forkThread, { threadId: side }),
        ...(change === "continued"
          ? [
              Story.emit(Provider.turnCompleted(parent)),
              Story.when(Thread.send(parent, "New request")),
              Story.turnStarts(parent, "New request"),
              Story.succeed(Provider.forkThread),
            ]
          : [
              // A slow copy outlives the start that made it, and the next start picks it up.
              Story.advance("6 seconds"),
              Story.emit(Provider.nativeSessionReplaced(parent, "native:replaced")),
              Story.succeed(Provider.forkThread),
              Story.advance("1 second"),
            ]),
        ...sideStarts(side, false),
      );
    },
  );

  it.effect.each(["moved on", "cannot be read"])(
    "[#55369] keeps a side chat's session open when its parent %s after a slow fork",
    (change) => {
      const parent = Thread.ref("late-change-parent");
      const side = Thread.ref("late-change-side");
      let parentReads = 0;
      return Story.make({
        name: "side-chat-late-change",
        providers: { claude: { driver: "claudeAgent" } },
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) =>
            store.getThreadRecords(threadId, fields, filter).pipe(
              Effect.flatMap((records) =>
                // The copy was already checked, but the next start has not picked it up yet.
                threadId !== parent || !filter?.latestStartedRunOnly || ++parentReads < 4
                  ? Effect.succeed(records)
                  : change === "moved on"
                    ? Effect.succeed({ ...records, runs: [] })
                    : Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId })),
              ),
            ),
        }),
      })(
        ...parentWorks(parent),
        ...askSide(parent, side),
        Story.call(Provider.forkThread, { threadId: side }),
        Story.advance("6 seconds"),
        Story.succeed(Provider.forkThread),
        Story.advance("1 second"),
        ...sideStarts(side, false),
        // Only the side chat is left working on the session.
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("5 minutes"),
        Story.projection(side, ({ providerSessions }) => {
          assert.notEqual(providerSessions.at(-1)?.status, "stopped");
          assert.equal(parentReads, 4);
        }),
      );
    },
  );

  it.effect.each([
    "uses another model",
    "was steered onto another",
    "failed",
    "was cleared",
    "was rewound",
  ])("[#55369] starts a side chat from the summary when the parent %s", (reason) => {
    const parent = Thread.ref("ineligible-parent");
    const side = Thread.ref("ineligible-side");
    return story(
      ...(reason === "was cleared" || reason === "was rewound"
        ? [
            Story.runningTurn(parent, "Older request"),
            ...(reason === "was cleared"
              ? [Story.emit(Provider.turnInterrupted(parent))]
              : [
                  Story.emit(Provider.turnCompleted(parent)),
                  Story.when(Thread.rollback(parent, 0, { restoreFiles: false })),
                  Story.call(Provider.rollbackThread, { threadId: parent }),
                  Story.succeed(Provider.rollbackThread),
                ]),
            Story.when(
              Thread.send(parent, "Old request", { freshContext: reason === "was cleared" }),
            ),
            Story.turnStarts(parent, "Old request"),
            Story.emit(Provider.assistantMessage(parent, "SHARED_FINDING")),
          ]
        : parentWorks(parent)),
      ...(reason === "was steered onto another"
        ? [
            Story.when(Thread.steer(parent, "Go on", { modelSelection: on("test-model", "1m") })),
            Story.call(Provider.steerTurn, { threadId: parent }),
            Story.succeed(Provider.steerTurn),
          ]
        : []),
      ...(reason === "failed"
        ? [Story.emit(Provider.turnFailed(parent, { message: "Rejected history" }))]
        : []),
      ...askSide(
        parent,
        side,
        reason === "uses another model" ? on("test-model", "200k") : on("test-model"),
      ),
      ...sideStarts(side, false),
    );
  });

  it.effect("[#55369] starts a side chat from the summary while the parent is restarting", () => {
    const parent = Thread.ref("restarting-parent");
    const side = Thread.ref("restarting-side");
    return story(
      ...parentWorks(parent),
      Story.when(Thread.restart(parent, "Replacement request")),
      Story.call(Provider.interruptTurn, { threadId: parent }),
      ...askSide(parent, side),
      ...sideStarts(side, false),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(parent)),
      Story.turnStarts(parent, "Replacement request"),
    );
  });

  it.effect("[#55369] does not fork the parent once the side chat went on elsewhere", () => {
    const parent = Thread.ref("switched-back-parent");
    const side = Thread.ref("switched-back-side");
    return Story.make({
      name: "side-chat-switched-back",
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
    })(
      ...parentWorks(parent),
      ...askSide(parent, side),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.when(Thread.stop(side)),
      Story.when(Thread.send(side, "Second", { modelSelection: on("claude-sonnet-4-6") })),
      Story.turnStarts(side, /SHARED_FINDING[\s\S]*Second$/),
      Story.emit(Provider.turnCompleted(side)),
      Story.when(Thread.send(side, "Third", { modelSelection: on("test-model") })),
      Story.call(Provider.unloadThread, { threadId: side }),
      Story.succeed(Provider.unloadThread),
      Story.turnStarts(side, /Third$/),
    );
  });

  it.effect.each([true, false])(
    "uses the last kept fork boundary while the parent is busy (native capability = %s)",
    (canForkWhileSourceRunning) => {
      const forkStory = Story.make({
        name: "busy-parent-fork",
        providers: {
          codex: { capabilities: { threads: { canForkWhileSourceRunning } } },
        },
      });
      const parent = Thread.ref("fork-parent");
      const child = Thread.ref("fork-child");
      return forkStory(
        Story.runningTurn(parent, "KEPT_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "KEPT_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "DISCARDED_PROMPT")),
        Story.turnStarts(parent, "DISCARDED_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "DISCARDED_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: parent }),
        Story.succeed(Provider.rollbackThread),

        Story.when(Thread.fork(parent, child)),
        Story.when(
          Thread.send(child, "Continue from the fork"),
          Thread.send(parent, "CURRENT_PARENT_WORK"),
        ),
        canForkWhileSourceRunning
          ? [
              Story.call(Provider.forkThread, {
                threadId: child,
                sourceTurnOrdinal: 1,
                sourceTurnOrdinals: [1],
              }),
              Story.succeed(Provider.forkThread),
              ...Story.turnStarts(child, "Continue from the fork"),
            ]
          : Story.turnStarts(
              child,
              /^(?![\s\S]*(?:DISCARDED_HISTORY|CURRENT_PARENT_WORK))[\s\S]*KEPT_HISTORY[\s\S]*Continue from the fork$/,
            ),
        Story.turnStarts(parent, "CURRENT_PARENT_WORK"),
        Story.projection(child, ({ contextTransfers, contextHandoffs }) => {
          assert.deepEqual(
            contextHandoffs[0]?.coveredRunOrdinals,
            canForkWhileSourceRunning ? undefined : { from: 1, to: 1 },
          );
          assert.equal(
            contextTransfers[0]?.resolution?.strategy,
            canForkWhileSourceRunning ? "native_fork" : "portable_context",
          );
        }),
      );
    },
  );

  it.effect("retries session-open failures across backoff delays before failing the run", () => {
    const scripted = Story.make({
      name: "provider-turn-start-open-retry",
      providers: { codex: { scriptOpenSession: true } },
    });
    const retryDelays = [100, 200, 400, 800].map(Duration.millis);
    const openError = Story.fail(
      Provider.openSession,
      ({ driver, providerSessionId }) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver,
          providerSessionId,
          cause: new Error("Session initialization failed"),
        }),
    );
    const thread = Thread.ref("session-open-retry");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Start my work")),
      Story.call(Provider.openSession, { threadId: thread }),
      openError,
      ...retryDelays.flatMap((delay) => [
        Story.runs(thread, ["starting"]),
        Story.advance(delay),
        Story.call(Provider.openSession, { threadId: thread }),
        openError,
      ]),
      Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
        assert.equal(runs.at(-1)?.status, "failed");
        assert.isNull(runs.at(-1)?.startedAt);
        assert.equal(attempts.at(-1)?.status, "failed");
        assert.isNull(attempts.at(-1)?.startedAt);
        assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
        assert.equal(
          turnItems.findLast((item) => item.type === "error")?.title,
          "Provider session failed to open",
        );
      }),
    );
  });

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
});

const scripted = Story.make({
  name: "provider-turn-start-errors",
  providers: { codex: { scriptOpenSession: true, scriptResumeThread: true } },
});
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

const assertStartupFailure = (thread: ThreadId, title: string) =>
  Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
    assert.equal(runs.at(-1)?.status, "failed");
    assert.isNull(runs.at(-1)?.startedAt);
    assert.equal(attempts.at(-1)?.status, "failed");
    assert.isNull(attempts.at(-1)?.startedAt);
    assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
    assert.equal(turnItems.findLast((item) => item.type === "error")?.title, title);
  });

NodeV8.setFlagsFromString("--expose-gc");
const collectGarbage = NodeVM.runInNewContext("gc") as () => void;

describe("Regressions: Provider turn startup", () => {
  it.effect("a pull request wake tells the agent its thread stays snoozed with no end", () => {
    const thread = Thread.ref("snoozed-wake");
    const wake = Thread.queue(thread, "Pull request #7 has a conflict", {
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: {
          kind: "monitor",
          pullRequest: {
            host: "github.com",
            repository: "pingdotgg/t3code",
            number: 7,
            watchStartedAt: "2026-07-24T09:00:00.000Z",
            headSha: null,
          },
        },
        outcome: "failed",
        summary: "#7: merge conflict",
      },
    });
    return Story.make({ name: "snoozed-pr-wake" })(
      Story.runningTurn(thread, "Watch the PR"),
      Story.emit(Provider.turnCompleted(thread)),

      Story.when(Thread.snooze(thread, "2099-07-25T09:00:00.000Z")),
      Story.when(wake),
      Story.turnStarts(thread, /has a conflict$/),
      Story.emit(Provider.turnCompleted(thread)),

      Story.when(Thread.snooze(thread, INDEFINITE_SNOOZE_UNTIL)),
      Story.when(wake),
      Story.turnStarts(thread, /has a conflict\n\nThis thread is snoozed[\s\S]*unsnooze/),
      Story.projection(thread, (projection) => {
        assert.isNotNull(projection.thread.snoozedUntil);
      }),
    );
  });

  it.effect("a turn started after a provider switch lets go of earlier handoffs", () => {
    const thread = Thread.ref("switch-back-release");
    const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    let loaded: ReadonlyArray<WeakRef<object>> = [];
    let loadedEveryRun = false;
    const switchStory = Story.make({
      name: "switch-back-release",
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
      wrapProjectionStore: (store) => ({
        ...store,
        getTurnStartContext: (threadId, runId) =>
          store.getTurnStartContext(threadId, runId).pipe(
            Effect.tap((context) =>
              Effect.sync(() => {
                loadedEveryRun = !context.omittedCompletedRuns;
                loaded = context.contextHandoffs
                  .filter((handoff) => handoff.delivery !== undefined)
                  .map((handoff) => new WeakRef(handoff));
              }),
            ),
          ),
      }),
    });
    const { codex, claude } = switchStory.providers;
    return switchStory(
      Story.runningTurn(thread, "First request"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.switchProvider(thread, claudeModel)),
      Story.when(Thread.send(thread, "Second request")),
      Story.call(codex.unloadThread, { threadId: thread }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(thread, /Second request/, { provider: claude, model: claudeModel.model }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.switchProvider(thread, codexModel)),
      Story.when(Thread.send(thread, "Third request")),
      Story.call(claude.unloadThread, { threadId: thread }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(thread, /Third request/, { provider: codex, model: codexModel.model }),
      Story.projection(thread, ({ runs }) => {
        assert.equal(runs.at(-1)?.status, "running");
        // Only a start that loads every run can reuse the loaded context for its run records.
        assert.isTrue(loadedEveryRun);
        assert.lengthOf(loaded, 1);
        collectGarbage();
        assert.isUndefined(loaded[0]?.deref());
      }),
    );
  });

  it.effect.each([
    { carriesOver: "nothing", recovers: false },
    { carriesOver: "a turn run here", recovers: true },
  ] as const)(
    "[#64835] an import with $carriesOver to carry over, whose load fails, moves to a fresh session: $recovers",
    ({ recovers }) => {
      const thread = Thread.ref("imported-session");
      const ref = {
        driver: ProviderDriverKind.make("codex"),
        nativeId: "original",
        strength: "strong",
      } as const;
      const resume = [
        Story.call(Provider.resumeThread, { threadId: thread, nativeThreadId: ref.nativeId }),
        Story.fail(
          Provider.resumeThread,
          ({ driver, providerThreadId }) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerThreadId,
              providerSessionId: ProviderSessionId.make("import"),
            }),
        ),
      ];
      return Story.make({
        name: "imported-session",
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.when(Thread.create(thread, { importedNativeThread: { ref } })),
        ...(recovers
          ? [
              Story.when(Thread.send(thread, "Earlier constraints")),
              Story.call(Provider.resumeThread, { threadId: thread }),
              Story.succeed(Provider.resumeThread),
              Story.turnStarts(thread, "Earlier constraints"),
              Story.emit(Provider.turnCompleted(thread)),
              Story.emit(Provider.streamEnded(thread)),
            ]
          : []),
        Story.when(Thread.send(thread, "Continue here")),
        resume,
        recovers
          ? Story.turnStarts(thread, /Earlier constraints[\s\S]*Continue here/)
          : [
              ...retryDelays.flatMap((delay) => [Story.advance(delay), ...resume]),
              Story.runs(thread, ["failed"]),
              Story.projection(thread, ({ providerThreads }) => {
                assert.deepEqual(
                  providerThreads.map((item) => [item.status, item.nativeThreadRef]),
                  [["not_loaded", ref]],
                );
              }),
            ],
      );
    },
  );

  it.effect(
    "[#59997] a failed native resume restores prompts before the latest completed run",
    () => {
      const parent = Thread.ref("resume-source");
      const thread = Thread.ref("resume-older-prompts");
      return Story.make({
        name: "resume-older-prompts",
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.runningTurn(parent, "Original constraints"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.fork(parent, thread)),
        Story.when(Thread.send(thread, "Keep the first decision")),
        Story.call(Provider.forkThread, { threadId: thread }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(thread, "Keep the first decision"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Keep the second decision")),
        Story.turnStarts(thread, "Keep the second decision"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.emit(Provider.streamEnded(thread)),
        Story.when(Thread.send(thread, "Continue here")),
        Story.call(Provider.resumeThread, { threadId: thread }),
        Story.fail(
          Provider.resumeThread,
          ({ driver, providerThreadId }) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerThreadId,
              providerSessionId: ProviderSessionId.make("missing"),
            }),
        ),
        Story.turnStarts(
          thread,
          /Keep the first decision[\s\S]*Keep the second decision[\s\S]*Continue here/,
        ),
        Story.projection(thread, ({ contextHandoffs }) => {
          assert.equal(contextHandoffs.at(-1)?.strategy, "full_thread_summary");
          assert.deepEqual(contextHandoffs.at(-1)?.coveredRunOrdinals, { from: 1, to: 2 });
        }),
      );
    },
  );

  it.effect(
    "[#16367] fails immediately without retrying when opening a session requires sign-in",
    () => {
      const thread = Thread.ref("session-open-sign-in");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        openError(true),
        Story.advance("2 seconds"),
        assertStartupFailure(thread, "Provider session failed to open"),
      );
    },
  );

  it.effect("[PR #21045] does not replace a native conversation held by another client", () => {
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
      Story.emit(Provider.streamEnded(thread)),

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

  it.effect("[PR #15784] drops stale startup work after stop", () => {
    const thread = Thread.ref("stale-start-stop");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Original")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.projection(thread, ({ runs, providerThreads, providerTurns }) => {
        assert.equal(runs[0]?.status, "interrupted");
        assert.isNull(providerThreads[0]?.nativeThreadRef);
        assert.isEmpty(providerTurns);
      }),
    );
  });

  it.effect("[#63941] two Stops during the start keep the native session", () => {
    const thread = Thread.ref("stopped-twice-during-start");
    const stoppedStart = (text: string) => [
      Story.when(Thread.send(thread, text)),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.when(Thread.stop(thread)),
    ];
    return Story.make({ name: "stopped-twice-during-start" })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      ...stoppedStart("First stopped"),
      ...stoppedStart("Second stopped"),
      Story.when(Thread.send(thread, "Continue here")),
      Story.turnStarts(thread, /Continue here$/),
      Story.projection(thread, ({ providerThreads, turnItems }) => {
        assert.equal(providerThreads[0]?.nativeThreadRef?.nativeId, `native:codex:${thread}`);
        assert.isFalse(turnItems.some((item) => item.type === "handoff"));
      }),
    );
  });

  it.effect.each([
    { answered: false, name: "hides the recovery row when no prompt reached the lost session" },
    { answered: true, name: "shows the recovery row when the lost session held a conversation" },
  ])("$name", ({ answered }) => {
    const thread = Thread.ref(`stopped-start-lost-session-${answered}`);
    return Story.make({
      name: `stopped-start-lost-session-${answered}`,
      providers: { codex: { driver: "claudeAgent", scriptResumeThread: true } },
    })(
      ...(answered
        ? [
            Story.runningTurn(thread, "Baseline"),
            Story.emit(Provider.turnCompleted(thread)),
            Story.emit(Provider.streamEnded(thread)),
          ]
        : [Story.when(Thread.create(thread))]),
      Story.when(Thread.send(thread, "First stopped")),
      ...(answered
        ? [
            Story.call(Provider.resumeThread, { threadId: thread }),
            Story.succeed(Provider.resumeThread),
          ]
        : []),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.when(Thread.send(thread, "Second message")),
      Story.call(Provider.resumeThread, { threadId: thread }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerSessionId: ProviderSessionId.make("story-session"),
            providerThreadId,
          }),
      ),
      Story.turnStarts(thread, /First stopped[\s\S]*Second message$/),
      Story.projection(thread, ({ turnItems }) => {
        assert.equal(
          turnItems.some((item) => item.type === "handoff"),
          answered,
        );
      }),
    );
  });

  // Codex keeps a rejected input in its native thread, so every later turn on it fails too.
  it.effect.each([
    {
      name: "encrypted history",
      code: "invalid_encrypted_content",
      message: "Encrypted content could not be verified",
    },
    {
      name: "[#56619] audio input too long",
      code: "badRequest",
      message:
        "The audio input is too long. Please remove or replace the affected audio attachment and try again.",
    },
    {
      name: "[#61812] audio data URL too long",
      code: "other",
      message:
        '{"type":"error","status":400,"error":{"message":"Invalid \'input[6].content[2].audio_url\': string too long. Expected a string with maximum length 52428800, but got a string with length 52437814 instead.","type":"invalid_request_error","param":"input[6].content[2].audio_url","code":"string_above_max_length"}}',
    },
    {
      name: "audio input not supported by the model",
      code: "other",
      message:
        '{"error":{"code":"invalid_value","message":"Audio input is not supported by this model.","param":"input","type":"invalid_request_error"}}',
    },
  ])("leaves the native thread after Codex rejects its stored input ($name)", (row) => {
    const thread = Thread.ref("rejected-native-input");
    return Story.make({ name: "rejected-native-input" })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "Summarize the attached recordings")),
      Story.turnStarts(thread, "Summarize the attached recordings"),
      Story.emit(Provider.turnFailed(thread, { code: row.code, message: row.message })),
      Story.runs(thread, ["completed", "failed"]),

      Story.when(Thread.send(thread, "Text only follow-up")),
      Story.turnStarts(thread, /Text only follow-up$/),
      Story.projection(thread, ({ providerThreads }) => {
        assert.match(
          providerThreads[0]?.nativeThreadRef?.nativeId ?? "",
          new RegExp(`^native:codex:${thread}:fresh-\\d+$`),
          "the follow-up must leave the native thread that holds the rejected input",
        );
      }),
    );
  });

  it.effect("[#59206] Codex does not get another thread's full message as user input", () => {
    const thread = Thread.ref("inter-thread-receiver");
    const body = `MARKER_UPDATE_BODY ${"recognizable update text ".repeat(80)}`;
    return Story.make({
      name: "inter-thread-receiver",
      providers: { codex: { prefersMessageReferences: true } },
    })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(
        Thread.send(thread, body, {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("inter-thread-sender"),
        }),
      ),
      // Codex keeps every user message verbatim across compactions, so the body must not be one.
      Story.turnStarts(
        thread,
        /^(?![\s\S]*MARKER_UPDATE_BODY)[\s\S]*t3_thread_read .*"itemId":"turn-item:message:/,
      ),
    );
  });

  it.effect(
    "delivers a deferred retry handoff after a bare /compact on a nearly full thread",
    () => {
      const thread = Thread.ref("compact-handoff-budget");
      return Story.make({ name: "compact-handoff-budget" })(
        Story.runningTurn(thread, "Fill the context window"),
        Story.emit(Provider.turnRunning(thread, 195_000)),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Interrupted work before compact")),
        Story.turnStarts(thread, "Interrupted work before compact"),
        Story.emit(Provider.turnInterrupted(thread, { promptDropped: true })),
        Story.advance("1 second"),
        Story.when(Thread.send(thread, "/compact")),
        Story.call(Provider.compactThread, { threadId: thread, text: "/compact" }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Continue after compact")),
        Story.turnStarts(thread, /Interrupted work before compact[\s\S]*Continue after compact/),
        Story.projection(thread, ({ providerThreads, contextHandoffs }) => {
          assert.notMatch(
            providerThreads[0]?.nativeThreadRef?.nativeId ?? "",
            /:fresh-\d+$/,
            "a freshly compacted session must not be discarded as full",
          );
          assert.equal(contextHandoffs.at(-1)?.strategy, "delta_since_target_last_seen");
        }),
      );
    },
  );

  const recording = {
    type: "file" as const,
    id: "recording",
    name: "recording.wav",
    mimeType: "audio/wav",
    sizeBytes: 1,
  };
  const wakeUp = { createdBy: "agent", creationSource: "provider" } as const;

  it.effect.each([false, true])(
    "[PR #69905] a provider wake-up leaves switched history and files to the prompt (injected = %s)",
    (injectsHistory) => {
      const thread = Thread.ref("wake-up-after-switch");
      const model = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };
      const story = Story.make({
        name: "wake-up-after-switch",
        providers: {
          codex: { driver: "codex" },
          claude: { driver: "claudeAgent", injectsHistory },
        },
      });
      const { codex, claude } = story.providers;
      return story(
        Story.runningTurn(thread, "Remember SECRET-WAKE-42"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Transcribe this", { attachments: [recording] })),
        Story.call(codex.startTurn, { threadId: thread, attachments: ["recording.wav"] }),
        Story.succeed(codex.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnFailed(thread, { message: "429 Too Many Requests" })),
        Story.when(Thread.send(thread, "", wakeUp)),
        Story.turnStarts(thread, "", { provider: codex }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.switchProvider(thread, model)),
        Story.when(Thread.send(thread, "", wakeUp)),
        Story.call(codex.unloadThread, { threadId: thread }),
        Story.succeed(codex.unloadThread),
        Story.call(claude.startTurn, { threadId: thread, text: "", attachments: [] }),
        Story.succeed(claude.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "What was the secret?")),
        Story.call(claude.startTurn, {
          threadId: thread,
          text: injectsHistory
            ? "What was the secret?"
            : /SECRET-WAKE-42[\s\S]*What was the secret\?$/,
          attachments: ["recording.wav"],
        }),
        Story.succeed(claude.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnCompleted(thread)),
        Story.projection(thread, ({ contextHandoffs }) => {
          assert.equal(
            contextHandoffs.at(-1)?.delivery?.status,
            injectsHistory ? "injected" : "inline",
          );
        }),
        Story.when(Thread.send(thread, "Thanks")),
        Story.call(claude.startTurn, { threadId: thread, text: "Thanks", attachments: [] }),
        Story.succeed(claude.startTurn),
      );
    },
  );

  it.effect("[PR #69905] a wake-up leaves an unsent file to the next prompt, sent once", () => {
    const thread = Thread.ref("wake-up-unsent-file");
    const turn = (text: string | RegExp, attachments: ReadonlyArray<string>) => [
      Story.call(Provider.startTurn, { threadId: thread, text, attachments }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(thread)),
    ];
    const wake = [
      Story.when(Thread.send(thread, "", wakeUp)),
      ...turn("", []),
      Story.emit(Provider.turnCompleted(thread)),
    ];
    return Story.make({ name: "wake-up-unsent-file" })(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Transcribe this", { attachments: [recording] })),
      turn("Transcribe this", ["recording.wav"]),
      Story.emit(Provider.turnInterrupted(thread, { promptDropped: true })),
      wake,
      Story.when(Thread.send(thread, "Try again")),
      turn(/Transcribe this[\s\S]*Try again$/, ["recording.wav"]),
      Story.emit(Provider.turnCompleted(thread)),
      wake,
      Story.when(Thread.send(thread, "Thanks")),
      turn(/Thanks$/, []),
    );
  });

  it.effect(
    "[PR #69905] a wake-up cut off in a replacement session leaves history to the prompt",
    () => {
      const thread = Thread.ref("wake-up-lost-session");
      return Story.make({ name: "wake-up-lost-session", continueThreadsAfterServerUpdate: false })(
        Story.runningTurn(thread, "Remember SECRET-WAKE-42"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "", wakeUp)),
        Story.call(Provider.startTurn, { threadId: thread, text: "" }),
        Story.advance("1 second"),
        Story.fail(
          Provider.startTurn,
          Provider.startError(new EffectAcpErrors.AcpInputStreamEndedError()),
        ),
        Story.turnStarts(thread, /^$/),
        Story.reconcile("startup"),
        Story.when(Thread.send(thread, "What was the secret?")),
        Story.turnStarts(thread, /SECRET-WAKE-42[\s\S]*What was the secret\?$/),
      );
    },
  );
});
