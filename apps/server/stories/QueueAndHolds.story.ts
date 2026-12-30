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

  it.effect("[#31290] starts each queued message in the permission mode it was sent with", () => {
    const story = Story.make({ name: "queue-send-time-modes" });
    const t1 = Thread.ref("queue-send-time-modes");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.setRuntimeMode(t1, "approval-required")),
      Story.when(Thread.queue(t1, "supervised")),
      Story.when(Thread.setRuntimeMode(t1, "full-access")),
      Story.when(Thread.queue(t1, "unsupervised")),

      Story.emit(Provider.turnCompleted(t1)),
      Story.call(Provider.startTurn, {
        threadId: t1,
        text: "supervised",
        runtimeMode: "approval-required",
      }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.call(Provider.startTurn, {
        threadId: t1,
        text: "unsupervised",
        runtimeMode: "full-access",
      }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
    );
  });

  it.effect("[#31290] Resume runs a stopped turn in the thread's current permission mode", () => {
    const story = Story.make({ name: "queue-manual-resume-mode" });
    const t1 = Thread.ref("manual-resume-mode");
    const resumesIn = (runtimeMode: "full-access" | "approval-required") => [
      Story.emit(Provider.turnInterrupted(t1, { promptDropped: true })),
      Story.when(Thread.setRuntimeMode(t1, runtimeMode)),
      Story.when(Thread.continue(t1, { runtimeMode })),
      Story.turnStarts(t1, undefined, { runtimeMode }),
    ];
    return story(
      Story.when(Thread.create(t1, { runtimeMode: "approval-required" })),
      Story.when(Thread.send(t1, "active")),
      Story.turnStarts(t1, "active", { runtimeMode: "approval-required" }),
      ...resumesIn("full-access").flat(),
      ...resumesIn("approval-required").flat(),
    );
  });

  describe("[#31290] a message never runs above the permission mode it was sent with", () => {
    const supervised = { runtimeMode: "approval-required" } as const;
    const story = Story.make({ name: "queue-mode-routes", continueThreadsAfterServerUpdate: true });

    it.effect("when another client raises the thread while its attachments upload", () => {
      const t1 = Thread.ref("mode-upload-race");
      return story(
        Story.runningTurn(t1, "active"),
        // A saves Supervised and uploads; meanwhile another client saves Full access and sends B.
        Story.when(Thread.setRuntimeMode(t1, "approval-required")),
        Story.when(Thread.setRuntimeMode(t1, "full-access")),
        Story.when(Thread.queue(t1, "B", { runtimeMode: "full-access" })),
        Story.when(Thread.queue(t1, "A", supervised)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "B", { runtimeMode: "full-access" }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "A", supervised),
        // The same race on an idle thread.
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.send(t1, "idle", supervised)),
        Story.turnStarts(t1, "idle", supervised),
      );
    });

    it.effect("through an edit, Stop and resume, nor above a mode lowered since", () => {
      const t1 = Thread.ref("mode-stop-resume");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "unsupervised")),
        Story.when(Thread.setRuntimeMode(t1, "approval-required")),
        Story.when(Thread.queue(t1, "draft")),
        Story.when(Thread.editQueued(t1, 1, { text: "edited" })),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.when(Thread.resumeQueue(t1)),
        Story.turnStarts(t1, "unsupervised", supervised),
        Story.when(Thread.setRuntimeMode(t1, "full-access")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "edited", supervised),
      );
    });

    // Another client can raise the thread between a client's save and its command, so the command
    // carries the picked mode too.
    it.effect("when an edit picks a stricter mode, which a later edit cannot raise", () => {
      const t1 = Thread.ref("mode-edit");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "draft")),
        Story.when(Thread.editQueued(t1, 0, { text: "stricter", ...supervised })),
        Story.when(Thread.editQueued(t1, 0, { text: "final", runtimeMode: "full-access" })),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "final", supervised),
      );
    });

    it.effect("when Send now picks a stricter mode", () => {
      const t1 = Thread.ref("mode-send-now");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "first"), Thread.queue(t1, "second")),
        // It cannot steer the Full access turn, so it moves first instead.
        Story.when(Thread.promoteQueued(t1, 1, supervised)),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.when(Thread.startQueued(t1, 1, supervised)),
        Story.turnStarts(t1, "first", supervised),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "second", supervised),
      );
    });

    it.effect("when an answer that starts a turn picks a stricter mode", () => {
      const t1 = Thread.ref("mode-answer");
      return story(
        Story.runningTurn(t1, "active"),
        Story.emit(
          Provider.userInputRequest(t1, {
            id: "question",
            responseMode: "message",
            questions: [{ id: "q", header: "Confirm", question: "Continue?", options: [] }],
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.respond(t1, "question", { answers: { q: "Yes" }, ...supervised })),
        Story.turnStarts(t1, /Yes/, supervised),
      );
    });

    it.effect("when Resume was pressed in a stricter mode than the thread has now", () => {
      const t1 = Thread.ref("mode-resume-raised");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "waiting")),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.when(Thread.resumeQueue(t1, supervised)),
        Story.rejected("OrchestratorDispatchError", /permission mode was raised/),
        Story.runs(t1, ["interrupted", "queued:held"]),
      );
    });

    it.effect("by steering a turn that runs above it", () => {
      const t1 = Thread.ref("mode-steer");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.steer(t1, "steer", supervised)),
        Story.when(Thread.queue(t1, "send now", supervised)),
        Story.runs(t1, ["running", "queued", "queued"]),
        // Send now moves it first instead.
        Story.when(Thread.promoteQueued(t1, 1)),
        Story.runs(t1, ["running", "queued", "queued"]),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "send now", supervised),
        // A turn in its own mode takes it.
        Story.when(Thread.promoteQueued(t1, 0)),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.succeed(Provider.steerTurn),
      );
    });

    it.effect("by steering a turn that runs above the thread's lowered mode", () => {
      const t1 = Thread.ref("mode-steer-lowered");
      const unsupervised = { runtimeMode: "full-access" } as const;
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.setRuntimeMode(t1, "approval-required")),
        Story.when(Thread.steer(t1, "steer", unsupervised)),
        Story.when(Thread.queue(t1, "send now", unsupervised)),
        Story.when(Thread.promoteQueued(t1, 1)),
        Story.runs(t1, ["running", "queued", "queued"]),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "send now", supervised),
      );
    });

    it.effect("by joining the first prompt of a turn that starts above it", () => {
      const starting = Story.make({
        name: "queue-mode-starting",
        providers: { codex: { driver: "codex", scriptOpenSession: true } },
      });
      const t1 = Thread.ref("mode-steer-starting");
      return starting(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        Story.call(Provider.openSession, { threadId: t1 }),
        // The start already took Full access, so lowering the thread now does not lower it.
        Story.when(Thread.setRuntimeMode(t1, "approval-required")),
        Story.when(Thread.steer(t1, "early steer", { runtimeMode: "full-access" })),
        Story.succeed(Provider.openSession),
        Story.turnStarts(t1, "first", { runtimeMode: "full-access" }),
        Story.runs(t1, ["running", "queued"]),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "early steer", supervised),
      );
    });

    it.effect("when its steer misses the turn after the thread is raised", () => {
      const t1 = Thread.ref("mode-steer-missed");
      return story(
        Story.when(Thread.create(t1, supervised)),
        Story.when(Thread.send(t1, "active")),
        Story.turnStarts(t1, "active", supervised),
        Story.when(Thread.steer(t1, "late", supervised)),
        Story.call(Provider.steerTurn, { threadId: t1, text: "late" }),
        Story.when(Thread.setRuntimeMode(t1, "full-access")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
        Story.turnStarts(t1, "late", supervised),
      );
    });

    it.effect("by riding into a restarted turn that runs above it", () => {
      const receipts = Story.make({
        name: "queue-mode-carried-steer",
        providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
      });
      const t1 = Thread.ref("mode-carried-steer");
      return receipts(
        Story.when(Thread.create(t1, supervised)),
        Story.when(Thread.send(t1, "active")),
        Story.turnStarts(t1, "active", supervised),
        Story.when(Thread.steer(t1, "unread", supervised)),
        Story.call(Provider.steerTurn, { threadId: t1, text: "unread" }),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.setRuntimeMode(t1, "full-access")),
        Story.when(Thread.restart(t1, "replacement", { runtimeMode: "full-access" })),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "replacement", { runtimeMode: "full-access" }),
        Story.when(Thread.restart(t1, "again", { runtimeMode: "full-access" })),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "again", { runtimeMode: "full-access" }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "unread", supervised),
      );
    });

    it.effect.each(["declined", "restart"] as const)(
      "nor outside plan mode when its promotion ends in a %s",
      (outcome) => {
        const plan = { interactionMode: "plan" } as const;
        const planStory = Story.make({
          name: `queue-mode-plan-${outcome}`,
          providers: {
            codex: {
              driver: "codex",
              capabilities: {
                turns: {
                  supportsActiveSteering: outcome === "declined",
                  supportsSteeringByInterruptRestart: true,
                },
              },
            },
          },
        });
        const t1 = Thread.ref(`mode-plan-${outcome}`);
        return planStory(
          Story.when(Thread.create(t1, plan)),
          Story.when(Thread.send(t1, "active")),
          Story.turnStarts(t1, "active", plan),
          Story.when(Thread.queue(t1, "promoted"), Thread.queue(t1, "newer")),
          Story.when(Thread.setInteractionMode(t1, "default")),
          Story.when(Thread.promoteQueued(t1, 0)),
          ...(outcome === "declined"
            ? [
                Story.call(Provider.steerTurn, { threadId: t1, text: "promoted" }),
                Story.fail(Provider.steerTurn, Provider.steerDeclined()),
                Story.emit(Provider.turnCompleted(t1)),
              ]
            : Story.turnInterrupts(t1)),
          Story.turnStarts(t1, "promoted", plan),
        );
      },
    );

    it.effect("when a restart continues its turn after the thread is raised", () => {
      const t1 = Thread.ref("mode-restart");
      return story(
        Story.when(Thread.create(t1, supervised)),
        Story.when(Thread.send(t1, "active")),
        Story.turnStarts(t1, "active", supervised),
        Story.when(Thread.setRuntimeMode(t1, "full-access")),
        Story.reconcile("startup"),
        Story.turnStarts(t1, undefined, supervised),
      );
    });
  });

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
});
