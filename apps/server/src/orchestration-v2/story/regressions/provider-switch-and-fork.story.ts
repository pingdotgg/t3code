import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";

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

  it.effect(
    "preserves inherited parent history and side-chat context across provider switches, parent rewinds, dropped prompts, forks, and /clear",
    () => {
      const parent = Thread.ref("side-chat-switch-parent");
      const side = Thread.ref("side-chat-switch-child");
      const promoted = Thread.ref("side-chat-switch-promoted");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(parent, "second parent step")),
        Story.turnStarts(parent, "second parent step"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_TURN_TWO")),
        Story.emit(Provider.turnCompleted(parent)),

        // Side chat forks natively on Codex and keeps parent rows out of its own timeline.
        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "check side detail")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*check side detail/,
        ),
        Story.emit(Provider.assistantMessage(side, "SIDE_ANSWER_BETA")),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          assert.isFalse(p.visibleTurnItems.some((row) => row.visibility === "inherited"));
        }),

        // Rewinding the parent after the side chat forked must not drop the inherited parent run.
        Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: parent }),
        Story.succeed(codex.rollbackThread),

        // Switching the side chat to Claude defers side-chat framing across a leading slash command
        // and hands over parent history, side chat turns, and framing on the first real prompt.
        Story.when(Thread.switchProvider(side, claudeModel)),
        Story.when(Thread.send(side, "/status")),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(side, "/status", { provider: claude }),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.isDefined(manual);
          assert.isUndefined(manual!.delivery);
        }),

        Story.when(Thread.send(side, "follow up on claude")),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*follow up on claude/,
          { provider: claude },
        ),
        // Dropping the switched prompt restores the side-chat context as pending for the next turn.
        Story.emit(Provider.turnInterrupted(side, { promptDropped: true })),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.isDefined(manual);
          assert.isUndefined(manual!.delivery);
        }),

        Story.when(Thread.send(side, "retry on claude")),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*retry on claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),

        // Forking the side chat into a regular thread on another provider also keeps parent history.
        Story.when(Thread.fork(side, promoted, { title: "Promoted side chat" })),
        Story.when(Thread.switchProvider(promoted, codexModel)),
        Story.when(Thread.send(promoted, "continue as main thread")),
        Story.turnStarts(
          promoted,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*continue as main thread/,
          { provider: codex },
        ),
        Story.emit(Provider.turnCompleted(promoted)),

        // /clear retires the active side-chat handoff so fresh context starts cleanly.
        Story.when(Thread.send(side, "fresh start", { freshContext: true })),
        Story.turnStarts(side, "fresh start", { provider: claude }),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.equal(manual?.status, "superseded");
        }),
      );
    },
  );

  it.effect(
    "preserves inherited parent history when a natively forked side chat rewinds all local turns before switching providers",
    () => {
      const parent = Thread.ref("side-chat-rewind-switch-parent");
      const side = Thread.ref("side-chat-rewind-switch-child");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "first side question")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*first side question/,
        ),
        Story.emit(Provider.assistantMessage(side, "SIDE_ANSWER_ROLLED_BACK")),
        Story.emit(Provider.turnCompleted(side)),

        // Rewinding the first side-chat message leaves zero non-rolled-back local runs.
        Story.when(Thread.rollback(side, 0, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: side }),
        Story.succeed(codex.rollbackThread),

        // Switching providers before re-sending must still hand over parent history and side-chat
        // framing without replaying the rolled-back local turn.
        Story.when(Thread.switchProvider(side, claudeModel)),
        Story.when(Thread.send(side, "edited first question on claude")),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          side,
          /^(?![\s\S]*SIDE_ANSWER_ROLLED_BACK)[\s\S]*PARENT_DECISION_ALPHA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*edited first question on claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),
      );
    },
  );

  it.effect(
    "preserves inherited parent history when a queued explicit-model provider switch starts after rewinding all local side-chat turns",
    () => {
      const parent = Thread.ref("side-chat-queued-rewind-parent");
      const side = Thread.ref("side-chat-queued-rewind-child");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "first side question")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*first side question/,
        ),

        // Queue a follow-up with an explicit Claude model selection while Codex is still running.
        Story.when(
          Thread.queue(side, "queued explicit claude question", { modelSelection: claudeModel }),
        ),

        // Stop Codex (holding the queue) and rewind all local turns, leaving the explicit-model
        // queued run intact.
        Story.when(Thread.stop(side)),
        Story.call(codex.interruptTurn, { threadId: side }),
        Story.succeed(codex.interruptTurn),
        Story.emit(Provider.turnInterrupted(side)),
        Story.when(Thread.rollback(side, 0, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: side }),
        Story.succeed(codex.rollbackThread),

        // Starting the held explicit-model queued run must still hand over inherited parent history
        // and side-chat framing.
        Story.when(Thread.startQueued(side)),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*queued explicit claude question/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),
      );
    },
  );
});
