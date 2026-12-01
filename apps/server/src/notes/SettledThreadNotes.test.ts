import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  IssueOperationError,
  IssueTrackerKind,
  IssueUnavailableError,
  type IssueDetail,
  type IssueSetStateInput,
  type OrchestrationV2AppThread,
  type OrchestrationV2StoredEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as IssueService from "../issue/IssueService.ts";
import { newCommandId } from "../mcp/threadAccess.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { automaticSettlementCommandId } from "../orchestration-v2/ThreadSettlementService.ts";
import * as SettledThreadNotes from "./SettledThreadNotes.ts";

const threadId = ThreadId.make("widget-work");
const markerThreadId = ThreadId.make("other-widget-work");
const projectId = ProjectId.make("acme-widgets");
const providerInstanceId = ProviderInstanceId.make("codex");
const at = "2026-08-01T12:00:00.000Z";
const now = DateTime.makeUnsafe(at);
const explicitCommand = CommandId.make("8bdfb785-97f5-4a88-a014-5164db712f6e");
const notesTracker = IssueTrackerKind.make("notes");
const states = {
  Open: { name: "Open", category: "open" },
  "In progress": { name: "In progress", category: "open" },
  Done: { name: "Done", category: "closed" },
} as const;
type NoteState = keyof typeof states;

const noteRef = (key: string) => ({
  projectId,
  tracker: notesTracker,
  host: "notes",
  scope: "notes",
  key,
});
const noteLink = (key: string): ThreadIssueLink => ({
  ...noteRef(key),
  source: "manual",
  url: `file:///notes/${key}.md`,
  linkedAt: at,
  displayKey: key,
  title: "Rename the widget flag",
});
const linkedIssue: ThreadIssueLink = {
  ...noteLink("42"),
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "acme/widgets",
  url: "https://github.com/acme/widgets/issues/42",
};

const settledThread = (id: ThreadId): OrchestrationV2AppThread => ({
  id,
  createdBy: "user",
  creationSource: "web",
  projectId,
  title: "Widget work",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "test-model" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: "settled",
  settledAt: now,
  lastVisitedAt: null,
  deletedAt: null,
});

const settle = (
  links: ReadonlyArray<ThreadIssueLink> | undefined,
  commandId: CommandId | null = explicitCommand,
  sequence = 1,
  id = threadId,
): OrchestrationV2StoredEvent => ({
  commandId,
  sequence,
  event: {
    type: "thread.settled",
    id: EventId.make(`settled:${id}:${sequence}`),
    threadId: id,
    occurredAt: now,
    payload: {
      ...settledThread(id),
      ...(links === undefined ? {} : { issues: links }),
    },
  },
});

const issueDetail = (input: IssueDetail["key"], state: NoteState): IssueDetail => ({
  ...noteLink(input),
  projectTitle: "Acme Widgets",
  author: null,
  state: states[state],
  createdAt: at,
  updatedAt: at,
  closedAt: state === "Done" ? at : null,
  assignees: [],
  labels: [],
  commentCount: 0,
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: false,
    labels: true,
    assignees: false,
    reactions: false,
    templates: false,
    linkedPullRequests: false,
    events: false,
    search: true,
    attachments: true,
  },
  viewerPermissions: { setState: true, comment: false, edit: true, labels: true, assignees: false },
  states: Object.values(states),
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
});

const setup = Effect.fn(function* (
  initialNotes: Readonly<Record<string, NoteState>>,
  options: {
    readonly latestSequence?: number;
    readonly beforeDetail?: (key: string) => Effect.Effect<void, IssueUnavailableError>;
    readonly beforeWrite?: (key: string) => Effect.Effect<void, IssueOperationError>;
  } = {},
) {
  const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  const writes = yield* Queue.unbounded<IssueSetStateInput>();
  const notes = yield* Ref.make(
    new Map<string, NoteState>(Object.entries({ ...initialNotes, marker: "Open" })),
  );
  const threads = yield* Ref.make(
    new Map([threadId, markerThreadId].map((id) => [id, settledThread(id)])),
  );
  const streamRequests: Array<Parameters<EventSink.EventSinkV2["Service"]["stream"]>[0]> = [];
  const warnings: unknown[] = [];
  const logger = Logger.make<unknown, void>(({ message, logLevel }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  const layerDependencies = Layer.mergeAll(
    Layer.mock(EventSink.EventSinkV2)({
      latestSequence: () => Effect.succeed(options.latestSequence ?? 0),
      stream: (input) => {
        streamRequests.push(input);
        return Stream.fromQueue(events).pipe(
          Stream.filter((stored) => stored.sequence > (input?.afterSequence ?? 0)),
        );
      },
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThread: (id) =>
        Effect.gen(function* () {
          const current = (yield* Ref.get(threads)).get(id);
          if (current === undefined)
            return yield* new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id });
          return current;
        }),
    }),
    Layer.mock(IssueService.IssueService)({
      detail: (input) =>
        Effect.gen(function* () {
          yield* options.beforeDetail?.(input.key) ?? Effect.void;
          const state = (yield* Ref.get(notes)).get(input.key);
          if (state === undefined) {
            return yield* new IssueOperationError({
              operation: "detail",
              reason: "not-found",
              detail: "There is no note by that key.",
            });
          }
          return issueDetail(input.key, state);
        }),
      setState: (input) =>
        Effect.gen(function* () {
          yield* options.beforeWrite?.(input.key) ?? Effect.void;
          if (!Object.hasOwn(states, input.state)) {
            return yield* new IssueOperationError({
              operation: "setState",
              detail: "Invalid note state.",
            });
          }
          yield* Ref.update(notes, (current) =>
            new Map(current).set(input.key, input.state as NoteState),
          );
        }).pipe(Effect.ensuring(Queue.offer(writes, input))),
    }),
    Logger.layer([logger], { mergeWithExisting: false }),
  );
  const layer = Layer.effect(SettledThreadNotes.SettledThreadNotes, SettledThreadNotes.make).pipe(
    Layer.provideMerge(layerDependencies),
  );
  const start = Effect.gen(function* () {
    const service = yield* SettledThreadNotes.SettledThreadNotes;
    yield* service.start();
  }).pipe(Effect.provide(layer));

  const publishThroughMarker = (...prior: ReadonlyArray<OrchestrationV2StoredEvent>) =>
    Queue.offerAll(events, [
      ...prior,
      settle([noteLink("marker")], explicitCommand, 10, markerThreadId),
    ]);
  const writesThroughMarker = Effect.gen(function* () {
    const calls = [];
    for (;;) {
      const call = yield* Queue.take(writes);
      if (call.key === "marker") {
        expect(call).toEqual({ ...noteRef("marker"), state: "Done" });
        return calls;
      }
      calls.push(call);
    }
  });
  return {
    events,
    notes,
    threads,
    start,
    streamRequests,
    publishThroughMarker,
    writesThroughMarker,
    warnings,
  };
});

it.effect.each(["explicit", "MCP", "after run", "null", "embedded automatic prefix"] as const)(
  "marks a single Open note Done after a %s settle",
  (origin) =>
    Effect.gen(function* () {
      const mcpCommand = yield* newCommandId().pipe(
        Effect.provideService(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
      );
      const command = {
        explicit: explicitCommand,
        MCP: mcpCommand,
        "after run": CommandId.make("server:settle-after-run:widget-run:18"),
        null: null,
        "embedded automatic prefix": CommandId.make("explicit:server:auto-settle:widget-work:123"),
      }[origin];
      const fixture = yield* setup({ rename: "Open" });
      yield* fixture.start;
      yield* fixture.publishThroughMarker(settle([noteLink("rename")], command));
      expect(yield* fixture.writesThroughMarker).toEqual([{ ...noteRef("rename"), state: "Done" }]);
      expect((yield* Ref.get(fixture.notes)).get("rename")).toBe("Done");
    }),
);

it.effect("marks Open and In progress notes in link order", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ rename: "Open", simplify: "In progress" });
    yield* fixture.start;
    yield* fixture.publishThroughMarker(settle([noteLink("simplify"), noteLink("rename")]));
    expect(yield* fixture.writesThroughMarker).toEqual([
      { ...noteRef("simplify"), state: "Done" },
      { ...noteRef("rename"), state: "Done" },
    ]);
    expect(yield* Ref.get(fixture.notes)).toEqual(
      new Map([
        ["rename", "Done"],
        ["simplify", "Done"],
        ["marker", "Done"],
      ]),
    );
  }),
);

it.effect.each([
  ["absent", undefined],
  ["empty", []],
] as const)("moves on when the event links are %s", ([, links]) =>
  Effect.gen(function* () {
    const fixture = yield* setup({ rename: "Open" });
    yield* fixture.start;
    yield* fixture.publishThroughMarker(settle(links));
    expect(yield* fixture.writesThroughMarker).toEqual([]);
    expect((yield* Ref.get(fixture.notes)).get("rename")).toBe("Open");
  }),
);

it.effect("does not write a Done note and still marks its open neighbor", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ rename: "Done", simplify: "Open" });
    yield* fixture.start;
    yield* fixture.publishThroughMarker(settle([noteLink("rename"), noteLink("simplify")]));
    expect(yield* fixture.writesThroughMarker).toEqual([{ ...noteRef("simplify"), state: "Done" }]);
    expect(yield* Ref.get(fixture.notes)).toEqual(
      new Map([
        ["rename", "Done"],
        ["simplify", "Done"],
        ["marker", "Done"],
      ]),
    );
  }),
);

it.effect("writes a note only once when queued settles repeat its link", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ rename: "In progress" });
    const links = [noteLink("rename")];
    yield* fixture.start;
    yield* fixture.publishThroughMarker(
      settle(links),
      settle(links, CommandId.make("repeat-settle"), 2),
    );
    expect(yield* fixture.writesThroughMarker).toEqual([{ ...noteRef("rename"), state: "Done" }]);
    expect((yield* Ref.get(fixture.notes)).get("rename")).toBe("Done");
  }),
);

it.effect("leaves all linked notes alone after automatic settlement", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ rename: "Open", simplify: "In progress" });
    yield* fixture.start;
    yield* fixture.publishThroughMarker(
      settle(
        [noteLink("rename"), noteLink("simplify")],
        automaticSettlementCommandId(threadId, "sweep-uuid"),
      ),
    );
    expect(yield* fixture.writesThroughMarker).toEqual([]);
    expect(yield* Ref.get(fixture.notes)).toEqual(
      new Map([
        ["rename", "Open"],
        ["simplify", "In progress"],
        ["marker", "Done"],
      ]),
    );
  }),
);

it.effect.each(["missing file", "unavailable tracker", "failed write", "tracker defect"] as const)(
  "warns and processes the next note and event after a %s",
  (failure) =>
    Effect.gen(function* () {
      const fixture = yield* setup(
        failure === "missing file" ? { rename: "Open" } : { broken: "Open", rename: "Open" },
        {
          beforeDetail: (key) => {
            if (key !== "broken") return Effect.void;
            if (failure === "tracker defect") return Effect.die(new Error("Tracker defect"));
            if (failure === "unavailable tracker")
              return Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" }));
            return Effect.void;
          },
          beforeWrite: (key) =>
            key === "broken" && failure === "failed write"
              ? Effect.fail(
                  new IssueOperationError({ operation: "setState", detail: "File is read-only." }),
                )
              : Effect.void,
        },
      );
      yield* fixture.start;
      yield* fixture.publishThroughMarker(settle([noteLink("broken"), noteLink("rename")]));
      expect(yield* fixture.writesThroughMarker).toEqual([
        ...(failure === "failed write" ? [{ ...noteRef("broken"), state: "Done" }] : []),
        { ...noteRef("rename"), state: "Done" },
      ]);
      const notes = yield* Ref.get(fixture.notes);
      expect(notes.get("rename")).toBe("Done");
      expect(notes.get("broken")).toBe(failure === "missing file" ? undefined : "Open");
      expect(fixture.warnings).toEqual([
        [expect.any(String), expect.objectContaining({ threadId, key: "broken" })],
      ]);
    }),
);

it.effect.each(["active", "no override", "deleted", "missing projection"] as const)(
  "stops a settle event when the current projection is %s",
  (status) =>
    Effect.gen(function* () {
      const fixture = yield* setup({ rename: "Open" });
      yield* Ref.update(fixture.threads, (current) => {
        const threads = new Map(current);
        if (status === "missing projection") threads.delete(threadId);
        else
          threads.set(threadId, {
            ...settledThread(threadId),
            settledOverride:
              status === "no override" ? null : status === "active" ? "active" : "settled",
            deletedAt: status === "deleted" ? now : null,
          });
        return threads;
      });
      yield* fixture.start;
      yield* fixture.publishThroughMarker(settle([noteLink("rename")]));
      expect(yield* fixture.writesThroughMarker).toEqual([]);
      expect((yield* Ref.get(fixture.notes)).get("rename")).toBe("Open");
    }),
);

it.effect.each(["between notes", "during detail"] as const)(
  "stops further writes when the thread is unsettled %s",
  (when) =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const pause = Deferred.succeed(paused, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const fixture = yield* setup(
        { rename: "Open", simplify: "In progress" },
        {
          beforeDetail: (key) =>
            when === "during detail" && key === "rename" ? pause : Effect.void,
          beforeWrite: (key) =>
            when === "between notes" && key === "rename" ? pause : Effect.void,
        },
      );
      yield* fixture.start;
      yield* fixture.publishThroughMarker(settle([noteLink("rename"), noteLink("simplify")]));
      yield* Deferred.await(paused);
      yield* Ref.update(fixture.threads, (current) =>
        new Map(current).set(threadId, {
          ...settledThread(threadId),
          settledOverride: "active",
          settledAt: null,
        }),
      );
      yield* Deferred.succeed(resume, undefined);
      expect(yield* fixture.writesThroughMarker).toEqual(
        when === "between notes" ? [{ ...noteRef("rename"), state: "Done" }] : [],
      );
      const notes = yield* Ref.get(fixture.notes);
      expect(notes.get("rename")).toBe(when === "between notes" ? "Done" : "Open");
      expect(notes.get("simplify")).toBe("In progress");
    }),
);

it.effect.each([false, true])(
  "leaves other trackers untouched with a notes link present: %s",
  (includeNote) =>
    Effect.gen(function* () {
      const fixture = yield* setup({ "42": "Open", rename: "Open" });
      yield* fixture.start;
      yield* fixture.publishThroughMarker(
        settle(includeNote ? [linkedIssue, noteLink("rename")] : [linkedIssue]),
      );
      expect(yield* fixture.writesThroughMarker).toEqual(
        includeNote ? [{ ...noteRef("rename"), state: "Done" }] : [],
      );
      const notes = yield* Ref.get(fixture.notes);
      expect(notes.get("42")).toBe("Open");
      expect(notes.get("rename")).toBe(includeNote ? "Done" : "Open");
    }),
);

it.effect("starts after the latest stored sequence and handles the next settle", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ old: "Open", rename: "Open" }, { latestSequence: 1 });
    yield* Queue.offer(fixture.events, settle([noteLink("old")]));
    yield* fixture.start;
    yield* fixture.publishThroughMarker(settle([noteLink("rename")], explicitCommand, 2));
    expect(yield* fixture.writesThroughMarker).toEqual([{ ...noteRef("rename"), state: "Done" }]);
    expect(fixture.streamRequests).toEqual([{ afterSequence: 1, eventType: "thread.settled" }]);
    expect((yield* Ref.get(fixture.notes)).get("old")).toBe("Open");
  }),
);
