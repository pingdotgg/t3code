import { assert, it, describe } from "@effect/vitest";
import { EventId, MessageId, NodeId, PlanId, ProviderThreadId, RunAttemptId, RunId, RuntimeRequestId, TurnItemId, ProjectId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { OrchestrationV2TurnItem, OrchestrationV2Run, OrchestrationV2RunAttempt, OrchestrationV2ThreadHistoryPage, OrchestrationV2DomainEvent } from "@t2code/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { EventId, MessageId, PlanId, RunId, RuntimeRequestId, TurnItemId, type OrchestrationV2TurnItem, type OrchestrationV2Run, type OrchestrationV2ThreadHistoryPage, ProjectId, ProviderDriverKind, ProviderInstanceId, ThreadId, type OrchestrationV2DomainEvent } from "@t2code/contracts";
import { searchableMessageSegments } from "@t2code/shared/threadFindText";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";

import { extractedTextPath } from "../attachmentPaths.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as EventStore from "./EventStore.ts";
import { encodeThreadHistoryCursor, OLDER_THREAD_HISTORY_PAGE_POLICY, selectHistoryPageFromCursor, THREAD_HISTORY_PAGE_POLICY } from "./threadHistoryPaging.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

vi.mock("@t2code/shared/threadFindText", { spy: true });

const layerTest = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: { readonly archivedAt?: DateTime.Utc; readonly deletedAt?: DateTime.Utc } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: overrides.archivedAt ?? null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: overrides.deletedAt ?? null,
  },
});

const threadId = ThreadId.make("thread:find");
const projectId = ProjectId.make("project:find");
const runId = RunId.make("run:find");

function item(
  id: string,
  ordinal: number,
  text: string,
  kind: "user_message" | "assistant_message" | "proposed_plan" = "assistant_message",
  owner = threadId,
): Extract<
  OrchestrationV2TurnItem,
  { type: "user_message" | "assistant_message" | "proposed_plan" }
> {
  const base = {
    id: TurnItemId.make(id),
    threadId: owner,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at(100 - ordinal),
    completedAt: at(100 - ordinal),
    updatedAt: at(1),
  };
  if (kind === "proposed_plan")
    return { ...base, type: kind, planId: PlanId.make(id), markdown: text, streaming: false };
  if (kind === "user_message")
    return {
      ...base,
      type: kind,
      messageId: MessageId.make(id),
      text,
      inputIntent: "turn_start",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    };
  return { ...base, type: kind, messageId: MessageId.make(id), text, streaming: false };
}

function run(
  owner = threadId,
  id = runId,
  ordinal = 1,
  status: OrchestrationV2Run["status"] = "completed",
): Extract<OrchestrationV2DomainEvent, { type: "run.created" }> {
  return {
    id: EventId.make(`run:${owner}:${id}:${status}`),
    threadId: owner,
    occurredAt: at(1),
    type: "run.created",
    payload: {
      id,
      threadId: owner,
      ordinal,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-6" },
      providerThreadId: null,
      userMessageId: MessageId.make("prompt"),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: at(1),
      startedAt: at(1),
      completedAt: at(2),
      checkpointId: null,
      contextHandoffId: null,
    },
  };
}

const commit = Effect.fn("ThreadFindTest.commit")(function* (
  events: readonly OrchestrationV2DomainEvent[],
) {
  const store = yield* EventStore.EventStoreV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.append({ events });
  yield* Effect.forEach(events, projection.apply, { discard: true });
});
const putItems = (items: readonly OrchestrationV2TurnItem[], version = "initial") =>
  commit(
    items.map((payload) => ({
      id: EventId.make(`${payload.threadId}:${payload.id}:${version}`),
      threadId: payload.threadId,
      occurredAt: at(1),
      type: "turn-item.updated" as const,
      payload,
    })),
  );
const setup = Effect.gen(function* () {
  yield* createProject(projectId);
  yield* commit([thread(threadId, projectId), run()]);
  return yield* ProjectionStore.ProjectionStoreV2;
});

const sourceId = ThreadId.make("thread:find-source");
const sourceRuns = ["completed", "held", "started", "steered", "stopped"] as const;
type SourceRun = (typeof sourceRuns)[number];
const sourceRunId = (name: SourceRun) => RunId.make(`run:source:${name}`);
const sourceRun = (name: SourceRun, status: OrchestrationV2Run["status"]) => {
  const event = run(sourceId, sourceRunId(name), sourceRuns.indexOf(name) + 1, status);
  return name === "held" ? { ...event, payload: { ...event.payload, startedAt: null } } : event;
};
const sourceItem = (name: SourceRun, part: string, ordinal: number) => ({
  ...item(`${name}:${part}`, ordinal, "needle", "assistant_message", sourceId),
  runId: sourceRunId(name),
});

/** A fork of a thread whose runs were held, cancelled, steered and stopped. */
const seedForkedHistory = Effect.gen(function* () {
  const attempt = (
    name: SourceRun,
    status: OrchestrationV2RunAttempt["status"],
  ): OrchestrationV2DomainEvent => ({
    id: EventId.make(`attempt:${name}`),
    threadId: sourceId,
    occurredAt: at(1),
    type: "run-attempt.created",
    payload: {
      id: RunAttemptId.make(`attempt:${name}`),
      runId: sourceRunId(name),
      attemptOrdinal: 1,
      rootNodeId: NodeId.make(`node:${name}`),
      providerInstanceId,
      providerThreadId: ProviderThreadId.make("provider-thread:find-source"),
      providerTurnId: null,
      reason: "initial",
      status,
      startedAt: at(1),
      completedAt: at(2),
    },
  });
  yield* commit([
    thread(sourceId, projectId),
    sourceRun("completed", "completed"),
    sourceRun("held", "cancelled"),
    sourceRun("started", "cancelled"),
    sourceRun("steered", "completed"),
    sourceRun("stopped", "completed"),
    attempt("held", "cancelled"),
    attempt("started", "cancelled"),
    attempt("steered", "superseded"),
    attempt("stopped", "superseded"),
  ]);
  const interrupt = (name: SourceRun, part: string, ordinal: number) => ({
    ...sourceItem(name, part, ordinal),
    nodeId: NodeId.make(`node:${name}`),
    message: "Stopped",
  });
  yield* putItems([
    ...sourceRuns.map((name, index): OrchestrationV2TurnItem => {
      const prompt = item(`${name}:prompt`, index * 10 + 1, "needle", "user_message", sourceId);
      return prompt.type === "user_message"
        ? { ...prompt, runId: sourceRunId(name), inputIntent: "queued_turn" }
        : prompt;
    }),
    { ...interrupt("steered", "result", 32), type: "run_interrupt_result" },
    { ...interrupt("stopped", "request", 42), type: "run_interrupt_request" },
    { ...interrupt("stopped", "result", 43), type: "run_interrupt_result" },
  ]);
  const fork = thread(threadId, projectId);
  if (fork.type !== "thread.created") return;
  yield* commit([
    {
      ...fork,
      id: EventId.make("find:fork"),
      type: "thread.metadata-updated",
      payload: {
        ...fork.payload,
        forkedFrom: { type: "run", threadId: sourceId, runId: sourceRunId("stopped") },
      },
    },
  ]);
  yield* putItems([item("local", 1, "needle")]);
});

const tracePayloadLoads = () => {
  let batches = 0;
  const tracer = Tracer.make({
    span(options) {
      if (options.name === "ThreadFind.load") batches++;
      return new Tracer.NativeSpan(options);
    },
  });
  return { tracer, batches: () => batches };
};

describe("V2 thread find", () => {
  it.effect.each(["rendered text", "source text"] as const)(
    "does not retain rendered snapshots over the %s budget",
    (limit) =>
      Effect.gen(function* () {
        const projection = yield* setup;
        yield* putItems(
          Array.from({ length: 65 }, (_, i) =>
            item(
              `message:${i}`,
              i,
              limit === "rendered text"
                ? "needle ".repeat(2500)
                : `needle ![image](data:image/png;base64,${"a".repeat(35000)})`,
            ),
          ),
        );
        const loads = tracePayloadLoads();
        const first = yield* projection
          .searchThread({ threadId, query: "needle" })
          .pipe(Effect.withTracer(loads.tracer));
        const initialBatches = loads.batches();
        const second = yield* projection
          .searchThread({ threadId, query: "need" })
          .pipe(Effect.withTracer(loads.tracer));
        assert.equal(second.totalMatches, first.totalMatches);
        assert.equal(loads.batches(), initialBatches * 2);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finishes one snapshot while later searches include newly inserted matches", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("selected", 1, "snapshot needle"),
        item("last", 2, "snapshot last needle"),
      ]);
      yield* projection.searchThread({ threadId, query: "snapshot" });
      const frames = yield* projection.searchThreadStream({ threadId, query: "needle" }).pipe(
        Stream.tap((frame) =>
          frame.complete === false
            ? putItems([item("inserted", 0, "snapshot inserted needle")], "during-search")
            : Effect.void,
        ),
        Stream.runCollect,
      );
      assert.equal(frames.length, 2);
      assert.equal(frames[1]!.totalMatches, 2);
      assert.deepEqual(frames[1]!.match, frames[0]!.match);
      const updated = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "selected", occurrence: 0 },
      });
      assert.equal(updated.totalMatches, 3);
      assert.equal(updated.activeIndex, 1);
      assert.equal(updated.match?.entryId, "selected");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("returns bounded navigation counts around the selection, including wraparound", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems(
        Array.from({ length: 30 }, (_, i) =>
          item(`message:${i}`, i, "needle ".repeat((i % 3) + 1)),
        ),
      );
      const current = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "message:14", occurrence: 1 },
      });
      assert.equal(current.totalMatches, 60);
      assert.equal(current.activeIndex, 28);
      assert.equal(current.navigation?.length, 17);
      assert.deepEqual(
        current.navigation?.map((entry) => entry.entryId),
        Array.from({ length: 17 }, (_, i) => `message:${i + 6}`),
      );
      assert.deepEqual(
        current.navigation?.find((entry) => entry.entryId === "message:14"),
        {
          entryId: "message:14",
          runId,
          startIndex: 27,
          count: 3,
        },
      );
      const first = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(first.navigation?.length, 17);
      assert.include(first.navigation?.map((entry) => entry.entryId) ?? [], "message:29");
      const empty = yield* projection.searchThread({ threadId, query: "absent" });
      assert.deepEqual(empty.navigation, []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps navigation compact for a message with thousands of occurrences", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("many", 1, "needle ".repeat(5000))]);
      const result = yield* projection.searchThread({ threadId, query: "needle", index: 2000 });
      assert.equal(result.totalMatches, 5000);
      assert.equal(result.match?.occurrence, 2000);
      assert.deepEqual(result.navigation, [{ entryId: "many", runId, startIndex: 0, count: 5000 }]);
      assert.isBelow(JSON.stringify(result).length, 500);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cycles relative to the current match when new matches are inserted", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("first", 10, "needle"),
        item("current", 20, "needle"),
        item("last", 30, "needle"),
      ]);
      const initial = yield* projection.searchThread({ threadId, query: "needle", index: 1 });
      assert.equal(initial.match?.entryId, "current");
      yield* putItems([
        item("new-before", 15, "needle"),
        item("new-after", 25, "needle"),
        item("new-last", 40, "needle"),
      ]);
      const start = { entryId: "current", occurrence: 0 };
      const refreshed = yield* projection.searchThread({ threadId, query: "needle", start });
      assert.equal(refreshed.totalMatches, 6);
      assert.equal(refreshed.activeIndex, 2);
      assert.equal(refreshed.match?.entryId, "current");
      const next = yield* projection.searchThread({ threadId, query: "needle", start, offset: 1 });
      assert.equal(next.match?.entryId, "new-after");
      const previous = yield* projection.searchThread({
        threadId,
        query: "needle",
        start,
        offset: -1,
      });
      assert.equal(previous.match?.entryId, "new-before");
      const end = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "last", occurrence: 0 },
        offset: 1,
      });
      assert.equal(end.match?.entryId, "new-last");
      const wrapped = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "new-last", occurrence: 0 },
        offset: 1,
      });
      assert.equal(wrapped.match?.entryId, "first");
      const backwards = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "first", occurrence: 0 },
        offset: -1,
      });
      assert.equal(backwards.match?.entryId, "new-last");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches visible rendered messages, visuals and plans in canonical item order", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const chart = Effect.fn("test.chart")(function* (id: string, ordinal: number, text?: string) {
        const attachmentId = createAttachmentId(threadId, "html")!;
        const path = `${config.attachmentsDir}/${attachmentId}.html`;
        yield* fs.writeFileString(path, "<script>hidden.example</script>Check the build");
        if (text) yield* fs.writeFileString(extractedTextPath(path), text);
        return {
          ...item(id, ordinal, ""),
          type: "dynamic_tool" as const,
          toolName: "mcp__t3-code__html_render",
          input: { html: "hidden.example" },
          output: { htmlRender: { attachmentId, title: "Report", height: 140 } },
        };
      });
      yield* putItems([
        item("user", 1, "Check **the build**", "user_message"),
        yield* chart("chart", 2, "Check the build. Check the build."),
        yield* chart("older", 3),
        item("assistant", 4, "check the build twice: check the build"),
        item("plan-item", 5, "# Check the build\nShip it", "proposed_plan"),
        item("url", 6, "[documentation](https://hidden.example/needle)"),
      ]);
      const matches = [];
      for (let index = 0; index < 5; index++) {
        const result = yield* projection.searchThread({
          threadId,
          query: "CHECK THE BUILD",
          index,
        });
        assert.equal(result.totalMatches, 5);
        matches.push(result.match);
      }
      assert.deepEqual(matches, [
        { entryId: "user", runId, occurrence: 0 },
        { entryId: "chart", runId, occurrence: 0 },
        { entryId: "assistant", runId, occurrence: 0 },
        { entryId: "assistant", runId, occurrence: 1 },
        { entryId: "plan-item", runId, occurrence: 0 },
      ]);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "hidden.example" })).totalMatches,
        0,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "check", index: 99 })).activeIndex,
        4,
      );
    }).pipe(
      Effect.provide(
        layerTest.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-find-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("finds the question and same-run answer shown in an answered question card", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const card: OrchestrationV2TurnItem = {
        ...item("question", 1, ""),
        type: "user_input_request",
        requestId: RuntimeRequestId.make("question"),
        questions: [
          {
            id: "q",
            header: "Pick",
            question: "Which zorblatt should I use?",
            options: [{ label: "Alpha", description: "Use alpha." }],
          },
        ],
        questionAnswer: {
          requestId: "question",
          answers: { q: "quixmorn please" },
          attachmentsByQuestionId: {},
          questionTextById: { q: "Which zorblatt should I use?" },
        },
      };
      yield* putItems([
        card,
        item("async-answer:question", 2, "quixmorn please", "user_message"),
        item("reply", 3, "Done."),
      ]);
      for (const query of ["zorblatt", "quixmorn"])
        assert.equal((yield* projection.searchThread({ threadId, query })).totalMatches, 1, query);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("skips the question an older answered card without question text does not show", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const card: OrchestrationV2TurnItem = {
        ...item("question", 1, ""),
        type: "user_input_request",
        requestId: RuntimeRequestId.make("question"),
        questions: [
          {
            id: "q",
            header: "Pick",
            question: "Which zorblatt should I use?",
            options: [{ label: "Alpha", description: "Use alpha." }],
          },
        ],
        questionAnswer: {
          requestId: "question",
          answers: { q: "quixmorn please" },
          attachmentsByQuestionId: {},
        },
      };
      yield* putItems([card]);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "zorblatt" })).totalMatches,
        0,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "quixmorn" })).totalMatches,
        1,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts the None selected label an answered card shows for an empty choice", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const card: OrchestrationV2TurnItem = {
        ...item("question", 1, ""),
        type: "user_input_request",
        requestId: RuntimeRequestId.make("question"),
        questions: [
          {
            id: "q",
            header: "Extras",
            question: "Which extras should I add?",
            options: [{ label: "Lint", description: "Add lint." }],
            multiSelect: true,
          },
        ],
        questionAnswer: {
          requestId: "question",
          answers: { q: [] },
          attachmentsByQuestionId: {},
          questionTextById: { q: "Which extras should I add?" },
        },
      };
      yield* putItems([card, item("status", 2, "Status so far: None selected.")]);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "None selected" })).totalMatches,
        2,
      );
      const translated = { threadId, noneSelectedLabel: "Nichts ausgewählt" };
      for (const [query, total] of [
        ["None selected", 1],
        ["Nichts ausgewählt", 1],
      ] as const)
        assert.equal(
          (yield* projection.searchThread({ ...translated, query })).totalMatches,
          total,
          query,
        );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("skips an answered Claude resume prompt its run's compaction replaced", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const question =
        "This session is 2h 5m old and uses 250,000 tokens. Compact it before continuing?";
      const prompt: OrchestrationV2TurnItem = {
        ...item("resume", 1, ""),
        type: "user_input_request",
        requestId: RuntimeRequestId.make("resume"),
        questions: [{ id: "q", header: "Compact", question, options: [] }],
        questionAnswer: {
          requestId: "resume",
          answers: { q: "Compact and continue" },
          attachmentsByQuestionId: {},
          questionTextById: { q: question },
        },
      };
      const compaction: OrchestrationV2TurnItem = {
        ...item("compaction", 2, ""),
        type: "compaction",
        driver: ProviderDriverKind.make("claudeAgent"),
      };
      yield* putItems([prompt, compaction, item("reply", 3, "Done.")]);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "Compact it before continuing" }))
          .totalMatches,
        0,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["", "\n", "\t\u00a0"])("skips a blank reply with a render (%j)", (text) =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const shownRunId = RunId.make("run:shown");
      yield* commit([run(threadId, shownRunId, 2)]);
      yield* putItems([
        {
          ...item("render", 0, ""),
          type: "dynamic_tool",
          toolName: "html_render",
          input: {},
          output: { htmlRender: { attachmentId: "visual", title: "Result", height: 120 } },
        },
        item("hidden", 1, text),
        { ...item("shown", 2, text), runId: shownRunId },
      ]);
      const result = yield* projection.searchThread({ threadId, query: "empty" });
      assert.equal(result.totalMatches, 1);
      assert.equal(result.match?.entryId, "shown");
      const changed = yield* projection.searchThread({ threadId, query: "response" });
      assert.equal(changed.totalMatches, 1);
      assert.equal(changed.match?.entryId, "shown");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches displayed skill labels and invalidates parsed text when labels change", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("skill", 1, "Use $test-t2-app now")]);
      const input = {
        threadId,
        query: "T2 App Testing",
        skills: [{ name: "test-t2-app", displayName: "T2 App Testing" }],
      };
      assert.equal((yield* projection.searchThread(input)).totalMatches, 1);
      assert.equal((yield* projection.searchThread({ ...input, skills: [] })).totalMatches, 0);
      yield* putItems(
        [item("skill-plan", 2, "# Verify\nUse $test-t2-app now", "proposed_plan")],
        "plan",
      );
      assert.equal((yield* projection.searchThread(input)).totalMatches, 1);
      assert.equal(
        (yield* projection.searchThread({ ...input, query: "$test-t2-app" })).totalMatches,
        1,
      );
      assert.equal((yield* projection.searchThread({ ...input, query: "App" })).totalMatches, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches only the picture file chips visible in the viewer's theme", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item(
          "picture",
          1,
          '<picture><source media="(prefers-color-scheme: dark)" srcset="/workspace/repo/notes.ts#L42-L64"><img src="/workspace/repo/screenshot.png" alt="notes"></picture>',
        ),
        item(
          "fallback",
          2,
          '<picture><source media="(prefers-color-scheme: dark)" srcset="/workspace/repo/dark.png"><img src="/workspace/repo/fallback.ts#L42-L64" alt="notes"></picture>',
        ),
      ]);
      const dark = { threadId, query: "L42–64", theme: "dark" } as const;
      const light = { ...dark, theme: "light" } as const;
      const darkResult = yield* projection.searchThread(dark);
      assert.equal(darkResult.totalMatches, 1);
      assert.equal(darkResult.match?.entryId, "picture");
      assert.equal(
        (yield* projection.searchThread({ ...light, query: "notes.ts" })).totalMatches,
        0,
      );
      const lightResult = yield* projection.searchThread(light);
      assert.equal(lightResult.totalMatches, 1);
      assert.equal(lightResult.match?.entryId, "fallback");
      assert.equal((yield* projection.searchThread(dark)).match?.entryId, "picture");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refreshes file labels when the project cwd changes without a thread event", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* putItems([
        item(
          "paths",
          1,
          "[src/main.ts](src/main.ts) [/elsewhere/src/main.ts](/elsewhere/src/main.ts)",
        ),
      ]);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "project:find/src" })).totalMatches,
        1,
      );
      yield* sql`UPDATE projection_projects SET workspace_root = '/elsewhere'
        WHERE project_id = ${projectId}`;
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "project:find" })).totalMatches,
        0,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "main.ts" })).totalMatches,
        2,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("never mixes message versions when the searched thread changes during a scan", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const items = Array.from({ length: 260 }, (_, i) => item(`message:${i}`, i, "needle"));
      yield* putItems(items);
      const updated = items.map((item) =>
        item.type === "assistant_message" ? { ...item, text: "needle needle" } : item,
      );
      const [during] = yield* Effect.all(
        [
          projection.searchThread({ threadId, query: "needle" }),
          sql.withTransaction(putItems(updated, "concurrent")),
        ],
        { concurrency: "unbounded" },
      );
      assert.include([260, 520], during.totalMatches);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "needle" })).totalMatches,
        520,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("starts at the reading position and wraps when no later match exists", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("first", 1, "needle"),
        item("reading", 2, "needle above, needle below"),
        item("between", 3, "nothing"),
        item("last", 4, "needle"),
        item("end", 5, "nothing"),
      ]);
      const from = (entryId: string, occurrence = 0) =>
        projection.searchThread({ threadId, query: "needle", start: { entryId, occurrence } });
      assert.equal((yield* from("reading")).activeIndex, 1);
      const below = yield* from("reading", 1);
      assert.equal(below.activeIndex, 2);
      assert.equal(below.match?.occurrence, 1);
      assert.equal((yield* from("between")).match?.entryId, "last");
      assert.equal((yield* from("reading", 2)).activeIndex, 3);
      assert.equal((yield* from("end")).match?.entryId, "first");
      assert.equal((yield* from("missing")).activeIndex, 0);
      const explicit = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "last", occurrence: 0 },
        index: 1,
      });
      assert.equal(explicit.match?.entryId, "reading");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("starts at the hit a search snippet shows, not the entry's first", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("cafe", 1, "We offer décafé, then café with dessert."),
        item(
          "auth",
          2,
          "Check the authentication middleware in `apps/userauth/login.ts`\n\nbefore we touch **anything** else in the auth flow.",
        ),
      ]);
      const near = (entryId: string, query: string, before: string, after: string) =>
        projection.searchThread({
          threadId,
          query,
          start: { entryId, occurrence: 0, near: { before, after } },
        });
      const cafe = () => near("cafe", "café", "We offer décafé, then ", " with dessert.");
      assert.deepEqual((yield* cafe()).match, { entryId: "cafe", runId, occurrence: 1 });
      // A completed scan of the same query keeps counts only, and still finds the hit.
      assert.equal((yield* cafe()).match?.occurrence, 1);
      // The snippet drops markdown marks and collapses whitespace; the render shows the path as a label.
      const auth = yield* near("auth", "auth", "…before we touch anything else in the ", " flow.");
      assert.deepEqual(auth.match, { entryId: "auth", runId, occurrence: 1 });
      // A paragraph or heading of its own has its surrounding text in other rendered blocks.
      yield* putItems([
        item("blocks", 3, "décafé\n\ncafé"),
        item("heading", 4, "authentication\n\n# auth\n\nlater"),
        item("symbols", 5, "red -- green -- blue"),
      ]);
      // Symbol hits sharing context are skipped when scoring but still numbered.
      assert.equal((yield* near("symbols", "-", "green ", "- blue")).match?.occurrence, 2);
      assert.equal((yield* near("blocks", "café", "décafé ", "")).match?.occurrence, 1);
      assert.equal(
        (yield* near("heading", "auth", "authentication # ", " later")).match?.occurrence,
        1,
      );
      // Text that is nowhere in the message starts at its first hit, as without it.
      assert.equal((yield* near("auth", "auth", "≠", "≠")).match?.occurrence, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finds matches beyond the recent history window", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const items = Array.from({ length: 520 }, (_, i) =>
        item(`message:${i}`, i + 1, i === 8 || i === 510 ? "sentinel" : "other message"),
      );
      yield* putItems(items);
      const loads = tracePayloadLoads();
      const first = yield* projection
        .searchThread({ threadId, query: "sentinel" })
        .pipe(Effect.withTracer(loads.tracer));
      assert.equal(loads.batches(), 5);
      const changed = yield* projection
        .searchThread({ threadId, query: "other message" })
        .pipe(Effect.withTracer(loads.tracer));
      assert.equal(changed.totalMatches, 518);
      assert.equal(changed.match?.entryId, "message:0");
      assert.equal(loads.batches(), 5);
      const last = yield* projection.searchThread({ threadId, query: "sentinel", index: 1 });
      assert.equal(first.totalMatches, 2);
      assert.equal(first.match?.entryId, "message:8");
      assert.equal(last.match?.entryId, "message:510");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps its caches while Find is in use and drops them after one idle minute", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("one", 1, "idle needle one"), item("two", 2, "idle needle two")]);
      const parses = () =>
        vi
          .mocked(searchableMessageSegments)
          .mock.calls.filter(([message]) => message.text.startsWith("idle needle")).length;
      const search = (query: string) => projection.searchThread({ threadId, query });
      // One idle minute passes inside this search. The later counts fail if it let the caches go.
      yield* projection.searchThreadStream({ threadId, query: "needle" }).pipe(
        Stream.tap((frame) =>
          frame.complete === false ? TestClock.adjust("1 minute") : Effect.void,
        ),
        Stream.runDrain,
      );
      assert.equal(parses(), 2);
      yield* TestClock.adjust("40 seconds");
      yield* search("idle");
      yield* TestClock.adjust("40 seconds");
      // A repeated query is answered from the completed scan and still counts as use.
      const repeated = yield* projection
        .searchThreadStream({ threadId, query: "needle" })
        .pipe(Stream.runCollect);
      assert.equal(repeated.length, 1);
      yield* TestClock.adjust("40 seconds");
      yield* search("one");
      assert.equal(parses(), 2);
      yield* TestClock.adjust("1 minute");
      yield* search("needle");
      assert.equal(parses(), 4);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("invalidates cached counts when streamed text changes or a run rolls back", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const original = item("streaming", 1, "needle");
      yield* putItems([original]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);
      if (original.type !== "assistant_message") return;
      yield* putItems([{ ...original, text: "needle needle", streaming: true }], "streaming");
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 2);
      assert.equal((yield* projection.searchThread({ threadId, query: "need" })).totalMatches, 2);
      const updated = run(threadId, runId, 1, "rolled_back");
      yield* commit([{ ...updated, type: "run.updated" }]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not search undispatched inputs, cancelled queue rows, or folded question answers",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const queuedRunId = RunId.make("queued:cancelled");
        const cancelled = run(threadId, queuedRunId, 2, "cancelled");
        yield* commit([{ ...cancelled, payload: { ...cancelled.payload, startedAt: null } }]);
        const queued = item("cancelled", 1, "needle", "user_message");
        if (queued.type !== "user_message") return;
        const answer = item("async-answer:question", 2, "needle", "user_message");
        const question: OrchestrationV2TurnItem = {
          ...item("question", 3, ""),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("question"),
          questions: [],
          questionAnswer: { requestId: "question", answers: {}, attachmentsByQuestionId: {} },
        };
        yield* putItems([
          { ...queued, runId: queuedRunId, inputIntent: "queued_turn" },
          answer,
          question,
        ]);
        const event: OrchestrationV2DomainEvent = {
          id: EventId.make("undispatched"),
          threadId,
          occurredAt: at(2),
          type: "message.updated",
          payload: {
            id: MessageId.make("undispatched"),
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "needle",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: at(2),
            updatedAt: at(2),
          },
        };
        yield* commit([event]);
        const result = yield* projection.searchThread({ threadId, query: "needle" });
        assert.equal(result.totalMatches, 0);
        assert.isNull(result.match);
        assert.equal((yield* projection.searchThread({ threadId, query: "need" })).totalMatches, 0);
        yield* putItems([{ ...question, questionAnswer: undefined }], "unfolded");
        assert.equal((yield* projection.searchThread({ threadId, query: "need" })).totalMatches, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finds an async answer that started a later run", () =>
    Effect.gen(function* () {
      yield* createProject(projectId);
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const queuedRun = RunId.make("run:queued");
      const answerRun = RunId.make("run:answer");
      yield* commit([
        thread(threadId, projectId),
        run(),
        run(threadId, queuedRun, 2),
        run(threadId, answerRun, 3),
      ]);
      const requestId = RuntimeRequestId.make("late");
      const question: OrchestrationV2TurnItem = {
        ...item("question", 1, ""),
        type: "user_input_request",
        requestId,
        questions: [],
        questionAnswer: { requestId, answers: {}, attachmentsByQuestionId: {} },
      };
      const items = [
        question,
        { ...item("queued", 2, "queued follow-up", "user_message"), runId: queuedRun },
        { ...item(`async-answer:${requestId}`, 3, "needle", "user_message"), runId: answerRun },
      ];
      yield* commit(
        items.map((payload) => ({
          id: EventId.make(`${payload.id}:initial`),
          threadId,
          occurredAt: at(1),
          type: "turn-item.updated" as const,
          payload,
        })),
      );
      const result = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(result.totalMatches, 1);
      assert.deepEqual(result.match, {
        entryId: `async-answer:${requestId}`,
        runId: answerRun,
        occurrence: 0,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "searches inherited fork history through the fork boundary, using source item identities",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const parent = ThreadId.make("thread:parent");
        const laterRun = RunId.make("run:later");
        const parentRun = RunId.make("run:parent");
        yield* commit([
          thread(parent, projectId),
          run(parent, parentRun),
          run(parent, laterRun, 2),
        ]);
        yield* putItems([
          { ...item("inherited", 1, "needle", "assistant_message", parent), runId: parentRun },
          { ...item("after-fork", 2, "needle", "assistant_message", parent), runId: laterRun },
        ]);
        const child = thread(threadId, projectId);
        if (child.type !== "thread.created") return;
        yield* commit([
          {
            ...child,
            id: EventId.make("child:fork"),
            type: "thread.metadata-updated",
            payload: {
              ...child.payload,
              forkedFrom: { type: "run", threadId: parent, runId: parentRun },
            },
          },
        ]);
        yield* putItems([item("local", 1, "needle")]);
        const inherited = yield* projection.searchThread({ threadId, query: "needle" });
        assert.equal(inherited.totalMatches, 2);
        assert.equal(inherited.match?.entryId, "inherited");
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "needle", index: 1 })).match?.entryId,
          "local",
        );
        assert.equal((yield* projection.searchThread({ threadId, query: "need" })).totalMatches, 2);
        const snapshot = yield* projection.getThreadSnapshot(threadId);
        const history = yield* projection.getThreadHistoryPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: snapshot.snapshotSequence,
            sourceThreadId: threadId,
            sourceItemId: "local",
            position: 2,
          }),
        );
        assert.deepEqual(
          history.items,
          snapshot.projection.visibleTurnItems
            .slice(0, -1)
            .map((row) => ({ ...row, item: projectTurnItemForWire(row.item) })),
        );
        assert.equal(history.items[0]?.sourceThreadId, parent);
        assert.equal(history.items.at(-1)?.item.type, "fork");
        yield* putItems(
          [{ ...item("inherited", 1, "gone", "assistant_message", parent), runId: parentRun }],
          "parent-update",
        );
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "needle" })).totalMatches,
          1,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reuses the timeline index a page already built", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* seedForkedHistory;
      let indexBuilds = 0;
      const tracer = Tracer.make({
        span(options) {
          if (options.name === "ProjectionStore.readTimelineIndex") indexBuilds++;
          return new Tracer.NativeSpan(options);
        },
      });
      const found = yield* projection
        .getTimelinePage(threadId, { view: "messages", limit: 10 })
        .pipe(
          Effect.andThen(projection.searchThread({ threadId, query: "needle" })),
          Effect.withTracer(tracer),
        );
      assert.isAbove(found.totalMatches, 0);
      // The page indexes the fork and its source once; Find then builds neither again.
      assert.equal(indexBuilds, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shows the canonical projection's rows for held, rolled-back and replaced turns", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* seedForkedHistory;
      const check = Effect.fnUntraced(function* (owner: ThreadId) {
        const canonical = yield* projection.getThreadProjection(owner);
        const matches = canonical.visibleTurnItems.flatMap(({ item }) =>
          item.type === "user_message" || item.type === "assistant_message" ? [item.messageId] : [],
        );
        const found = yield* projection.searchThread({ threadId: owner, query: "needle" });
        assert.equal(found.totalMatches, matches.length);
        assert.deepEqual(
          found.navigation?.map((entry) => entry.entryId),
          matches,
        );
        const page = yield* projection.getTimelinePage(owner, { view: "activity", limit: 100 });
        assert.deepEqual(page.items, canonical.visibleTurnItems);
        return canonical.visibleTurnItems.map((row) => String(row.sourceItemId));
      });
      const shown = [
        "completed:prompt",
        "started:prompt",
        "steered:prompt",
        "stopped:prompt",
        "stopped:request",
        "stopped:result",
      ];
      const marker = `turn-item:fork:${threadId}`;
      assert.deepEqual(yield* check(sourceId), shown);
      assert.deepEqual(yield* check(threadId), [...shown, marker, "local"]);

      // The source undoes both cancelled runs. The fork keeps the one that had started.
      yield* commit(
        (["held", "started"] as const).map((name) => ({
          ...sourceRun(name, "rolled_back"),
          type: "run.updated" as const,
        })),
      );
      assert.deepEqual(
        yield* check(sourceId),
        shown.filter((id) => id !== "started:prompt"),
      );
      assert.deepEqual(yield* check(threadId), [...shown, marker, "local"]);

      // A late source row reaches a fork whose index Find has cached.
      yield* putItems([sourceItem("completed", "late", 2)]);
      const late = shown.toSpliced(1, 0, "completed:late");
      assert.deepEqual(yield* check(threadId), [...late, marker, "local"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("matches inline drive paths as code on a host that cannot open them", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("drive", 1, "Open `C:\\work\\app.ts:42`.")]);
      const count = (query: string) =>
        Effect.map(projection.searchThread({ threadId, query }), (result) => result.totalMatches);
      assert.equal(yield* count("C:\\work\\app.ts:42"), 1);
      assert.equal(yield* count("app.ts · L42"), 0);
    }).pipe(
      Effect.provide(
        layerTest.pipe(
          Layer.provide(
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("matches inline drive paths as code on a host that cannot open them", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("drive", 1, "Open `C:\\work\\app.ts:42`.")]);
      const count = (query: string) =>
        Effect.map(projection.searchThread({ threadId, query }), (result) => result.totalMatches);
      assert.equal(yield* count("C:\\work\\app.ts:42"), 1);
      assert.equal(yield* count("app.ts · L42"), 0);
    }).pipe(
      Effect.provide(
        layerTest.pipe(
          Layer.provide(
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("rejects deleted threads and keeps results scoped to their thread", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const other = ThreadId.make("thread:other");
      yield* commit([thread(other, projectId), run(other, RunId.make("run:other"))]);
      yield* putItems([
        item("shared-id", 1, "needle"),
        item("other-id", 1, "other text", "assistant_message", other),
      ]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);
      assert.equal(
        (yield* projection.searchThread({ threadId: other, query: "needle" })).totalMatches,
        0,
      );
      const deleted = thread(threadId, projectId, { deletedAt: at(3) });
      if (deleted.type !== "thread.created") return;
      yield* commit([{ ...deleted, id: EventId.make("deleted"), type: "thread.deleted" }]);
      const error = yield* Effect.flip(projection.searchThread({ threadId, query: "needle" }));
      assert.equal(error._tag, "ProjectionStoreThreadNotFoundError");
      const historyError = yield* Effect.flip(
        projection.getThreadHistoryPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "shared-id",
            position: 0,
          }),
        ),
      );
      assert.equal(historyError._tag, "ProjectionStoreThreadNotFoundError");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("invalidates a cached fork search when its empty source gains its first message", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const parent = ThreadId.make("thread:empty-parent");
      const parentRun = RunId.make("run:empty-parent");
      yield* commit([thread(parent, projectId), run(parent, parentRun)]);
      const child = thread(threadId, projectId);
      if (child.type !== "thread.created") return;
      yield* commit([
        {
          ...child,
          id: EventId.make("child:empty-fork"),
          type: "thread.metadata-updated",
          payload: {
            ...child.payload,
            forkedFrom: { type: "run", threadId: parent, runId: parentRun },
          },
        },
      ]);
      yield* putItems([item("local", 1, "needle")]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);
      yield* putItems([
        { ...item("inherited", 1, "needle", "assistant_message", parent), runId: parentRun },
      ]);
      const updated = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(updated.totalMatches, 2);
      assert.equal(updated.match?.entryId, "inherited");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("V2 history materialization", () => {
  it.effect(
    "combines history pages through a match's message identity without skipping intervening turns",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const items = Array.from({ length: 65 }, (_, turn) => [
          item(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
          {
            ...item(`answer:${turn}`, turn * 3 + 1, `answer ${turn}`),
            messageId: MessageId.make(`message:${turn}`),
          },
          {
            ...item(`tool:${turn}`, turn * 3 + 2, ""),
            type: "command_execution" as const,
            input: "pwd",
            output: "huge output".repeat(1000),
            exitCode: 0,
          },
        ]).flat();
        yield* putItems(items);
        const snapshot = yield* projection.getThreadSnapshot(threadId);
        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: snapshot.snapshotSequence,
          sourceThreadId: threadId,
          sourceItemId: "absent",
          position: items.length,
        });
        const ordinary = yield* projection.getThreadHistoryPage(threadId, cursor);
        assert.equal(ordinary.items[0]?.sourceItemId, "user:25");
        const targeted = yield* projection.getThreadHistoryPage(threadId, cursor, "message:10");
        assert.equal(targeted.items[0]?.sourceItemId, "user:10");
        assert.deepEqual(
          targeted.items.map((row) => row.sourceItemId),
          items.slice(30).map((entry) => entry.id),
        );
        const conversation = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
          "message:10",
          true,
        );
        assert.equal(conversation.nextCursor, targeted.nextCursor);
        assert.equal(conversation.hasMoreHistory, targeted.hasMoreHistory);
        assert.deepEqual(
          conversation.items.map((row) => row.sourceItemId),
          targeted.items
            .filter((row) => row.item.type !== "command_execution")
            .map((row) => row.sourceItemId),
        );
        assert.equal(conversation.items.length, 110);
        assert.equal(targeted.items.length, 165);
        assert.isTrue(targeted.hasMoreHistory);
        const earlier = yield* projection.getThreadHistoryPage(threadId, targeted.nextCursor!);
        assert.deepEqual(
          earlier.items.map((row) => row.sourceItemId),
          items.slice(0, 30).map((entry) => entry.id),
        );
        assert.isFalse(earlier.hasMoreHistory);
        // A client that can hold a gap gets the same rows for a target this near.
        const near = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
          "message:10",
          false,
          "detached",
        );
        assert.isUndefined(near.detached);
        assert.equal(near.items[0]?.sourceItemId, "user:10");
        // However far back the target is, one page reaches it.
        const farthest = yield* projection.getThreadHistoryPage(threadId, cursor, "message:0");
        assert.equal(farthest.items[0]?.sourceItemId, "user:0");
        assert.isFalse(farthest.hasMoreHistory);
        const absent = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
          "another-thread-message",
        );
        assert.deepEqual(absent, ordinary);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("takes the page around a match far back without reading the whole thread", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const items = Array.from({ length: 600 }, (_, turn) => [
        item(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
        {
          ...item(`answer:${turn}`, turn * 3 + 1, `answer ${turn}`),
          messageId: MessageId.make(`message:${turn}`),
        },
        {
          ...item(`note:${turn}`, turn * 3 + 2, `note ${turn}`),
          type: "command_execution" as const,
          input: "echo note",
          output: "note",
          exitCode: 0,
        },
      ]).flat();
      yield* putItems(items);
      const cursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("note:599"),
        position: 0,
      });
      const spans: Array<string> = [];
      const around = yield* projection
        .getThreadHistoryPage(threadId, cursor, "message:100", false, "detached")
        .pipe(
          Effect.withTracer(
            Tracer.make({
              span: (options) => {
                spans.push(options.name);
                return new Tracer.NativeSpan(options);
              },
            }),
          ),
        );
      assert.isTrue(around.detached);
      // It runs seventeen turns past the match and keeps three before it.
      assert.deepEqual(
        [around.items[0]?.sourceItemId, around.items.at(-1)?.sourceItemId],
        ["user:97", "note:116"],
      );
      assert.isTrue(around.hasMoreHistory);
      assert.notInclude(spans, "ProjectionStore.readTimelineIndex");
      const conversation = yield* projection.getThreadHistoryPage(
        threadId,
        cursor,
        "message:100",
        true,
        "detached",
      );
      assert.isTrue(conversation.detached);
      assert.deepEqual(
        conversation.items.map((row) => row.sourceItemId),
        around.items
          .filter((row) => row.item.type !== "command_execution")
          .map((row) => row.sourceItemId),
      );
      // The rows above it page on from its cursor.
      const above = yield* projection.getThreadHistoryPage(threadId, around.nextCursor!);
      assert.equal(above.items.at(-1)?.sourceItemId, "note:96");

      // A match near the cursor, or an entry the thread lacks, loads as a jump always has.
      const near = yield* projection.getThreadHistoryPage(
        threadId,
        cursor,
        "message:590",
        false,
        "detached",
      );
      assert.isUndefined(near.detached);
      assert.deepEqual(
        [near.items[0]?.sourceItemId, near.items.at(-1)?.sourceItemId],
        ["user:590", "answer:599"],
      );
      const absent = yield* projection.getThreadHistoryPage(
        threadId,
        cursor,
        "nothing",
        false,
        "detached",
      );
      assert.isUndefined(absent.detached);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("bounds a targeted history page by projected UTF-8 bytes", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const text = "漢".repeat(1_000_000);
      const items = Array.from({ length: 4 }, (_, ordinal) =>
        item(`wide:${ordinal}`, ordinal, text),
      );
      yield* putItems(items);
      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const cursor = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "absent",
        position: items.length,
      });
      const fullPayloadReads: number[] = [];
      const page = yield* projection.getThreadHistoryPage(threadId, cursor, "wide:0").pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const [query, params] = statement.compile();
          if (query.includes("SELECT item.thread_id, item.turn_item_id, item.payload_json")) {
            fullPayloadReads.push((JSON.parse(String(params[0])) as unknown[]).length);
          }
          return Effect.succeed(statement);
        }),
      );
      assert.deepEqual(
        page.items.map((row) => row.sourceItemId),
        ["wide:2", "wide:3"],
      );
      assert.deepEqual(fullPayloadReads, [2, 1]);
      assert.isAtMost(Buffer.byteLength(JSON.stringify(page.items)), 8 * 1_048_576);
      assert.isTrue(page.hasMoreHistory);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false])(
    "bounds detached payload reads even if the page anchor rolled back (%s)",
    (rollback) =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const cutoffRun = RunId.make("run:detached-cutoffs");
        const text = "漢".repeat(200_000);
        const items = Array.from({ length: 1_500 }, (_, ordinal) => {
          const entry = item(`jump:${ordinal}`, ordinal, ordinal < 4 ? text : `Answer ${ordinal}`);
          return ordinal === 35 || ordinal === 355 ? { ...entry, runId: cutoffRun } : entry;
        });
        yield* commit([run(threadId, cutoffRun, 2)]);
        yield* putItems(items);
        if (rollback)
          yield* commit([{ ...run(threadId, cutoffRun, 2, "rolled_back"), type: "run.updated" }]);

        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "jump:1499",
          position: 1499,
        });
        const payloadIds = new Set<string>();
        const page = yield* projection
          .getThreadHistoryPage(threadId, cursor, "jump:4", false, "detached")
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const [query, params] = statement.compile();
              if (query.includes("SELECT item.thread_id, item.turn_item_id, item.payload_json")) {
                for (const source of JSON.parse(String(params[0])) as Array<{ id: string }>)
                  payloadIds.add(source.id);
              }
              return Effect.succeed(statement);
            }),
          );
        assert.isTrue(page.detached);
        assert.isTrue(page.items.some((row) => row.sourceItemId === "jump:4"));
        assert.isTrue(payloadIds.has("jump:3"));
        assert.isFalse(payloadIds.has("jump:0"));
        assert.isAtMost(
          Buffer.byteLength(JSON.stringify(page.items)),
          THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pages long turns without duplicating or skipping messages", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const items = Array.from({ length: 45 }, (_, turn) => [
        item(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
        {
          ...item(`steer:${turn}`, turn * 3 + 1, "steer", "user_message"),
          inputIntent: "steer" as const,
        },
        item(
          `answer:${turn}`,
          turn * 3 + 2,
          turn === 40 ? "large ".repeat(400_000) : `answer ${turn}`,
        ),
      ]).flat();
      yield* putItems(items);
      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const rows = snapshot.projection.visibleTurnItems.map((row) => ({
        ...row,
        item: projectTurnItemForWire(row.item),
      }));
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "absent",
        position: rows.length,
      });
      const collected: string[] = [];
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
        );
        assert.deepEqual(page, {
          snapshotSequence: snapshot.snapshotSequence,
          ...selectHistoryPageFromCursor({
            items: rows,
            cursor,
            snapshotSequence: snapshot.snapshotSequence,
          }),
        });
        // A turn larger than the byte budget is split, but only a lone oversized item may exceed it.
        assert.isTrue(
          page.items.length === 1 ||
            Buffer.byteLength(JSON.stringify(page.items), "utf8") <=
              OLDER_THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        );
        collected.unshift(...page.items.map((row) => String(row.sourceItemId)));
        cursor = page.nextCursor;
      }
      assert.deepEqual(
        collected,
        items.map((entry) => String(entry.id)),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("enforces fallback item and byte limits and always admits an oversized row", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems(
        Array.from({ length: 80 }, (_, ordinal) =>
          item(`row:${ordinal}`, ordinal, ordinal < 78 ? "small" : "large ".repeat(200_000)),
        ),
      );
      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const rows = snapshot.projection.visibleTurnItems.map((row) => ({
        ...row,
        item: projectTurnItemForWire(row.item),
      }));
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "absent",
        position: rows.length,
      });
      const sizes: number[] = [];
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
        );
        assert.deepEqual(page, {
          snapshotSequence: snapshot.snapshotSequence,
          ...selectHistoryPageFromCursor({
            items: rows,
            cursor,
            snapshotSequence: snapshot.snapshotSequence,
          }),
        });
        sizes.push(page.items.length);
        cursor = page.nextCursor;
      }
      // The fallback page budget is upstream's 150 items / 2 MiB, so 80 rows arrive in two
      // pages; the oversized final row is still admitted on its own.
      assert.deepEqual(sizes, [1, 79]);
    }).pipe(Effect.provide(layerTest)),
  );
});
