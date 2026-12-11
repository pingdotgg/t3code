import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Provider Switch & Context Handoff", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });

  it.effect("hands conversation context to the new provider and back again across switches", () => {
    const t1 = Thread.ref("round-trip-switch");
    return story(
      Story.runningTurn(t1, "investigate memory leak"),
      Story.emit(Provider.assistantMessage(t1, "Found leak in cache.ts")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Codex -> Claude: old Codex thread unloads, Claude receives the Codex handoff context.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "patch cache.ts")),
      Story.call(Provider.for("codex").unloadThread),
      Story.succeed(Provider.for("codex").unloadThread),
      Story.call(Provider.for("claude").startTurn, {
        threadId: t1,
        text: /Found leak in cache\.ts[\s\S]*patch cache\.ts/,
        model: "claude-sonnet-4-6",
      }),
      Story.succeed(Provider.for("claude").startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.assistantMessage(t1, "Patched cache.ts cleanly")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Claude -> Codex: Claude unloads, Codex receives Claude's summary.
      Story.when(Thread.switchProvider(t1, codexModel)),
      Story.when(Thread.send(t1, "verify patch")),
      Story.call(Provider.for("claude").unloadThread),
      Story.succeed(Provider.for("claude").unloadThread),
      Story.call(Provider.for("codex").startTurn, {
        threadId: t1,
        text: /Patched cache\.ts cleanly[\s\S]*verify patch/,
        model: "gpt-5.4",
      }),
      Story.succeed(Provider.for("codex").startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
    );
  });

  it.effect(
    "finishes earlier queued turns on the current provider before handing context to a switched queued turn",
    () => {
      const t1 = Thread.ref("queued-before-switch");
      return story(
        Story.runningTurn(t1, "codex turn 1"),
        Story.when(Thread.queue(t1, "codex turn 2")),
        Story.when(Thread.queue(t1, "claude turn 3", { modelSelection: claudeModel })),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Turn 1 completes -> turn 2 still runs on Codex first.
        Story.emit(Provider.assistantMessage(t1, "codex answer 1")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.call(Provider.for("codex").startTurn, { threadId: t1, text: "codex turn 2" }),
        Story.succeed(Provider.for("codex").startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.assistantMessage(t1, "codex answer 2")),
        Story.emit(Provider.turnCompleted(t1)),

        // Only after Codex finishes both turns does Codex unload and hand full context to Claude.
        Story.call(Provider.for("codex").unloadThread),
        Story.succeed(Provider.for("codex").unloadThread),
        Story.call(Provider.for("claude").startTurn, {
          threadId: t1,
          text: /codex answer 2[\s\S]*claude turn 3/,
          model: "claude-sonnet-4-6",
        }),
        Story.succeed(Provider.for("claude").startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts a clean context boundary on freshContext and never leaks earlier runs to a later provider",
    () => {
      const t1 = Thread.ref("fresh-context-boundary");
      return story(
        Story.runningTurn(t1, "secret earlier turn"),
        Story.emit(Provider.assistantMessage(t1, "TOP_SECRET_EARLIER_CONTEXT")),
        Story.emit(Provider.turnCompleted(t1)),

        // Fresh context starts a clean boundary on Codex.
        Story.when(Thread.send(t1, "clean slate task", { freshContext: true })),
        Story.call(Provider.for("codex").startTurn, { threadId: t1, text: "clean slate task" }),
        Story.succeed(Provider.for("codex").startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.assistantMessage(t1, "Fresh answer only")),
        Story.emit(Provider.turnCompleted(t1)),

        // Switching to Claude after freshContext unloads both Codex threads and hands only post-boundary context.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue after fresh")),
        Story.call("unload-before-fresh", Provider.for("codex").unloadThread),
        Story.succeed("unload-before-fresh", Provider.for("codex").unloadThread),
        Story.call("unload-after-fresh", Provider.for("codex").unloadThread),
        Story.succeed("unload-after-fresh", Provider.for("codex").unloadThread),
        Story.call(Provider.for("claude").startTurn, {
          threadId: t1,
          text: /Fresh answer only[\s\S]*continue after fresh/,
        }),
        Story.succeed(Provider.for("claude").startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const handoff = p.contextHandoffs.at(-1);
          assert.isDefined(handoff);
          assert.notInclude(handoff.summaryText, "TOP_SECRET_EARLIER_CONTEXT");
        }),
      );
    },
  );

  it.effect(
    "applies a same-provider model change on the next turn without unloading the thread",
    () => {
      const t1 = Thread.ref("same-provider-model-change");
      const nextCodexModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-mini",
      };
      return story(
        Story.runningTurn(t1, "first"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.setModel(t1, nextCodexModel)),
        Story.when(Thread.send(t1, "second on mini")),
        Story.call(Provider.for("codex").startTurn, {
          threadId: t1,
          text: "second on mini",
          model: "gpt-5.4-mini",
        }),
        Story.succeed(Provider.for("codex").startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );
});
