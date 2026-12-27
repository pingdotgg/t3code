import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, type RunId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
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

  describe("PR updates that wait behind a turn", () => {
    const pr = Thread.ref("pr-updates");
    const story = Story.make({
      name: "pr-updates",
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
    });
    const { codex, claude } = story.providers;
    const working = [Story.runningTurn(pr, "work"), Story.when(Thread.watchPr(pr, 7))];
    const updateStarts = [
      ...working,
      Story.when(Thread.prUpdate(pr, 7, "Checks failed")),
      Story.emit(Provider.turnCompleted(pr)),
    ];
    const toldOnce = (...updates: ReadonlyArray<string>) =>
      new RegExp(
        `^${updates.map((update) => `(?=[\\s\\S]*${update})(?![\\s\\S]*${update}[\\s\\S]*${update})`).join("")}`,
      );

    it.effect("start as one turn that tells each current update once", () => {
      const comment = { includesRemarks: true } as const;
      const b = { headSha: "bbbbbbbbbb" };
      let tellingRunId: RunId | undefined;
      return story(
        ...working,
        Story.when(
          Thread.prUpdate(pr, 7, "Bot comment edited", comment),
          Thread.prUpdate(pr, 7, "Checks failed on a", { outcome: "failed" }),
          Thread.prUpdate(pr, 7, "Bot comment edited", { ...b, ...comment }),
          Thread.prUpdate(pr, 7, "Checks passed on b", { ...b, outcome: "completed" }),
          Thread.prUpdate(pr, 7, "Merge conflict", b),
          Thread.prUpdate(pr, 7, "Checks passed on b", { ...b, outcome: "completed" }),
        ),
        Story.emit(Provider.turnCompleted(pr)),
        Story.turnStarts(pr, "Bot comment edited\n\nMerge conflict\n\nChecks passed on b"),
        Story.runs(pr, [
          "completed",
          "cancelled",
          "queued",
          "cancelled",
          "cancelled",
          "cancelled",
          "running",
        ]),
        Story.projection(pr, ({ messages, runs, turnItems }) => {
          const telling = runs.at(-1);
          const item = turnItems.find((candidate) => candidate.type === "notification");
          assert.notInclude(JSON.stringify(item), '"section"');
          tellingRunId = telling?.id;
          const first = messages.find((message) => message.id === runs[1]?.userMessageId);
          assert.equal(first?.runId, tellingRunId);
          const told = messages.find((message) => message.id === telling?.userMessageId);
          assert.equal(told?.notification?.outcome, "completed");
          assert.equal(
            told?.notification?.summary,
            "#7: Bot comment edited; #7: Merge conflict; #7: Checks passed on b",
          );
        }),

        Story.emit(Provider.turnCompleted(pr)),
        Story.projection(pr, (projection) => {
          assert.isFalse(projection.runs.some((run) => run.status === "queued"));
          assert.equal(delegatedTaskProgress(projection).resultRun?.id, tellingRunId);
        }),
        Story.shell(pr, ({ latestRunId }) => {
          assert.equal(latestRunId, tellingRunId);
        }),
      );
    });

    it.effect("leave what would make the turn too long for the next one", () => {
      const update = (name: string) =>
        name.padEnd(PROVIDER_SEND_TURN_MAX_INPUT_CHARS / 2 - 10, "x");
      return story(
        ...working,
        Story.when(
          Thread.prUpdate(pr, 7, update("first")),
          Thread.prUpdate(pr, 7, update("second"), { outcome: "failed" }),
          Thread.prUpdate(pr, 7, update("third")),
        ),
        Story.emit(Provider.turnCompleted(pr)),
        Story.turnStarts(pr, /^first[^]*second/),
        Story.projection(pr, ({ messages, runs }) => {
          const told = messages.find((message) => message.id === runs[2]?.userMessageId);
          assert.equal(told?.notification?.outcome, "failed");
        }),
        Story.emit(Provider.turnCompleted(pr)),
        Story.turnStarts(pr, /^third/),
        Story.runs(pr, ["completed", "cancelled", "completed", "running"]),
      );
    });

    const refuse = (provider: Pick<typeof codex, "startTurn">) =>
      Story.fail(
        provider.startTurn,
        Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
      );

    it.effect.each(["dropped by a Stop", "refused"] as const)(
      "reach the agent with the next message when their prompt was %s",
      (how) =>
        story(
          ...working,
          Story.when(
            Thread.prUpdate(pr, 7, "Checks failed"),
            Thread.prUpdate(pr, 7, "New comment", { includesRemarks: true }),
          ),
          Story.emit(Provider.turnCompleted(pr)),
          ...(how === "refused"
            ? [Story.call(codex.startTurn, { threadId: pr }), refuse(codex)]
            : [
                Story.turnStarts(pr),
                Story.emit(
                  Provider.turnItem(pr, {
                    type: "notification",
                    id: "background-report",
                    status: "completed",
                    source: { kind: "background_task" },
                    outcome: "completed",
                    summary: "Build finished",
                  }),
                ),
                Story.emit(Provider.turnInterrupted(pr, { promptDropped: true })),
              ]),
          Story.when(Thread.send(pr, "Still there?")),
          Story.turnStarts(pr, toldOnce("Checks failed", "New comment", "Still there\\?")),
          Story.emit(Provider.turnCompleted(pr)),
          Story.when(Thread.send(pr, "And now?")),
          Story.turnStarts(pr, "And now?"),
        ),
    );

    const dropped = Story.emit(Provider.turnInterrupted(pr, { promptDropped: true }));

    it.effect("are told once when their dropped turn is resumed, and so is that one", () =>
      story(
        ...updateStarts,
        Story.turnStarts(pr),
        dropped,
        Story.when(Thread.continue(pr)),
        Story.turnStarts(pr, toldOnce("Checks failed")),
        dropped,
        Story.when(Thread.continue(pr)),
        Story.turnStarts(pr, toldOnce("Checks failed")),
        Story.emit(Provider.turnCompleted(pr)),
        Story.when(Thread.send(pr, "And now?")),
        Story.turnStarts(pr, "And now?"),
      ),
    );

    it.effect("wait for the message after a slash command, which carries nothing else", () =>
      story(
        ...updateStarts,
        Story.call(codex.startTurn, { threadId: pr }),
        refuse(codex),
        Story.when(Thread.send(pr, "/review")),
        Story.turnStarts(pr, "/review"),
        Story.emit(Provider.turnCompleted(pr)),
        Story.when(Thread.send(pr, "Still there?")),
        Story.turnStarts(pr, toldOnce("Checks failed", "Still there\\?")),
        Story.emit(Provider.turnCompleted(pr)),
        Story.when(Thread.send(pr, "Take over", { modelSelection: claudeModel })),
        Story.call(codex.unloadThread, { threadId: pr }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(pr, /^(?![\s\S]*Checks failed)[\s\S]*Take over$/, {
          provider: claude,
        }),
      ),
    );

    it.effect("stay with their conversation when a scheduled run starts beside it", () =>
      story(
        ...updateStarts,
        Story.call(codex.startTurn, { threadId: pr }),
        refuse(codex),
        Story.when(
          Thread.send(pr, "Check the build", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:build"),
          }),
        ),
        Story.turnStarts(pr, /^(?![\s\S]*Checks failed)[\s\S]*Check the build$/),
        Story.emit(Provider.turnCompleted(pr)),
        Story.when(Thread.send(pr, "Still there?")),
        Story.turnStarts(pr, toldOnce("Checks failed", "Still there\\?")),
      ),
    );

    it.effect("wait in the queue when the server restarts before they are sent", () =>
      story(
        ...working,
        Story.when(
          Thread.prUpdate(pr, 7, "Checks failed"),
          Thread.prUpdate(pr, 7, "New comment", { includesRemarks: true }),
        ),
        Story.emit(Provider.turnCompleted(pr)),
        Story.call(codex.startTurn, { threadId: pr }),
        Story.reconcile("startup"),
        Story.runs(pr, ["completed", "cancelled", "queued:held"]),
        Story.projection(pr, ({ visibleTurnItems }) => {
          assert.isFalse(visibleTurnItems.some(({ item }) => item.type === "notification"));
        }),
        Story.when(Thread.resumeQueue(pr)),
        Story.turnStarts(pr, "Checks failed\n\nNew comment"),
      ),
    );

    it.effect("drop what a push outdated while a restart held them", () =>
      story(
        ...working,
        Story.when(
          Thread.prUpdate(pr, 7, "Checks failed on a", { outcome: "failed" }),
          Thread.prUpdate(pr, 7, "New comment", { includesRemarks: true }),
        ),
        Story.emit(Provider.turnCompleted(pr)),
        Story.call(codex.startTurn, { threadId: pr }),
        Story.reconcile("startup"),
        Story.when(Thread.prUpdate(pr, 7, "Checks passed on b", { headSha: "bbbbbbbbbb" })),
        Story.turnStarts(pr, "Checks passed on b"),
        Story.when(Thread.resumeQueue(pr)),
        Story.emit(Provider.turnCompleted(pr)),
        Story.turnStarts(pr, "New comment"),
      ),
    );

    it.effect.each([
      { overtaken: undefined, sessions: 1 },
      { overtaken: "by a fresh conversation", sessions: 2, options: { freshContext: true } },
    ])(
      "reach the agent with the next message when their run could not be set up (overtaken: $overtaken)",
      ({ overtaken, sessions, options }) => {
        const context = { ...CodexProviderCapabilities.context, canConsumeHandoffSummaries: false };
        const refusingHandoffs = Story.make({
          name: "pr-updates-failed-setup",
          defaultModel: codexModel,
          providers: {
            codex: { driver: "codex" },
            claude: { driver: "claudeAgent", capabilities: { context } },
          },
        });
        const { codex } = refusingHandoffs.providers;
        return refusingHandoffs(
          ...(overtaken
            ? [
                ...updateStarts,
                Story.call(codex.startTurn, { threadId: pr }),
                Story.reconcile("startup"),
                Story.when(Thread.send(pr, "Overtake", options)),
                Story.turnStarts(pr, /Overtake$/),
              ]
            : [...working, Story.when(Thread.prUpdate(pr, 7, "Checks failed"))]),
          Story.emit(
            Provider.turnFailed(pr, { message: "429 Too Many Requests", class: "usage_limit" }),
          ),
          Story.when(Thread.switchProvider(pr, claudeModel)),
          ...Array.from({ length: sessions }, () => [
            Story.call(codex.unloadThread, { threadId: pr }),
            Story.succeed(codex.unloadThread),
          ]).flat(),
          Story.when(Thread.resumeQueue(pr)),
          Story.runs(pr, overtaken ? ["completed", "failed", "failed"] : ["failed", "failed"]),
          Story.projection(pr, ({ runs, turnItems }) => {
            const failed = runs.at(-1);
            const items = turnItems.filter(({ runId }) => runId === failed?.id);
            assert.deepEqual(
              items.map(({ type, providerThreadId }) => ({ type, providerThreadId })),
              ["notification", "error"].map((type) => ({
                type,
                providerThreadId: failed?.providerThreadId,
              })),
            );
          }),
          Story.when(Thread.switchProvider(pr, codexModel), Thread.send(pr, "Still there?")),
          Story.turnStarts(pr, toldOnce("Checks failed", "Still there\\?")),
        );
      },
    );

    it.effect("outlast a refused steer when no earlier prompt told them", () =>
      story(
        ...updateStarts,
        Story.turnStarts(pr, "Checks failed"),
        Story.when(Thread.restart(pr, "Focus on the tests")),
        Story.call(codex.interruptTurn, { threadId: pr }),
        Story.succeed(codex.interruptTurn),
        Story.emit(Provider.turnInterrupted(pr, { promptDropped: true })),
        Story.call(codex.startTurn, { threadId: pr }),
        refuse(codex),
        Story.when(Thread.send(pr, "Still there?")),
        Story.turnStarts(pr, toldOnce("Checks failed", "Still there\\?")),
      ),
    );

    const resumableStory = Story.make({
      name: "pr-updates-fresh-session",
      providers: { codex: { scriptResumeThread: true } },
    });
    const resumeFindsNoSession = [
      Story.call(Provider.resumeThread, { threadId: pr }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerThreadId,
            providerSessionId: ProviderSessionId.make("missing"),
          }),
      ),
    ];

    it.effect("reach the session that replaces the one that refused them", () =>
      resumableStory(
        ...updateStarts,
        Story.call(Provider.startTurn, { threadId: pr }),
        refuse(Provider),
        Story.emit(Provider.streamEnded(pr)),
        Story.when(Thread.send(pr, "Still there?")),
        ...resumeFindsNoSession,
        Story.turnStarts(
          pr,
          toldOnce(
            "Checks failed",
            "work[\\s\\S]*Checks failed[\\s\\S]*could not start this turn",
            "Still there\\?",
          ),
        ),
      ),
    );

    it.effect("wait for the queue, not the summary for a new session, after a restart", () =>
      resumableStory(
        ...updateStarts,
        Story.call(Provider.startTurn, { threadId: pr }),
        Story.reconcile("startup"),
        Story.when(Thread.send(pr, "Still there?")),
        ...resumeFindsNoSession,
        Story.turnStarts(pr, /^(?![\s\S]*Checks failed)[\s\S]*work[\s\S]*Still there\?$/),
        Story.when(Thread.resumeQueue(pr)),
        Story.emit(Provider.turnCompleted(pr)),
        Story.turnStarts(pr, "Checks failed"),
      ),
    );

    it.effect("are not told to another provider once an agent read them", () =>
      story(
        ...updateStarts,
        Story.turnStarts(pr, "Checks failed"),
        Story.emit(Provider.assistantMessage(pr, "Looking into it")),
        Story.emit(Provider.turnInterrupted(pr)),
        Story.when(Thread.switchProvider(pr, claudeModel)),
        Story.when(Thread.send(pr, "Take over")),
        Story.call(codex.unloadThread, { threadId: pr }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(pr, /^(?![\s\S]*Checks failed)[\s\S]*Looking into it[\s\S]*Take over$/, {
          provider: claude,
        }),
      ),
    );

    it.effect("follow the thread to another provider when their prompt was refused", () =>
      story(
        ...updateStarts,
        Story.call(codex.startTurn, { threadId: pr }),
        refuse(codex),
        Story.when(Thread.send(pr, "Fix the page")),
        Story.call(codex.startTurn, { threadId: pr }),
        refuse(codex),
        Story.when(Thread.switchProvider(pr, claudeModel)),
        Story.when(Thread.send(pr, "Take over")),
        Story.call(codex.unloadThread, { threadId: pr }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          pr,
          toldOnce("Checks failed", "Checks failed[\\s\\S]*Fix the page", "Take over"),
          {
            provider: claude,
          },
        ),
        Story.emit(Provider.turnCompleted(pr)),
        Story.when(Thread.send(pr, "And now?")),
        Story.turnStarts(pr, "And now?", { provider: claude }),
      ),
    );
  });
});
