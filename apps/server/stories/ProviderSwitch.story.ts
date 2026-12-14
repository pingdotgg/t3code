import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, RuntimeRequestId } from "@t3tools/contracts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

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
      claude: {
        driver: "claudeAgent",
        capabilities: { turns: { supportsSteeringByInterruptRestart: false } },
      },
    },
  });
  const { codex, claude } = story.providers;

  const themeQuestion = {
    type: "user_input_request",
    requestId: RuntimeRequestId.make("theme"),
    status: "waiting",
    questions: [{ id: "color", header: "Theme", question: "Which color?", options: [] }],
  } as const;

  it.effect("hands a live Claude question and its answer to the selected Codex model", () => {
    const t1 = Thread.ref("switch-on-answer");
    return story(
      Story.when(Thread.create(t1, { modelSelection: claudeModel })),
      Story.when(Thread.send(t1, "Update the theme")),
      Story.turnStarts(t1, "Update the theme", { provider: claude }),
      Story.emit(Provider.userInputRequest(t1, { id: "theme" })),
      Story.emit(Provider.turnItem(t1, { ...themeQuestion, id: "theme-question" })),
      Story.when(
        Thread.respond(t1, "theme", { answers: { color: "Blue" }, modelSelection: codexModel }),
      ),
      Story.call(claude.interruptTurn, { threadId: t1 }),
      Story.emit(
        Provider.noWait(
          Provider.turnItem(t1, {
            ...themeQuestion,
            id: "theme-question",
            status: "cancelled",
          }),
        ),
      ),
      Story.succeed(claude.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.call(claude.unloadThread, { threadId: t1 }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(t1, /Update the theme[\s\S]*Which color\?\nBlue/, {
        provider: codex,
        model: codexModel.model,
      }),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "resolved");
        assert.equal(
          p.turnItems.find((item) => item.type === "user_input_request")?.status,
          "completed",
        );
        assert.equal(p.messages.filter((message) => message.text.includes("Blue")).length, 1);
      }),
    );
  });

  it.effect("answers on the same provider without restarting the turn", () => {
    const t1 = Thread.ref("stay-on-provider");
    return story(
      Story.runningTurn(t1, "Update the theme"),
      Story.emit(Provider.userInputRequest(t1, { id: "theme" })),
      Story.emit(Provider.turnItem(t1, { ...themeQuestion, id: "theme-question" })),
      Story.when(Thread.respond(t1, "theme", { answers: { color: "Blue" } })),
      Story.call(codex.respondToRuntimeRequest, { threadId: t1, answers: { color: "Blue" } }),
      Story.succeed(codex.respondToRuntimeRequest),
      Story.runs(t1, ["running"]),
    );
  });

  it.effect("keeps the answer when the asking provider has disconnected", () => {
    const t1 = Thread.ref("switch-on-answer");
    return story(
      Story.when(Thread.create(t1, { modelSelection: claudeModel })),
      Story.when(Thread.send(t1, "Update the theme")),
      Story.turnStarts(t1, "Update the theme", { provider: claude }),
      Story.when(Thread.steer(t1, "Use the dark theme")),
      Story.call(claude.steerTurn, { threadId: t1 }),
      Story.emit(Provider.userInputRequest(t1, { id: "theme" })),
      Story.emit(Provider.turnItem(t1, { ...themeQuestion, id: "theme-question" })),
      Story.emit(Provider.userInputRequest(t1, { id: "other" })),
      Story.emit(Provider.sessionUnavailable(t1)),
      Story.when(
        Thread.respond(t1, "theme", { answers: { color: "Blue" }, modelSelection: codexModel }),
      ),
      Story.call(claude.unloadThread, { threadId: t1 }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(t1, /Which color\?\nBlue/, { provider: codex }),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests.find((r) => r.id === "theme")?.status, "resolved");
        assert.equal(
          p.nodes.find((node) => node.runtimeRequestId === "theme")?.status,
          "completed",
        );
        assert.equal(p.runtimeRequests.find((r) => r.id === "other")?.status, "cancelled");
        assert.equal(p.turnItems.find((i) => i.type === "user_input_request")?.status, "completed");
        assert.equal(p.messages.filter((message) => message.text.includes("Blue")).length, 1);
      }),
    );
  });

  it.effect("hands off a live form whose optional questions were all skipped", () => {
    const t1 = Thread.ref("switch-on-skip");
    return story(
      Story.when(Thread.create(t1, { modelSelection: codexModel })),
      Story.when(Thread.send(t1, "Update the theme")),
      Story.turnStarts(t1, "Update the theme", { provider: codex }),
      Story.emit(Provider.userInputRequest(t1, { id: "theme" })),
      Story.emit(
        Provider.turnItem(t1, {
          ...themeQuestion,
          id: "theme-question",
          questions: [
            {
              id: "notify",
              header: "Notify",
              question: "Notify me?",
              options: [],
              required: false,
            },
          ],
        }),
      ),
      Story.when(Thread.respond(t1, "theme", { answers: {}, modelSelection: claudeModel })),
      Story.turnInterrupts(t1, { provider: codex }),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /Notify me\?\nSkipped/, { provider: claude }),
      Story.runs(t1, ["interrupted", "running"]),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "resolved");
      }),
    );
  });

  it.effect("queues an older question's handoff behind unrelated work", () => {
    const t1 = Thread.ref("older-question");
    return story(
      Story.runningTurn(t1, "Update the theme"),
      Story.emit(Provider.userInputRequest(t1, { id: "theme", responseMode: "message" })),
      Story.emit(
        Provider.turnItem(t1, { ...themeQuestion, id: "item:theme", responseMode: "message" }),
      ),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "Fix navigation")),
      Story.turnStarts(t1, "Fix navigation"),
      Story.when(
        Thread.respond(t1, "theme", { answers: { color: "Blue" }, modelSelection: claudeModel }),
      ),
      Story.runs(t1, ["completed", "running", "queued"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /Which color\?\nBlue/, { provider: claude }),
    );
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
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /Found leak in cache\.ts[\s\S]*patch cache\.ts/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.emit(Provider.assistantMessage(t1, "Patched cache.ts cleanly")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Claude -> Codex: Claude unloads, Codex receives Claude's summary.
      Story.when(Thread.switchProvider(t1, codexModel)),
      Story.when(Thread.send(t1, "verify patch")),
      Story.call(claude.unloadThread, { threadId: t1 }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(t1, /Patched cache\.ts cleanly[\s\S]*verify patch/, {
        provider: codex,
        model: "gpt-5.4",
      }),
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
        Story.turnStarts(t1, "codex turn 2", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "codex answer 2")),
        Story.emit(Provider.turnCompleted(t1)),

        // Only after Codex finishes both turns does Codex unload and hand full context to Claude.
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /codex answer 2[\s\S]*claude turn 3/, {
          provider: claude,
          model: "claude-sonnet-4-6",
        }),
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
        Story.turnStarts(t1, "clean slate task", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "Fresh answer only")),
        Story.emit(Provider.turnCompleted(t1)),

        // Switching to Claude after freshContext unloads both Codex threads and hands only post-boundary context.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue after fresh")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /Fresh answer only[\s\S]*continue after fresh/, { provider: claude }),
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
        Story.turnStarts(t1, "second on mini", { provider: codex, model: "gpt-5.4-mini" }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );
});

describe("Spec: Turn Lifecycle, Runtime Requests & Provider Switch", () => {
  const story = Story.make({
    name: "turn-lifecycle",
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect("routes the next turn to the new provider after provider.switch", () => {
    const t1 = Thread.ref("provider-switch");
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    return story(
      Story.runningTurn(t1, "start on codex"),
      Story.emit(Provider.assistantMessage(t1, "Codex reply")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),

      // Switch thread to Claude: old Codex thread unloads, then the next turn routes to Claude.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "continue on claude")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),

      // Specifically assert Claude (and NOT Codex) receives the new turn with handoff context.
      Story.turnStarts(t1, /continue on claude/, { provider: claude, model: "claude-sonnet-4-6" }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });
});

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
});
