import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RuntimeRequestId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { UNANSWERED_QUESTION } from "../src/orchestration-v2/questionRelease.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const altModel = { instanceId: ProviderInstanceId.make("codex_alt"), model: "gpt-5.5" };
const claudeModel = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };

describe("Spec: Queue and Holds", () => {
  it.effect("an open question stops holding the queue and takes its answer later", () => {
    const story = Story.make({ name: "queue-question" });
    const t1 = Thread.ref("queue-question");
    const question = (id: string, text: string) => ({
      id,
      header: id,
      question: text,
      options: [{ label: "Yes", description: "Agree" }],
    });
    const requestIs = (id: string, status: string, capability: string) =>
      Story.projection(t1, (p) => {
        const request = p.runtimeRequests.find((candidate) => candidate.id === id);
        assert.equal(request?.status, status);
        assert.equal(request?.responseCapability.type, capability);
      });
    const releases = (id: string) => [
      Story.call(Provider.respondToRuntimeRequest, {
        threadId: t1,
        requestId: RuntimeRequestId.make(id),
        feedback: UNANSWERED_QUESTION,
        decision: undefined,
        answers: undefined,
      }),
      Story.succeed(Provider.respondToRuntimeRequest),
      requestIs(id, "pending", "message"),
    ];
    return story(
      Story.runningTurn(t1, "ask the user"),
      Story.emit(
        Provider.userInputRequest(t1, {
          id: "q-first",
          questions: [question("db", "Use Postgres?"), question("ship", "Ship it?")],
        }),
      ),
      requestIs("q-first", "pending", "live"),
      Story.when(Thread.queue(t1, "worker one", { createdBy: "agent", creationSource: "mcp" })),
      ...releases("q-first"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /worker one/),

      // A question that opens over a waiting message is released too. An approval is not.
      Story.when(Thread.queue(t1, "worker two", { createdBy: "agent", creationSource: "mcp" })),
      Story.emit(Provider.approvalRequest(t1, { id: "approval" })),
      Story.emit(
        Provider.userInputRequest(t1, { id: "q-second", questions: [question("ok", "OK?")] }),
      ),
      ...releases("q-second"),
      requestIs("approval", "pending", "live"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /worker two/),
      Story.emit(Provider.turnCompleted(t1)),
      requestIs("q-first", "pending", "message"),

      Story.when(Thread.respond(t1, "q-first", { answers: { db: "No", ship: "Yes" } })),
      Story.turnStarts(t1, /Use Postgres\?\s+No\s+Ship it\?\s+Yes/),
      Story.emit(Provider.turnCompleted(t1)),
      requestIs("q-first", "resolved", "message"),
      Story.runs(t1, ["completed", "completed", "completed", "completed"]),

      // A person's own follow-up runs after their answer, so the question keeps waiting for it.
      Story.when(Thread.send(t1, "add a database")),
      Story.turnStarts(t1, /add a database/),
      Story.when(Thread.queue(t1, "worker three", { createdBy: "agent", creationSource: "mcp" })),
      Story.when(Thread.queue(t1, "then commit")),
      Story.emit(
        Provider.userInputRequest(t1, { id: "q-third", questions: [question("db", "Postgres?")] }),
      ),
      requestIs("q-third", "pending", "live"),
    );
  });

  it.effect("a delegated result queues behind an open question and releases it", () => {
    const story = Story.make({ name: "queue-question-result" });
    const parent = Thread.ref("queue-result-parent");
    const child = Thread.ref("queue-result-child");
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child })),
      Story.turnStarts(child),
      Story.emit(
        Provider.userInputRequest(parent, {
          id: "q-parent",
          questions: [{ id: "ship", header: "ship", question: "Ship it?", options: [] }],
        }),
      ),
      Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.respondToRuntimeRequest, {
        threadId: parent,
        requestId: RuntimeRequestId.make("q-parent"),
        feedback: UNANSWERED_QUESTION,
      }),
      Story.succeed(Provider.respondToRuntimeRequest),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, /DIFF_REVIEWED/),
      Story.projection(parent, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "pending");
        assert.equal(p.runtimeRequests[0]?.responseCapability.type, "message");
      }),
    );
  });

  it.effect.each(["local", "linked environment"] as const)(
    "a %s delegated task's question keeps its turn while messages queue behind it",
    (origin) => {
      const story = Story.make({ name: "queue-question-task" });
      const parent = Thread.ref("queue-question-parent");
      const child = Thread.ref("queue-question-child");
      const ask = (id: string) =>
        Provider.userInputRequest(child, {
          id,
          questions: [{ id: "db", header: "db", question: "Use Postgres?", options: [] }],
        });
      const staysLive = Story.projection(child, (p) => {
        assert.isNotEmpty(p.runtimeRequests);
        for (const request of p.runtimeRequests) {
          assert.equal(request.responseCapability.type, "live");
        }
        assert.equal(p.runs[0]?.status, "running");
      });
      // Released, the task would settle with the reply to the queued message as its result.
      return story(
        ...(origin === "local"
          ? [
              Story.runningTurn(parent, "delegate the schema"),
              Story.when(Thread.delegate(parent, "design the schema", { as: child })),
              Story.turnStarts(child),
            ]
          : [
              Story.when(
                Thread.create(child, {
                  delegatedFrom: {
                    environmentId: EnvironmentId.make("environment:linked"),
                    threadId: parent,
                    title: "Coordinator",
                  },
                }),
              ),
              Story.when(Thread.send(child, "design the schema")),
              Story.turnStarts(child),
            ]),
        Story.emit(ask("q-task")),
        Story.when(
          Thread.queue(child, "worker one", { createdBy: "agent", creationSource: "mcp" }),
        ),
        staysLive,
        Story.emit(ask("q-task-second")),
        staysLive,
      );
    },
  );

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
});
