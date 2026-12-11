import { describe, it } from "@effect/vitest";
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

  it.effect(
    "falls back to a fresh session with source history when native forkThread fails",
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
          Story.call(Provider.forkThread, { targetThreadId: child }),
          Story.fail(Provider.forkThread, Provider.forkError("native session expired")),
          Story.advance("1 second"),
        ]).flat(),
        Story.call(Provider.forkThread, { targetThreadId: child }),
        Story.fail(Provider.forkThread, Provider.forkError("native session expired")),
        Story.call(Provider.startTurn, {
          threadId: child,
          text: /REQUIREMENT_ALPHA[\s\S]*implement alpha/,
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(child)),
        Story.emit(Provider.turnCompleted(child)),
        Story.runs(child, ["completed"]),
      );
    },
  );

  it.effect("preserves handoff context on the next turn when the first switched turn fails", () => {
    const t1 = Thread.ref("failed-first-handoff");
    return story(
      Story.runningTurn(t1, "analyze bug"),
      Story.emit(Provider.assistantMessage(t1, "ROOT_CAUSE_XYZ")),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "fix xyz")),
      Story.call(Provider.for("codex").unloadThread),
      Story.succeed(Provider.for("codex").unloadThread),

      // First Claude turn fails before the provider accepts the prompt.
      Story.call(Provider.for("claude").startTurn, {
        threadId: t1,
        text: /ROOT_CAUSE_XYZ[\s\S]*fix xyz/,
      }),
      Story.fail(
        Provider.for("claude").startTurn,
        Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
      ),
      Story.runs(t1, ["completed", "failed"]),

      // Retry on Claude still receives the Codex handoff context.
      Story.when(Thread.send(t1, "retry fix xyz")),
      Story.call(Provider.for("claude").startTurn, {
        threadId: t1,
        text: /ROOT_CAUSE_XYZ[\s\S]*retry fix xyz/,
      }),
      Story.succeed(Provider.for("claude").startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "failed", "completed"]),
    );
  });

  it.effect(
    "does not corrupt an active run when provider.switch is sent while a turn is running",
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
});
