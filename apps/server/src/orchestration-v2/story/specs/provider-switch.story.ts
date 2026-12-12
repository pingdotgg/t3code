import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ScheduledTaskId } from "@t3tools/contracts";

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
  const { codex, claude } = story.providers;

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
    "[#54104] hands interactive turns back after a fresh scheduled session on the other provider",
    () => {
      const t1 = Thread.ref("scheduled-session-reused");
      return story(
        Story.runningTurn(t1, "codex conversation"),
        Story.emit(Provider.assistantMessage(t1, "codex answer")),
        Story.emit(Provider.turnCompleted(t1)),

        // A fresh-session schedule fires on Claude and starts its own Claude provider thread.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(
          Thread.send(t1, "PRIVATE_SCHEDULED_PROMPT", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("schedule-54104"),
          }),
        ),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /PRIVATE_SCHEDULED_PROMPT/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),

        // The user keeps chatting on Claude in a session of its own, not the scheduled one.
        Story.when(Thread.send(t1, "agree on a test")),
        Story.turnStarts(t1, /^(?![\s\S]*PRIVATE_SCHEDULED_PROMPT)[\s\S]*agree on a test/, {
          provider: claude,
        }),
        Story.emit(Provider.assistantMessage(t1, "TEST_PLAN_ALPHA")),
        Story.emit(Provider.turnCompleted(t1)),

        // Switching back to Codex must hand over the Claude turns.
        Story.when(Thread.switchProvider(t1, codexModel)),
        Story.when(Thread.send(t1, "run the test we discussed")),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(
          t1,
          /^(?![\s\S]*PRIVATE_SCHEDULED_PROMPT)[\s\S]*TEST_PLAN_ALPHA[\s\S]*run the test we discussed/,
          {
            provider: codex,
          },
        ),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("keeps a fresh scheduled session out of the conversation after a wake on it", () => {
    const t1 = Thread.ref("scheduled-session-woken");
    return story(
      Story.runningTurn(t1, "user-first"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(
        Thread.send(t1, "PRIVATE_SCHEDULED_PROMPT", {
          freshContext: true,
          scheduledTaskId: ScheduledTaskId.make("schedule-woken"),
        }),
      ),
      Story.turnStarts(t1, /PRIVATE_SCHEDULED_PROMPT/, { provider: codex }),
      Story.emit(Provider.turnCompleted(t1)),

      // A background-task wake continues the scheduled session it belongs to.
      Story.when(
        Thread.queue(t1, "bg-wake", {
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
        }),
      ),
      Story.turnStarts(t1, /bg-wake|Background activity updated/, { provider: codex }),
      Story.emit(Provider.assistantMessage(t1, "PRIVATE_WAKE_OUTPUT")),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.send(t1, "user-second")),
      Story.turnStarts(t1, /user-second/, { provider: codex }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, (p) => {
        const [first, scheduled, wake, second] = p.runs;
        assert.strictEqual(wake?.providerThreadId, scheduled?.providerThreadId);
        assert.strictEqual(second?.providerThreadId, first?.providerThreadId);
      }),

      // The scheduled session's own work stays out of the handoff to another provider.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "user-third")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(
        t1,
        /^(?![\s\S]*(PRIVATE_SCHEDULED_PROMPT|PRIVATE_WAKE_OUTPUT))[\s\S]*user-second[\s\S]*user-third/,
        { provider: claude },
      ),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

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
