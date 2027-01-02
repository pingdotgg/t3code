import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import { ClaudeBackgroundWorkBlocksQueryReplacementError } from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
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

  const usageLimitReached = {
    message: "Usage limit reached",
    class: "usage_limit",
    code: "usage_limit",
    resetInMs: 60 * 60_000,
  } as const;

  it.effect.each(["after", "before"] as const)(
    "holds the queue behind a rewound usage-limited turn for an edit sent %s the rewind ends",
    (sent) => {
      const story = Story.make({ name: `queue-limit-rewind-${sent}` });
      const t1 = Thread.ref(`limit-rewind-${sent}`);
      const sendEdit = Story.when(Thread.send(t1, "edited prompt"));
      return story(
        Story.runningTurn(t1, "limited"),
        Story.when(Thread.queue(t1, "follow-up")),
        Story.emit(Provider.turnFailed(t1, usageLimitReached)),
        Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: t1 }),
        ...(sent === "before"
          ? [sendEdit, Story.succeed(Provider.rollbackThread)]
          : [
              Story.succeed(Provider.rollbackThread),
              Story.advance("61 minutes"),
              Story.resumeQueuedRuns(),
              Story.runs(t1, ["rolled_back", "queued:held"]),
              sendEdit,
            ]),
        Story.turnStarts(t1, "edited prompt"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "follow-up"),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("drains a prompt sent after Send now while a usage-limited turn rewinds", () => {
    const story = Story.make({
      name: "queue-limit-rewind-send-now",
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
    });
    const { codex, claude } = story.providers;
    const t1 = Thread.ref("limit-rewind-send-now");
    return story(
      Story.runningTurn(t1, "limited"),
      Story.when(Thread.queue(t1, "plain follow-up")),
      Story.when(Thread.queue(t1, "claude follow-up", { modelSelection: claudeModel })),
      Story.emit(Provider.turnFailed(t1, usageLimitReached)),
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.call(codex.rollbackThread, { threadId: t1 }),
      Story.when(Thread.startQueued(t1, 1)),
      Story.when(Thread.send(t1, "fresh prompt")),
      Story.succeed(codex.rollbackThread),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, "claude follow-up", { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      // Neither waits for a second send or Resume. A message that named no model follows the thread.
      Story.turnStarts(t1, "plain follow-up", { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "fresh prompt", { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect.each([
    { outcome: "sends the queued message after the limit", name: "once" },
    { outcome: "sends the queued message after the limit, asked twice,", name: "twice" },
    { outcome: "keeps a later Stop's hold", name: "stopped" },
  ] as const)("$outcome when the rewind fails", ({ name }) => {
    const stopped = name === "stopped";
    const story = Story.make({
      name: `queue-limit-rewind-fails-${name}`,
      expectedFailedEffects: ["provider-thread.rollback"],
    });
    const t1 = Thread.ref(`limit-rewind-fails-${name}`);
    const failedAttempt = [
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.fail(Provider.rollbackThread, Provider.rollbackError("rewind failed")),
      Story.advance("5 minutes"),
    ];
    return story(
      Story.runningTurn(t1, "limited"),
      Story.when(Thread.queue(t1, "follow-up")),
      Story.emit(Provider.turnFailed(t1, usageLimitReached)),
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.runs(t1, ["failed", "queued:held"]),
      ...(stopped ? [Story.when(Thread.stop(t1))] : []),
      ...(name === "twice" ? [Story.when(Thread.rollback(t1, 0, { restoreFiles: false }))] : []),
      // The effect worker gives up after five attempts, for each request.
      ...Array.from({ length: name === "twice" ? 10 : 5 }, () => failedAttempt).flat(),
      Story.runs(t1, ["failed", stopped ? "queued:held" : "queued"]),
      Story.advance("61 minutes"),
      // The automatic continuation is an agent's message, which releases no hold on a user's.
      Story.when(Thread.send(t1, "continue", { createdBy: "agent", creationSource: "server" })),
      Story.turnStarts(t1, "continue"),
      Story.emit(Provider.turnCompleted(t1)),
      ...(stopped
        ? [Story.runs(t1, ["failed", "queued:held", "completed"])]
        : [Story.turnStarts(t1, "follow-up"), Story.emit(Provider.turnCompleted(t1))]),
    );
  });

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

  it.effect("Send now releases a held message when it skips an agent's compaction", () => {
    const story = Story.make({ name: "send-now-held-over-compaction" });
    const t1 = Thread.ref("held-over-compaction");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "follow-up")),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.runs(t1, ["failed", "queued:held"]),

      Story.when(Thread.send(t1, "/compact", { createdBy: "agent", creationSource: "mcp" })),
      Story.call(Provider.compactThread, { threadId: t1 }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(t1)),

      Story.when(Thread.promoteQueued(t1, 0)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "interrupted", "completed"]),
    );
  });

  it.effect("Send now releases a held command to run after an agent's turn", () => {
    const story = Story.make({ name: "send-now-held-command" });
    const t1 = Thread.ref("held-command");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "/compact"), Thread.queue(t1, "still held")),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.runs(t1, ["failed", "queued:held", "queued:held"]),

      Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "mcp" })),
      Story.turnStarts(t1, /agent work/),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.runs(t1, ["failed", "queued", "queued:held", "running"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.call(Provider.compactThread, { threadId: t1 }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
    );
  });

  it.effect.each(["disabled", "limited"] as const)(
    "Send now keeps a %s provider's command held, so other held work still runs",
    (reason) => {
      const story = Story.make({
        name: `send-now-held-${reason}`,
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex", enabled: reason !== "disabled" },
        },
      });
      const { codex, codex_alt: alt } = story.providers;
      const t1 = Thread.ref(`held-${reason}`);
      const earlier = reason === "limited" ? (["failed"] as const) : [];
      return story(
        Story.when(
          Thread.create(t1, { modelSelection: reason === "limited" ? altModel : codexModel }),
        ),
        ...(reason === "limited"
          ? [
              Story.when(Thread.send(t1, "limited")),
              Story.turnStarts(t1, "limited"),
              Story.emit(
                Provider.turnFailed(t1, {
                  message: "Usage limit reached",
                  class: "usage_limit",
                  code: "usage_limit",
                  resetInMs: 60 * 60_000,
                }),
              ),
            ]
          : []),
        Story.when(Thread.send(t1, "active", { modelSelection: codexModel })),
        ...(reason === "limited"
          ? [Story.call(alt.unloadThread, { threadId: t1 }), Story.succeed(alt.unloadThread)]
          : []),
        Story.call(codex.startTurn, { threadId: t1, text: /active/ }),
        Story.succeed(codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.when(
          Thread.queue(t1, "agent-issue", {
            createdBy: "agent",
            creationSource: "server",
            modelSelection: codexModel,
          }),
          Thread.queue(t1, "/compact", { modelSelection: altModel }),
        ),
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.runs(t1, [...earlier, "failed", "queued:held", "queued:held"]),

        Story.when(
          Thread.send(t1, "tick", {
            createdBy: "agent",
            creationSource: "server",
            modelSelection: codexModel,
          }),
        ),
        Story.turnStarts(t1, /tick/),
        Story.when(Thread.promoteQueued(t1, 1)),
        Story.rejected(
          "OrchestratorDispatchError",
          reason === "disabled" ? /is disabled for this project/ : /Continue the limited thread/,
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "agent-issue"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, [...earlier, "failed", "queued:held", "completed", "completed"]),
      );
    },
  );

  it.effect("Send now starts only the held message whose target turn just ended", () => {
    const story = Story.make({ name: "send-now-held-after-target-ended" });
    const t1 = Thread.ref("held-after-target-ended");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "follow-up"), Thread.queue(t1, "still held")),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "mcp" })),
      Story.turnStarts(t1, /agent work/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "queued:held", "completed"]),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
    );
  });

  it.effect.each(["misses the turn", "is declined", "waits on an ended turn"] as const)(
    "Send now still runs a held message next when its steer %s",
    (outcome) => {
      const story = Story.make({ name: "send-now-held-steer" });
      const t1 = Thread.ref("held-steer");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "follow-up"), Thread.queue(t1, "still held")),
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.runs(t1, ["failed", "queued:held", "queued:held"]),
        Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "mcp" })),
        Story.turnStarts(t1, /agent work/),
        ...(outcome === "waits on an ended turn"
          ? [
              Story.emit(Provider.turnCompletedSnapshot(t1)),
              Story.when(Thread.promoteQueued(t1, 0)),
              Story.emit(Provider.turnCompleted(t1)),
            ]
          : [
              Story.when(Thread.promoteQueued(t1, 0)),
              Story.call(Provider.steerTurn, { threadId: t1, text: /follow-up/ }),
              ...(outcome === "is declined"
                ? [
                    Story.fail(Provider.steerTurn, Provider.steerDeclined()),
                    Story.emit(Provider.turnCompleted(t1)),
                  ]
                : [
                    Story.emit(Provider.turnCompleted(t1)),
                    Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
                  ]),
            ]),
        Story.turnStarts(t1, /follow-up/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) =>
          assert.deepEqual(
            p.runs.flatMap((run) => (run.status === "queued" ? [run.queueHeld] : [])),
            [true],
          ),
        ),
      );
    },
  );

  const backgroundWake = {
    createdBy: "agent" as const,
    creationSource: "server" as const,
    notification: {
      source: { kind: "background_task" as const },
      outcome: "updated" as const,
      summary: "Background activity updated",
    },
  };
  const bufferedProviderWake = {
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
  const poolCooldownCode503 = {
    message:
      'API Error: 503 {"error":{"type":"auth_unavailable","message":"no auth available (reasons: quota_exceeded, rate_limit_error)"}}',
    class: "provider_error" as const,
    code: "api_error_503",
  };
  const monitorWake = {
    createdBy: "agent" as const,
    creationSource: "server" as const,
    notification: {
      source: { kind: "monitor" as const },
      outcome: "updated" as const,
      summary: "Checks failed",
    },
  };

  it.effect("[#66166] backs off background wakes after a 503 pool cooldown, then delivers", () => {
    const story = Story.make({
      name: "pool-cooldown-backoff",
      defaultModel: claudeModel,
      providers: { claude: { driver: "claudeAgent" } },
    });
    const edgeStory = Story.make({
      name: "pool-cooldown-edge-cases",
      defaultModel: claudeModel,
      providers: {
        claude: { driver: "claudeAgent" },
        codex: { driver: "codex" },
      },
    });
    const t1 = Thread.ref("pool-cooldown-backoff");
    const plain = Thread.ref("plain-503");
    const bareAuth = Thread.ref("bare-auth-503");
    const buffered = Thread.ref("buffered-provider-503");
    const switched = Thread.ref("switched-provider-503");
    const prHeld = Thread.ref("pr-held-cooldown");
    const prFailureNews = (text: string) => {
      const base = Thread.prNews(prHeld, 7, text, { outcome: "failed", checksPending: false });
      if (base.peerId !== undefined) return base;
      return {
        ...base,
        build: (ctx: Parameters<typeof base.build>[0], tid: Parameters<typeof base.build>[1]) =>
          base.build(ctx, tid).pipe(
            Effect.map((command) =>
              command.type !== "thread.pull-request-watch.sync" ||
              command.watch == null ||
              command.wake === undefined
                ? command
                : {
                    ...command,
                    watch: { ...command.watch, headSha: "abc1234" },
                    wake: {
                      ...command.wake,
                      notification: {
                        ...command.wake.notification,
                        source: {
                          kind: "monitor" as const,
                          pullRequest: {
                            host: command.host,
                            repository: command.repository,
                            number: command.number,
                            watchStartedAt: command.startedAt,
                            headSha: "abc1234",
                          },
                          failureBatch: true as const,
                        },
                      },
                    },
                  },
            ),
          ),
      };
    };
    return Effect.gen(function* () {
      yield* story(
        // A 503 that names no cooldown does not delay the next wake.
        Story.runningTurn(plain, "active"),
        Story.emit(
          Provider.turnFailed(plain, {
            ...poolCooldown503,
            message: "Claude API server error (503).",
          }),
        ),
        Story.when(Thread.queue(plain, "wake-now", backgroundWake)),
        Story.turnStarts(plain, "wake-now"),
        Story.emit(Provider.turnCompleted(plain)),

        // Bare auth_unavailable without a cooldown/quota/rate-limit reason does not delay either.
        Story.runningTurn(bareAuth, "active"),
        Story.emit(
          Provider.turnFailed(bareAuth, {
            ...poolCooldown503,
            message:
              'API Error: 503 {"error":{"type":"auth_unavailable","message":"no auth available"}}',
          }),
        ),
        Story.when(Thread.queue(bareAuth, "wake-bare", backgroundWake)),
        Story.turnStarts(bareAuth, "wake-bare"),
        Story.emit(Provider.turnCompleted(bareAuth)),

        // Buffered provider continuations drain frames already in memory and do not wait.
        Story.runningTurn(buffered, "active"),
        Story.emit(Provider.turnFailed(buffered, poolCooldown503)),
        Story.when(Thread.queue(buffered, "buffered-now", bufferedProviderWake)),
        Story.turnStarts(buffered, "buffered-now"),
        Story.emit(Provider.turnCompleted(buffered)),

        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "wake-1", monitorWake)),
        Story.when(Thread.queue(t1, "wake-2", monitorWake)),
        Story.emit(Provider.turnFailed(t1, poolCooldown503)),
        Story.advance("14 seconds"),
        Story.runs(t1, ["failed", "queued", "queued"]),
        Story.advance("1 second"),
        Story.turnStarts(t1, "wake-1"),
        // Second consecutive 503 (with underscore error codes) keeps already-queued wake-2 unheld for 30 s.
        Story.emit(Provider.turnFailed(t1, poolCooldownCode503)),
        Story.advance("29 seconds"),
        Story.runs(t1, ["failed", "failed", "queued"]),
        Story.advance("1 second"),
        Story.turnStarts(t1, "wake-2"),
        // Third consecutive 503 (with a versioned model name containing a dot) caps at 60 s,
        // also for a lone wake arriving during the cooldown.
        Story.emit(
          Provider.turnFailed(t1, {
            ...poolCooldownCode503,
            message: "API Error: 503 All credentials for model claude-opus-4.6 are cooling down",
          }),
        ),

        Story.advance("1 second"),
        Story.when(Thread.queue(t1, "wake-3", backgroundWake)),
        Story.advance("58 seconds"),
        Story.runs(t1, ["failed", "failed", "failed", "queued"]),
        Story.advance("1 second"),
        Story.turnStarts(t1, "wake-3"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.queue(t1, "wake-4", backgroundWake)),
        Story.turnStarts(t1, "wake-4"),
        Story.emit(Provider.turnCompleted(t1)),
      );

      yield* edgeStory(
        // Mixed queues: buffered provider continuations start immediately without resetting
        // backoff, even when two buffered runs complete during the same 15 s cooldown.
        Story.runningTurn(buffered, "active"),
        Story.when(Thread.queue(buffered, "durable-first", monitorWake)),
        Story.when(Thread.queue(buffered, "buffered-a", bufferedProviderWake)),
        Story.when(Thread.queue(buffered, "buffered-b", bufferedProviderWake)),
        Story.emit(Provider.turnFailed(buffered, poolCooldown503)),
        Story.turnStarts(buffered, "buffered-a"),
        Story.advance("1 second"),
        Story.emit(Provider.turnCompleted(buffered)),
        Story.turnStarts(buffered, "buffered-b"),
        Story.advance("1 second"),
        Story.emit(Provider.turnCompleted(buffered)),
        Story.advance("12 seconds"),
        Story.runs(buffered, ["failed", "queued", "completed", "completed"]),
        Story.advance("1 second"),
        Story.turnStarts(buffered, "durable-first"),
        Story.emit(Provider.turnCompleted(buffered)),

        // Reverse order + escalation: a neutral buffered run between two 503s still escalates to 30 s.
        Story.runningTurn(plain, "active-mixed"),
        Story.when(Thread.queue(plain, "buffered-first", bufferedProviderWake)),
        Story.when(Thread.queue(plain, "durable-second", monitorWake)),
        Story.emit(Provider.turnFailed(plain, poolCooldown503)),
        Story.turnStarts(plain, "buffered-first"),
        Story.advance("1 second"),
        Story.emit(Provider.turnCompleted(plain)),
        Story.advance("13 seconds"),
        Story.runs(plain, ["failed", "completed", "queued"]),
        Story.advance("1 second"),
        Story.turnStarts(plain, "durable-second"),
        Story.emit(Provider.turnFailed(plain, poolCooldown503)),
        Story.when(Thread.queue(plain, "durable-third", monitorWake)),
        Story.advance("29 seconds"),
        Story.runs(plain, ["failed", "completed", "failed", "queued"]),
        Story.advance("1 second"),
        Story.turnStarts(plain, "durable-third"),
        Story.emit(Provider.turnCompleted(plain)),

        // A buffered continuation that itself fails with 503 pool cooldown still backs off durable wakes.
        Story.runningTurn(bareAuth, "active-ok"),
        Story.when(Thread.queue(bareAuth, "buffered-503", bufferedProviderWake)),
        Story.when(Thread.queue(bareAuth, "durable-after-buffered-503", monitorWake)),
        Story.emit(Provider.turnCompleted(bareAuth)),
        Story.turnStarts(bareAuth, "buffered-503"),
        Story.emit(Provider.turnFailed(bareAuth, poolCooldown503)),
        Story.advance("14 seconds"),
        Story.runs(bareAuth, ["completed", "failed", "queued"]),
        Story.advance("1 second"),
        Story.turnStarts(bareAuth, "durable-after-buffered-503"),
        Story.emit(Provider.turnCompleted(bareAuth)),

        // A buffered continuation failing with a non-cooldown error is a normal failure, not neutral.
        Story.when(Thread.send(bareAuth, "active-503")),
        Story.turnStarts(bareAuth, "active-503"),
        Story.when(Thread.queue(bareAuth, "buffered-plain-503", bufferedProviderWake)),
        Story.when(Thread.queue(bareAuth, "held wake", monitorWake)),
        Story.emit(Provider.turnFailed(bareAuth, poolCooldown503)),
        Story.turnStarts(bareAuth, "buffered-plain-503"),
        Story.emit(
          Provider.turnFailed(bareAuth, {
            ...poolCooldown503,
            message: "Claude API server error (503).",
          }),
        ),
        Story.runs(bareAuth, [
          "completed",
          "failed",
          "completed",
          "failed",
          "failed",
          "queued:held",
        ]),
        Story.when(Thread.queue(bareAuth, "next wake", monitorWake)),
        Story.turnStarts(bareAuth, "next wake"),
        Story.emit(Provider.turnCompleted(bareAuth)),
        Story.turnStarts(bareAuth, "held wake"),
        Story.emit(Provider.turnCompleted(bareAuth)),

        // Check notice arriving during cooldown must not merge into an already-held failure notice.
        Story.runningTurn(prHeld, "active"),
        Story.when(Thread.watchPr(prHeld, 7)),
        Story.when(prFailureNews("held-pr-failure")),
        Story.emit(
          Provider.turnFailed(prHeld, {
            ...poolCooldown503,
            message: "Claude API server error (503).",
          }),
        ),
        Story.runs(prHeld, ["failed", "queued:held"]),
        Story.when(
          Thread.send(prHeld, "retry-after-plain-503", {
            createdBy: "agent",
            creationSource: "server",
          }),
        ),
        Story.turnStarts(prHeld, "retry-after-plain-503"),
        Story.emit(Provider.turnFailed(prHeld, poolCooldown503)),
        Story.runs(prHeld, ["failed", "queued:held", "failed"]),
        Story.when(prFailureNews("fresh-pr-failure")),
        Story.when(prFailureNews("fresh-pr-failure-2")),
        Story.advance("14 seconds"),
        Story.runs(prHeld, ["failed", "queued:held", "failed", "queued"]),
        Story.advance("1 second"),
        Story.turnStarts(prHeld, "fresh-pr-failure-2"),
        Story.emit(Provider.turnCompleted(prHeld)),
        Story.turnStarts(prHeld, "held-pr-failure"),
        Story.emit(Provider.turnCompleted(prHeld)),

        // A monitor wake queued before switching providers follows the new provider's cooldown.
        Story.when(Thread.create(switched, { modelSelection: codexModel })),
        Story.when(Thread.send(switched, "active-codex")),
        Story.turnStarts(switched, "active-codex"),
        Story.when(Thread.watchPr(switched, 9)),
        Story.when(
          Thread.prNews(switched, 9, "monitor-after-switch", {
            outcome: "updated",
            checksPending: false,
          }),
        ),
        Story.when(Thread.queue(switched, "switch-to-claude", { modelSelection: claudeModel })),
        Story.emit(Provider.turnCompleted(switched)),
        Story.call(edgeStory.providers.codex.unloadThread, { threadId: switched }),
        Story.succeed(edgeStory.providers.codex.unloadThread),
        Story.turnStarts(switched, /switch-to-claude/),
        Story.emit(Provider.turnFailed(switched, poolCooldown503)),
        Story.advance("14 seconds"),
        Story.runs(switched, ["completed", "queued", "failed"]),
        Story.advance("1 second"),
        Story.turnStarts(switched, "monitor-after-switch"),
        Story.emit(Provider.turnCompleted(switched)),
      );
    });
  });

  it.effect("[#66166] answers and subagent stops do not wait for a pool cooldown", () => {
    const story = Story.make({
      name: "pool-cooldown-control",
      defaultModel: claudeModel,
      providers: { claude: { driver: "claudeAgent" } },
    });
    const parent = Thread.ref("cooldown-control-parent");
    const child = Thread.ref("cooldown-control-child");
    return story(
      Story.runningTurn(parent, "spawn a subagent"),
      Story.emit(
        Provider.nativeChild(parent, { child, status: "running", nativeTaskId: "native-task" }),
      ),
      Story.emit(Provider.approvalRequest(parent, { id: "req-1", background: true })),
      Story.when(Thread.queue(parent, "delayed-wake", backgroundWake)),
      Story.emit(Provider.turnFailed(parent, { ...poolCooldown503, childTurnsContinue: true })),
      Story.runs(parent, ["failed", "queued"]),

      Story.when(Thread.respond(parent, "req-1", { decision: "accept" })),
      Story.call(Provider.respondToRuntimeRequest, { threadId: parent, decision: "accept" }),
      Story.succeed(Provider.respondToRuntimeRequest),
      Story.when(Thread.stopSubagent(parent, child)),
      Story.call(Provider.stopSubagent, { threadId: parent, nativeTaskId: "native-task" }),
      Story.succeed(Provider.stopSubagent, undefined),

      Story.runs(parent, ["failed", "queued"]),
      Story.advance("15 seconds"),
      Story.turnStarts(parent, "delayed-wake"),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect("[#66166] a wake waiting out a pool cooldown survives a restart", () => {
    const autoStory = Story.make({
      name: "pool-cooldown-restart",
      continueThreadsAfterServerUpdate: true,
      defaultModel: claudeModel,
      providers: { claude: { driver: "claudeAgent" } },
    });
    const manualStory = Story.make({
      name: "pool-cooldown-restart-held",
      continueThreadsAfterServerUpdate: false,
      defaultModel: claudeModel,
      providers: { claude: { driver: "claudeAgent" } },
    });
    const t1 = Thread.ref("pool-cooldown-restart");
    const preQueued = Thread.ref("pool-cooldown-restart-prequeued");
    const heldOnRestart = Thread.ref("pool-cooldown-restart-held");
    return Effect.gen(function* () {
      yield* autoStory(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "user message")),
        Story.emit(Provider.turnFailed(t1, poolCooldown503)),
        Story.advance("1 second"),
        // Neither the hold on the user's message nor a second wake's arrival holds the first wake.
        Story.when(Thread.queue(t1, "wake-1", monitorWake)),
        Story.when(Thread.queue(t1, "wake-2", backgroundWake)),
        Story.runs(t1, ["failed", "queued:held", "queued", "queued"]),

        // A durable wake queued before the 503 survives a restart even after a buffered provider
        // continuation completed during the cooldown window.
        Story.runningTurn(preQueued, "active"),
        Story.when(Thread.queue(preQueued, "pre-wake", backgroundWake)),
        Story.when(Thread.queue(preQueued, "buffered-during-cooldown", bufferedProviderWake)),
        Story.emit(Provider.turnFailed(preQueued, poolCooldown503)),
        Story.turnStarts(preQueued, "buffered-during-cooldown"),
        Story.advance("1 second"),
        Story.emit(Provider.turnCompleted(preQueued)),
        Story.advance("4 seconds"),
        Story.runs(preQueued, ["failed", "queued", "completed"]),

        Story.reconcile("shutdown"),
        Story.reconcile("startup"),
        Story.resumeQueuedRuns(),
        Story.runs(t1, ["failed", "queued:held", "queued", "queued"]),
        Story.runs(preQueued, ["failed", "queued", "completed"]),
        Story.advance("10 seconds"),
        Story.turnStarts(preQueued, "pre-wake"),
        Story.emit(Provider.turnCompleted(preQueued)),
        Story.advance("4 seconds"),
        Story.turnStarts(t1, "wake-1"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "wake-2"),
        Story.emit(Provider.turnCompleted(t1)),
      );

      // Without automatic continuation, shutdown holds durable wakes and startup keeps them held.
      yield* manualStory(
        Story.runningTurn(heldOnRestart, "active"),
        Story.when(Thread.queue(heldOnRestart, "pre-wake", backgroundWake)),
        Story.emit(Provider.turnFailed(heldOnRestart, poolCooldown503)),
        Story.runs(heldOnRestart, ["failed", "queued"]),

        Story.reconcile("shutdown"),
        Story.runs(heldOnRestart, ["failed", "queued:held"]),
        Story.reconcile("startup"),
        Story.runs(heldOnRestart, ["failed", "queued:held"]),
      );
    });
  });

  it.effect("[#66166] user actions do not wait for a pool cooldown", () => {
    const story = Story.make({
      name: "pool-cooldown-user-release",
      defaultModel: claudeModel,
      providers: { claude: { driver: "claudeAgent" } },
    });
    const retry = Thread.ref("user-retry");
    const send = Thread.ref("release-on-send");
    const resume = Thread.ref("release-on-resume");
    return story(
      Story.runningTurn(retry, "active"),
      Story.emit(Provider.turnFailed(retry, poolCooldown503)),
      Story.when(Thread.send(retry, "try again")),
      Story.turnStarts(retry, "try again"),
      Story.emit(Provider.turnCompleted(retry)),

      Story.runningTurn(send, "active"),
      Story.when(Thread.queue(send, "delayed-wake", backgroundWake)),
      Story.emit(Provider.turnFailed(send, poolCooldown503)),
      Story.runs(send, ["failed", "queued"]),
      Story.when(Thread.send(send, "user follow-up")),
      Story.turnStarts(send, "user follow-up"),
      Story.emit(Provider.turnCompleted(send)),
      Story.turnStarts(send, "delayed-wake"),
      Story.emit(Provider.turnCompleted(send)),

      Story.runningTurn(resume, "active"),
      Story.when(Thread.queue(resume, "delayed-wake", backgroundWake)),
      Story.emit(Provider.turnFailed(resume, poolCooldown503)),
      Story.runs(resume, ["failed", "queued"]),
      Story.when(Thread.resumeQueue(resume)),
      Story.turnStarts(resume, "delayed-wake"),
      Story.emit(Provider.turnCompleted(resume)),
    );
  });

  it.effect("[#70392] an agent's message refused for background work is not lost silently", () => {
    const target = Thread.ref("refused-send-target");
    const sender = Thread.ref("refused-send-sender");
    let held = false;
    return Story.make({
      name: "agent-send-background-refusal",
      providers: { codex: { hasPendingBackgroundWork: Effect.succeed(true) } },
    })(
      Story.runningTurn(sender, "Tell the other thread"),
      Story.runningTurn(target, "Start the build"),
      Story.emit(Provider.backgroundTasks(target, [{ taskId: "build", kind: "command" }])),
      Story.emit(Provider.turnCompleted(target)),
      Story.when(
        Thread.send(target, "PINEAPPLE-42", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
          deliveryIntent: "auto",
        }),
      ),
      Story.call(Provider.startTurn, { threadId: target, text: /PINEAPPLE-42/ }),
      Story.fail(
        Provider.startTurn,
        Provider.startError(new ClaudeBackgroundWorkBlocksQueryReplacementError()),
      ),
      // Either outcome is fine: the message waits for the work, or its sender hears of the refusal.
      Story.projection(target, (p) => {
        held = p.runs.at(-1)?.status !== "failed";
      }),
      Story.projection(sender, (p) => {
        assert.isTrue(
          held || p.messages.length > 1,
          "the message failed and its sender was never told",
        );
      }),
    );
  });

  it.effect("[#26987] queued messages run before queued pull request updates", () => {
    const story = Story.make({ name: "queue-before-pr-updates" });
    const t1 = Thread.ref("queue-before-pr-updates");
    const news = (text: string) =>
      Thread.prNews(t1, 7, text, { outcome: "updated", checksPending: false });
    return story(
      Story.runningTurn(t1, "work"),
      Story.when(Thread.watchPr(t1, 7)),
      Story.when(news("First update")),
      Story.advance("1 second"),
      Story.when(news("Second update")),
      Story.advance("1 second"),
      Story.when(Thread.queue(t1, "First message")),
      Story.advance("1 second"),
      Story.when(Thread.queue(t1, "Second message")),
      ...["First message", "Second message", "First update", "Second update"].flatMap((text) => [
        Story.emit(Provider.turnCompleted(t1)),
        ...Story.turnStarts(t1, text),
      ]),
    );
  });
});
