import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const altModel = { instanceId: ProviderInstanceId.make("codex_alt"), model: "gpt-5.5" };
const claudeModel = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };

describe("Spec: Queue and Holds", () => {
  it.effect.each(["provider_error", "usage_limit"] as const)(
    "holds a queued message after a %s failure until resumed or reset passes",
    (failureClass) => {
      const story = Story.make({ name: `queue-hold-${failureClass}` });
      const t1 = Thread.ref(`queue-hold-${failureClass}`);
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "queued")),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Provider failed",
            class: failureClass,
            code: "provider_failed",
            ...(failureClass === "usage_limit" ? { resetInMs: 60 * 60_000 } : {}),
          }),
        ),
        ...(failureClass === "provider_error"
          ? [
              Story.runs(t1, ["failed", "queued:held"]),
              Story.when(Thread.resumeQueue(t1)),
              Story.turnStarts(t1, "queued"),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["failed", "completed"]),
            ]
          : [
              Story.resumeQueuedRuns(),
              Story.runs(t1, ["failed", "queued"]),
              Story.projection(t1, (p) => {
                assert.isFalse(p.turnItems.some((item) => item.runId === p.runs[1]?.id));
              }),
              Story.when(Thread.resumeQueue(t1)),
              Story.rejected("OrchestratorDispatchError", /Continue the limited thread/),
              Story.runs(t1, ["failed", "queued"]),
            ]),
      );
    },
  );

  it.effect("releases held agent messages once a later run completes, not the user's", () => {
    const story = Story.make({ name: "queue-release-held-agent" });
    const t1 = Thread.ref("held-agent");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(
        Thread.queue(t1, "agent-issue", { createdBy: "agent", creationSource: "server" }),
        Thread.queue(t1, "user-follow-up"),
      ),
      Story.emit(Provider.turnFailed(t1, { message: "transient 502" })),
      Story.runs(t1, ["failed", "queued:held", "queued:held"]),

      // A new turn completing releases the held agent message while leaving the user's held.
      Story.when(Thread.send(t1, "tick", { createdBy: "agent", creationSource: "server" })),
      Story.turnStarts(t1, "tick"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "agent-issue"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
    );
  });

  it.effect.each(["the reset passes", "the user resumes"] as const)(
    "holds a limited provider's queue through another provider's turn until %s",
    (release) => {
      const story = Story.make({
        name: `queue-limit-switch-${release}`,
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex" },
        },
      });
      const t1 = Thread.ref(`limit-switch-${release}`);
      return story(
        Story.when(Thread.create(t1, { modelSelection: codexModel })),
        Story.when(Thread.send(t1, "limited")),
        Story.turnStarts(t1, "limited"),
        Story.when(Thread.queue(t1, "queued-codex", { modelSelection: codexModel })),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Usage limit reached",
            class: "usage_limit",
            code: "usage_limit",
            resetInMs: 60 * 60_000,
          }),
        ),

        // A turn on another provider unloads codex and completes while codex remains limited.
        Story.when(Thread.send(t1, "alt-turn", { modelSelection: altModel })),
        Story.call(story.providers.codex.unloadThread, { threadId: t1 }),
        Story.succeed(story.providers.codex.unloadThread),
        Story.call(story.providers.codex_alt.startTurn, { threadId: t1, text: /alt-turn/ }),
        Story.succeed(story.providers.codex_alt.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.resumeQueuedRuns(),
        Story.runs(t1, ["failed", "queued", "completed"]),

        ...(release === "the reset passes"
          ? [Story.advance("61 minutes"), Story.resumeQueuedRuns()]
          : [
              Story.when(Thread.resumeQueue(t1)),
              Story.call(story.providers.codex_alt.unloadThread, { threadId: t1 }),
              Story.succeed(story.providers.codex_alt.unloadThread),
            ]),
        Story.call(story.providers.codex.startTurn, { threadId: t1, text: /queued-codex/ }),
        Story.succeed(story.providers.codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts queued agent and scheduled deliveries on a model selection set while they waited",
    () => {
      const picked = { ...codexModel, model: "gpt-5.5" };
      const story = Story.make({
        name: "queue-later-model-pick",
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex" },
        },
      });
      const t1 = Thread.ref("later-pick-agent");
      const t2 = Thread.ref("later-pick-scheduled");
      return story(
        // Agent message with no explicit model inherits the selection picked while waiting.
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "agent msg", { createdBy: "agent", creationSource: "mcp" })),
        Story.when(Thread.setModel(t1, picked)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.call(story.providers.codex.applyModelSelection, { threadId: t1 }),
        Story.succeed(story.providers.codex.applyModelSelection),
        Story.call(story.providers.codex.startTurn, { threadId: t1, text: /agent msg/ }),
        Story.succeed(story.providers.codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          assert.deepEqual(p.runs[1]?.modelSelection, picked);
          assert.deepEqual(p.thread.modelSelection, picked);
        }),

        // Scheduled task delivery follows a provider/model change made while the queue was held.
        Story.runningTurn(t2, "busy"),
        Story.when(
          Thread.queue(t2, "scheduled prompt", {
            scheduledTaskId: ScheduledTaskId.make("task:later-pick"),
          }),
        ),
        Story.when(Thread.stop(t2)),
        Story.call(story.providers.codex.interruptTurn, { threadId: t2 }),
        Story.succeed(story.providers.codex.interruptTurn),
        Story.emit(Provider.turnInterrupted(t2)),
        Story.when(Thread.setModel(t2, altModel)),
        Story.when(Thread.resumeQueue(t2)),
        Story.call(story.providers.codex.unloadThread, { threadId: t2 }),
        Story.succeed(story.providers.codex.unloadThread),
        Story.call(story.providers.codex_alt.startTurn, {
          threadId: t2,
          text: /scheduled prompt/,
        }),
        Story.succeed(story.providers.codex_alt.startTurn),
        Story.emit(Provider.turnRunning(t2)),
        Story.emit(Provider.turnCompleted(t2)),
        Story.projection(t2, (p) => {
          assert.deepEqual(p.runs[1]?.modelSelection, altModel);
          assert.equal(p.thread.providerInstanceId, altModel.instanceId);
        }),
      );
    },
  );

  it.effect("places held queued messages after a continuation that started first", () => {
    const story = Story.make({ name: "queue-continuation-order" });
    const t1 = Thread.ref("continuation-order");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "first-queued"), Thread.queue(t1, "second-queued")),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

      Story.when(Thread.send(t1, "continue")),
      Story.turnStarts(t1, "continue"),
      Story.when(Thread.resumeQueue(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "first-queued"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second-queued"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, (p) => {
        const texts = p.runs.map(
          (run) => p.messages.find((msg) => msg.id === run.userMessageId)?.text,
        );
        assert.deepEqual(texts, ["active", "continue", "first-queued", "second-queued"]);
        const ordinals = p.runs.map((run) => run.ordinal);
        assert.deepEqual(
          ordinals,
          ordinals.toSorted((a, b) => a - b),
        );
      }),
    );
  });

  it.effect(
    "rejects moving a queued message ahead of a wake notification and starts wakes behind a failure",
    () => {
      const story = Story.make({ name: "queue-wake-ordering" });
      const t1 = Thread.ref("wake-ordering");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(
          Thread.queue(t1, "provider-wake", {
            createdBy: "agent",
            creationSource: "provider",
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
          }),
          Thread.queue(t1, "queued-user"),
        ),
        // Wake notifications stay ahead of user-queued messages.
        Story.when(Thread.reorderQueued(t1, 1, 0)),
        Story.rejected("OrchestratorDispatchError", /cannot be reordered ahead/),

        // When the active run fails, the provider wake still starts while the user's message is held.
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.turnStarts(t1, "provider-wake"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "queued:held"]),
      );
    },
  );

  it.effect("edits, re-targets provider/model, and removes queued runs", () => {
    const story = Story.make({
      name: "queue-edit-remove",
      defaultModel: claudeModel,
      providers: {
        claude: { driver: "claudeAgent" },
        codex: { driver: "codex" },
        codex_alt: { driver: "codex" },
      },
    });
    const t1 = Thread.ref("queue-edit");
    const editedSelection = {
      ...altModel,
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "fastMode", value: true },
      ],
    };
    return story(
      Story.when(Thread.create(t1, { modelSelection: claudeModel })),
      Story.when(Thread.send(t1, "active")),
      Story.call(story.providers.claude.startTurn, { threadId: t1, text: "active" }),
      Story.succeed(story.providers.claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.when(
        Thread.queue(t1, "original", { modelSelection: codexModel }),
        Thread.queue(t1, "to-remove", { modelSelection: codexModel }),
      ),

      Story.when(
        Thread.editQueued(t1, 0, {
          text: "edited prompt",
          modelSelection: editedSelection,
        }),
      ),
      Story.when(Thread.cancelQueued(t1, 1)),
      Story.projection(t1, (p) => {
        const edited = p.runs[1]!;
        const cancelled = p.runs[2]!;
        assert.deepEqual(edited.modelSelection, editedSelection);
        assert.equal(cancelled.status, "cancelled");
        assert.isFalse(
          p.visibleTurnItems.some(
            (row) => row.item.type === "user_message" && row.item.runId === cancelled.id,
          ),
        );
      }),

      Story.emit(Provider.turnCompleted(t1)),
      Story.call(story.providers.claude.unloadThread, { threadId: t1 }),
      Story.succeed(story.providers.claude.unloadThread),
      Story.call(story.providers.codex_alt.startTurn, {
        threadId: t1,
        text: /edited prompt/,
      }),
      Story.succeed(story.providers.codex_alt.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "cancelled"]),
    );
  });

  it.effect(
    "[#66166] backs off automatic background notifications after an explicit 503 pool cooldown without a reset time",
    () => {
      const story = Story.make({
        name: "pool-cooldown-backoff",
        defaultModel: claudeModel,
        providers: { claude: { driver: "claudeAgent" } },
      });
      const t1 = Thread.ref("pool-cooldown-backoff");
      const backgroundWake = {
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        notification: {
          source: { kind: "background_task" as const },
          outcome: "updated" as const,
          summary: "Background activity updated",
        },
      };
      const poolCooldown503 = {
        message:
          'API Error: 503 {"error":{"type":"auth_unavailable","message":"no auth available: all routes cooling down (quota / rate_limit)"}}',
        class: "provider_error" as const,
        code: "api_error_503",
      };
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "wake-1", backgroundWake)),
        Story.emit(Provider.turnFailed(t1, poolCooldown503)),

        // Queued wake waits 15 s instead of firing immediately after the first 503 cooldown.
        Story.runs(t1, ["failed", "starting"]),
        Story.advance("14 seconds"),
        Story.runs(t1, ["failed", "starting"]),
        Story.advance("1 second"),
        Story.turnStarts(t1, "wake-1"),
        Story.emit(Provider.turnFailed(t1, poolCooldown503)),

        // A second consecutive cooldown backs off to 30 s, and another wake queues behind it.
        Story.when(Thread.queue(t1, "wake-2", backgroundWake)),
        Story.when(Thread.queue(t1, "wake-3", backgroundWake)),
        Story.runs(t1, ["failed", "failed", "starting", "queued"]),
        Story.advance("29 seconds"),
        Story.runs(t1, ["failed", "failed", "starting", "queued"]),
        Story.advance("1 second"),
        Story.turnStarts(t1, "wake-2"),
        Story.emit(Provider.turnCompleted(t1)),

        // Once the pool recovers, pending background results deliver without backoff.
        Story.turnStarts(t1, "wake-3"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "failed", "completed", "completed"]),
      );
    },
  );

  it.effect("[#66166] does not delay plain 503 failures or user messages", () => {
    const story = Story.make({
      name: "pool-cooldown-exclusions",
      defaultModel: claudeModel,
      providers: { claude: { driver: "claudeAgent" } },
    });
    const plain503Thread = Thread.ref("plain-503-wake");
    const userRetryThread = Thread.ref("pool-cooldown-user-retry");
    const backgroundWake = {
      createdBy: "agent" as const,
      creationSource: "provider" as const,
      notification: {
        source: { kind: "background_task" as const },
        outcome: "updated" as const,
        summary: "Background activity updated",
      },
    };
    return story(
      // A plain 503 without explicit pool cooldown reasons still starts wakes immediately.
      Story.runningTurn(plain503Thread, "active"),
      Story.emit(
        Provider.turnFailed(plain503Thread, {
          message: "Claude API server error (503).",
          class: "provider_error",
          code: "api_error_503",
        }),
      ),
      Story.when(Thread.queue(plain503Thread, "wake-now", backgroundWake)),
      Story.turnStarts(plain503Thread, "wake-now"),
      Story.emit(Provider.turnCompleted(plain503Thread)),
      Story.runs(plain503Thread, ["failed", "completed"]),

      // A user message after an explicit 503 pool cooldown still starts immediately.
      Story.runningTurn(userRetryThread, "active"),
      Story.emit(
        Provider.turnFailed(userRetryThread, {
          message:
            'API Error: 503 {"error":{"type":"auth_unavailable","message":"no auth available: all routes cooling down (quota / rate_limit)"}}',
          class: "provider_error",
          code: "api_error_503",
        }),
      ),
      Story.when(Thread.send(userRetryThread, "try again")),
      Story.turnStarts(userRetryThread, "try again"),
      Story.emit(Provider.turnCompleted(userRetryThread)),
      Story.runs(userRetryThread, ["failed", "completed"]),
    );
  });

  it.effect(
    "[#66166] resets the pool cooldown streak across a same-provider recovery even after another provider completes",
    () => {
      const story = Story.make({
        name: "pool-cooldown-cross-provider-recovery",
        defaultModel: claudeModel,
        providers: {
          claude: { driver: "claudeAgent" },
          codex: { driver: "codex" },
        },
      });
      const t1 = Thread.ref("cross-provider-recovery");
      const backgroundWake = {
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        notification: {
          source: { kind: "background_task" as const },
          outcome: "updated" as const,
          summary: "Background activity updated",
        },
      };
      const poolCooldown503 = {
        message:
          'API Error: 503 {"error":{"type":"auth_unavailable","message":"no auth available: all routes cooling down (quota / rate_limit)"}}',
        class: "provider_error" as const,
        code: "api_error_503",
      };
      return story(
        // 1. Claude fails with an explicit 503 pool cooldown.
        Story.runningTurn(t1, "claude-fail-1"),
        Story.emit(Provider.turnFailed(t1, poolCooldown503)),

        // 2. Claude recovers and completes.
        Story.when(Thread.send(t1, "claude-ok")),
        Story.turnStarts(t1, "claude-ok"),
        Story.emit(Provider.turnCompleted(t1)),

        // 3. Switch to Codex and complete so Claude's recovery is no longer the thread's latest completed run.
        Story.when(Thread.setModel(t1, codexModel)),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),
        Story.when(Thread.send(t1, "codex-ok")),
        Story.turnStarts(t1, /codex-ok/),
        Story.emit(Provider.turnCompleted(t1)),

        // 4. Switch back to Claude and hit a single 503 cooldown.
        Story.when(Thread.setModel(t1, claudeModel)),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),
        Story.when(Thread.send(t1, "claude-fail-2")),
        Story.turnStarts(t1, /claude-fail-2/),
        Story.emit(Provider.turnFailed(t1, poolCooldown503)),

        // Automatic wake should back off 15 s (one failure since recovery), not 30 s.
        Story.when(Thread.queue(t1, "wake-after-recovery", backgroundWake)),
        Story.runs(t1, ["failed", "completed", "completed", "failed", "starting"]),
        Story.advance("14 seconds"),
        Story.runs(t1, ["failed", "completed", "completed", "failed", "starting"]),
        Story.advance("1 second"),
        Story.turnStarts(t1, "wake-after-recovery"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "completed", "failed", "completed"]),
      );
    },
  );

  it.effect(
    "[#66166] explicit user send, steer, and queue resume release a delayed automatic notification start",
    () => {
      const story = Story.make({
        name: "pool-cooldown-user-release",
        defaultModel: claudeModel,
        providers: { claude: { driver: "claudeAgent" } },
      });
      const sendThread = Thread.ref("release-on-send");
      const steerThread = Thread.ref("release-on-steer");
      const resumeThread = Thread.ref("release-on-resume");
      const backgroundWake = {
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        notification: {
          source: { kind: "background_task" as const },
          outcome: "updated" as const,
          summary: "Background activity updated",
        },
      };
      const poolCooldown503 = {
        message:
          'API Error: 503 {"error":{"type":"auth_unavailable","message":"no auth available: all routes cooling down (quota / rate_limit)"}}',
        class: "provider_error" as const,
        code: "api_error_503",
      };
      return story(
        // Send during cooldown wakes the pending automatic start immediately, then runs the user message.
        Story.runningTurn(sendThread, "active"),
        Story.when(Thread.queue(sendThread, "delayed-wake", backgroundWake)),
        Story.emit(Provider.turnFailed(sendThread, poolCooldown503)),
        Story.runs(sendThread, ["failed", "starting"]),
        Story.when(Thread.send(sendThread, "user follow-up")),
        Story.turnStarts(sendThread, "delayed-wake"),
        Story.emit(Provider.turnCompleted(sendThread)),
        Story.turnStarts(sendThread, "user follow-up"),
        Story.emit(Provider.turnCompleted(sendThread)),
        Story.runs(sendThread, ["failed", "completed", "completed"]),

        // Steer during cooldown releases the delayed automatic start immediately.
        Story.runningTurn(steerThread, "active"),
        Story.when(Thread.queue(steerThread, "delayed-wake", backgroundWake)),
        Story.emit(Provider.turnFailed(steerThread, poolCooldown503)),
        Story.runs(steerThread, ["failed", "starting"]),
        Story.when(Thread.steer(steerThread, "user steer")),
        Story.turnStarts(steerThread, "delayed-wake"),
        Story.call(Provider.steerTurn, { threadId: steerThread, text: "user steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(steerThread)),
        Story.runs(steerThread, ["failed", "completed", "cancelled"]),

        // Manual queue resume during cooldown releases the delayed automatic start immediately.
        Story.runningTurn(resumeThread, "active"),
        Story.when(Thread.queue(resumeThread, "delayed-wake", backgroundWake)),
        Story.emit(Provider.turnFailed(resumeThread, poolCooldown503)),
        Story.runs(resumeThread, ["failed", "starting"]),
        Story.when(Thread.resumeQueue(resumeThread)),
        Story.turnStarts(resumeThread, "delayed-wake"),
        Story.emit(Provider.turnCompleted(resumeThread)),
        Story.runs(resumeThread, ["failed", "completed"]),
      );
    },
  );
});
