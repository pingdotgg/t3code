import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Duration from "effect/Duration";

import { Provider, Story, Thread } from "../Story.ts";

/**
 * High-consequence regression guards migrated from legacy ProviderSwitch & ThreadFork suites.
 */
describe("Regressions: Provider Switch & Fork Recovery", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch-fork-regressions",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect(
    "[#27709] falls back to a fresh session with source history when native forkThread fails",
    () => {
      const parent = Thread.ref("fork-fallback-parent");
      const child = Thread.ref("fork-fallback-child");
      return story(
        Story.runningTurn(parent, "gather requirements"),
        Story.emit(Provider.assistantMessage(parent, "REQUIREMENT_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, child, { title: "Resilient fork" })),
        Story.when(Thread.send(child, "implement alpha")),

        // Native fork fails across all retries because the source session is gone; server falls back with inline history.
        ...Array.from({ length: 4 }, () => [
          Story.call(Provider.forkThread, { threadId: child }),
          Story.fail(Provider.forkThread, Provider.forkError("native session expired")),
          Story.advance("1 second"),
        ]).flat(),
        Story.call(Provider.forkThread, { threadId: child }),
        Story.fail(Provider.forkThread, Provider.forkError("native session expired")),
        Story.turnStarts(child, /REQUIREMENT_ALPHA[\s\S]*implement alpha/),
        Story.emit(Provider.turnCompleted(child)),
        Story.runs(child, ["completed"]),
      );
    },
  );

  it.effect(
    "[PR #40670] preserves handoff context on the next turn when the first switched turn fails",
    () => {
      const t1 = Thread.ref("failed-first-handoff");
      return story(
        Story.runningTurn(t1, "analyze bug"),
        Story.emit(Provider.assistantMessage(t1, "ROOT_CAUSE_XYZ")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "fix xyz")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),

        // First Claude turn fails before the provider accepts the prompt.
        Story.call(claude.startTurn, { threadId: t1, text: /ROOT_CAUSE_XYZ[\s\S]*fix xyz/ }),
        Story.fail(
          claude.startTurn,
          Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
        ),
        Story.runs(t1, ["completed", "failed"]),

        // Retry on Claude still receives the Codex handoff context.
        Story.when(Thread.send(t1, "retry fix xyz")),
        Story.turnStarts(t1, /ROOT_CAUSE_XYZ[\s\S]*retry fix xyz/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "failed", "completed"]),
      );
    },
  );

  it.effect(
    "[#22748] does not corrupt an active run when provider.switch is sent while a turn is running",
    () => {
      const t1 = Thread.ref("switch-while-running");
      return story(
        Story.runningTurn(t1, "still working on codex"),

        // Switching while a run is active is rejected rather than corrupting the live session.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.rejected("OrchestratorProviderSelectionBusyError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect.each(["idle", "busy"] as const)(
    "does not hand off a %s native fork across connections",
    (nativeForkFrom) => {
      const forkStory = Story.make({
        name: `native-fork-connection-mismatch-${nativeForkFrom}`,
        defaultModel: codexModel,
        providers: {
          codex: {
            driver: "codex",
            capabilities: { threads: { canForkWhileSourceRunning: true } },
          },
        },
      });
      const parent = Thread.ref(`fork-conn-parent-${nativeForkFrom}`);
      const child = Thread.ref(`fork-conn-child-${nativeForkFrom}`);
      const detail = "Source conversation belongs to another Codex connection.";
      const mismatch = [
        Story.call(Provider.forkThread, { threadId: child }),
        Story.fail(
          Provider.forkThread,
          ({ driver, sourceProviderThreadId }) =>
            new ProviderAdapter.ProviderAdapterConnectionMismatchError({
              driver,
              providerThreadId: sourceProviderThreadId,
              detail,
            }),
        ),
      ];
      return forkStory(
        Story.runningTurn(parent, "gather context"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_CONTEXT")),
        Story.emit(Provider.turnCompleted(parent)),
        ...(nativeForkFrom === "busy"
          ? [
              Story.when(Thread.send(parent, "keep working")),
              Story.turnStarts(parent, "keep working"),
            ]
          : []),

        Story.when(Thread.fork(parent, child, { sideChat: true })),
        Story.when(Thread.send(child, "Continue")),
        mismatch,
        ...[100, 200, 400, 800].map((ms) => [Story.advance(Duration.millis(ms)), ...mismatch]),

        Story.runs(child, ["failed"]),
        Story.projection(child, ({ contextHandoffs, runs, turnItems }) => {
          assert.equal(runs.at(-1)?.status, "failed");
          assert.isNull(runs.at(-1)?.startedAt);
          assert.isUndefined(contextHandoffs[0]?.delivery);
          assert.equal(
            turnItems.findLast((item) => item.type === "error")?.failure?.message,
            detail,
          );
        }),
      );
    },
  );

  it.effect.each(["active-writer", "connection-changed"] as const)(
    "does not recover history after %s",
    (reason) => {
      const scripted = Story.make({
        name: `no-recovery-${reason}`,
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex", scriptOpenSession: true, scriptResumeThread: true },
        },
      });
      const thread = Thread.ref(`no-recovery-${reason}`);
      const detail = "This conversation is open in another Codex client.";
      const resumeFailure = [
        Story.call(Provider.resumeThread, {
          threadId: thread,
          nativeThreadId: `native:codex:${thread}`,
        }),
        Story.fail(Provider.resumeThread, ({ driver, providerThreadId }) =>
          reason === "connection-changed"
            ? new ProviderAdapter.ProviderAdapterConnectionMismatchError({
                driver,
                providerThreadId,
                detail,
              })
            : new ProviderAdapter.ProviderAdapterThreadInUseError({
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

        Story.when(Thread.send(thread, "Continue")),
        Story.call(Provider.openSession, { threadId: thread }),
        Story.succeed(Provider.openSession),
        resumeFailure,
        ...[100, 200, 400, 800].map((ms) => [Story.advance(Duration.millis(ms)), ...resumeFailure]),

        Story.runs(thread, ["completed", "failed"]),
        Story.projection(thread, ({ contextHandoffs, providerThreads, runs, turnItems }) => {
          assert.deepEqual(
            providerThreads.map((item) => item.nativeThreadRef?.nativeId),
            [`native:codex:${thread}`],
          );
          assert.isEmpty(contextHandoffs);
          assert.isNull(runs.at(-1)?.startedAt);
          const error = turnItems.findLast((item) => item.type === "error");
          assert.equal(error?.title, "Provider turn failed to start");
          assert.equal(error?.failure?.message, detail);
        }),
      );
    },
  );
});
