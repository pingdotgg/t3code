import { assert, describe, it } from "@effect/vitest";
import type { PipelineRun } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  activities,
  makeLayers,
  makeState,
  seedOrganization,
  type FakeState,
} from "../../testkit/LinearAgentFakes.ts";
import type { HostThreadSnapshot } from "./LinearAgentHost.ts";
import * as LinearAgentMirror from "./LinearAgentMirror.ts";
import * as LinearAgentSessions from "./LinearAgentSessions.ts";
import { LinearAgentStore } from "./LinearAgentStore.ts";

const EPOCH = "1970-01-01T00:00:00.000Z";

const asSnapshot = (value: unknown) => value as HostThreadSnapshot;
const asRun = (value: unknown) => value as PipelineRun;

const snapshot = (over: Record<string, unknown> = {}) =>
  asSnapshot({
    projectId: "project-1",
    runs: [{ id: "run-a", ordinal: 1, status: "waiting" }],
    items: [
      { id: "item-r", ordinal: 1, type: "reasoning", text: "Thinking it over", streaming: false },
      {
        id: "item-c",
        ordinal: 2,
        type: "command_execution",
        status: "completed",
        title: "Listing files",
        input: "ls",
        output: "a.ts",
      },
      {
        id: "item-a",
        ordinal: 3,
        type: "approval_request",
        status: "pending",
        requestId: "req-1",
        prompt: "Run the migration?",
        options: [],
      },
    ],
    requests: [{ id: "req-1", status: "pending" }],
    pullRequestUrls: [],
    issueLinked: true,
    ...over,
  });

const seedSession = Effect.fn("seedSession")(function* (
  over: Partial<Parameters<LinearAgentStore["Service"]["insertSession"]>[0]> = {},
) {
  const store = yield* LinearAgentStore;
  yield* seedOrganization("org-1");
  yield* store.insertSession({
    sessionId: "s1",
    organizationId: "org-1",
    issueId: "issue-1",
    issueIdentifier: "ENG-1",
    issueUrl: "https://linear.app/acme/issue/ENG-1",
    teamId: "team-1",
    kind: "thread",
    threadId: "thread-1",
    pipelineRunId: null,
    environmentId: null,
    state: "working",
    origin: "mention",
    pending: [],
    prUrls: [],
    lastActivityAt: EPOCH,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    ...over,
  });
  return store;
});

/** A server restart: a new mirror with no memory over the same database. */
const reconcileAfterRestart = (sessionId: string) =>
  Effect.gen(function* () {
    const mirror = yield* LinearAgentMirror.LinearAgentMirror;
    yield* mirror.reconcileSession(sessionId);
  }).pipe(Effect.provide(LinearAgentMirror.layer.pipe(Layer.provide(LinearAgentSessions.layer))));

const inEnvironment = (state: FakeState) => makeLayers(state).base;

it.effect("writes each thread activity once, also across a restart", () => {
  const state = makeState();
  state.threads.set("thread-1", snapshot({ pullRequestUrls: ["https://github.com/a/b/pull/7"] }));
  return Effect.gen(function* () {
    const store = yield* seedSession();
    yield* store.markMirrored("s1", "linked");

    yield* reconcileAfterRestart("s1");
    const first = state.sent.length;
    assert.deepStrictEqual(
      activities(state).map((a) => a.content["type"]),
      ["thought", "action", "elicitation"],
    );
    const links = () =>
      state.sent.flatMap((row) =>
        row.payload.kind === "externalUrls" ? [row.payload.set ?? row.payload.added] : [],
      );
    assert.deepStrictEqual(links(), [
      [{ label: "Open in J4 Code", url: "https://j4.example.com/env-1/thread-1" }],
      [{ label: "Pull request", url: "https://github.com/a/b/pull/7" }],
    ]);
    const afterFirst = yield* store.getSession("s1");
    assert.strictEqual(afterFirst?.state, "awaiting-input");
    assert.strictEqual(afterFirst?.pending[0]?.requestId, "req-1");
    assert.deepStrictEqual(afterFirst?.prUrls, ["https://github.com/a/b/pull/7"]);

    yield* reconcileAfterRestart("s1");
    yield* reconcileAfterRestart("s1");
    assert.strictEqual(state.sent.length, first);

    // A new public address replaces the dead link once, keeping the pull request.
    state.publicUrl = "https://two.example.com";
    yield* reconcileAfterRestart("s1");
    yield* reconcileAfterRestart("s1");
    assert.deepStrictEqual(links().slice(2), [
      [
        { label: "Open in J4 Code", url: "https://two.example.com/env-1/thread-1" },
        { label: "Pull request", url: "https://github.com/a/b/pull/7" },
      ],
    ]);
    // Back to the first address: sent again, since the live link is the second one.
    state.publicUrl = "https://j4.example.com";
    yield* reconcileAfterRestart("s1");
    yield* reconcileAfterRestart("s1");
    assert.deepStrictEqual(links().slice(3), [
      [
        { label: "Open in J4 Code", url: "https://j4.example.com/env-1/thread-1" },
        { label: "Pull request", url: "https://github.com/a/b/pull/7" },
      ],
    ]);

    // Answered in J4 first: Linear's question is withdrawn once.
    const answered = snapshot({
      requests: [{ id: "req-1", status: "approved" }],
      pullRequestUrls: ["https://github.com/a/b/pull/7"],
    });
    state.threads.set("thread-1", answered);
    yield* reconcileAfterRestart("s1");
    yield* reconcileAfterRestart("s1");
    const notes = activities(state)
      .filter((a) => a.content["type"] === "thought")
      .map((a) => a.content["body"]);
    assert.deepStrictEqual(notes, ["Thinking it over", "Answered in J4 Code"]);
    const cleared = yield* store.getSession("s1");
    assert.strictEqual(cleared?.pending.length, 0);
    assert.strictEqual(cleared?.state, "working");

    // Unlinking the issue in J4 ends the session once, and nothing is mirrored after it.
    state.threads.set(
      "thread-1",
      asSnapshot({
        ...answered,
        issueLinked: false,
        items: [
          ...answered.items,
          { id: "item-late", ordinal: 4, type: "reasoning", text: "Later", streaming: false },
        ],
      }),
    );
    yield* reconcileAfterRestart("s1");
    yield* reconcileAfterRestart("s1");
    assert.deepStrictEqual(
      activities(state)
        .filter((a) => a.content["type"] === "response")
        .map((a) => a.content["body"]),
      ["Unlinked in J4 Code"],
    );
    assert.notInclude(
      activities(state).map((a) => a.content["body"]),
      "Later",
    );
    assert.strictEqual((yield* store.getSession("s1"))?.state, "ended");
  }).pipe(Effect.provide(inEnvironment(state)));
});

it.effect("mirrors a pipeline's plan, steps, gate and result once, also across a restart", () => {
  const state = makeState();
  const definition = { name: "Review", steps: [{ name: "Plan" }, { name: "Build" }] };
  const step = (index: number, over: Record<string, unknown>) => ({
    index,
    stepId: `step-${index}`,
    status: "pending",
    attempt: 0,
    childThreadId: null,
    outputPreview: null,
    error: null,
    ...over,
  });
  const runWith = (over: Record<string, unknown>) =>
    asRun({
      id: "run-1",
      definition,
      status: "paused",
      pauseReason: "awaiting_continue",
      currentStepIndex: 1,
      steps: [
        step(0, {
          status: "completed",
          attempt: 1,
          childThreadId: "step-thread-0",
          outputPreview: "A plan",
        }),
        step(1, { status: "pending" }),
      ],
      ...over,
    });
  state.runs.set("run-1", runWith({}));
  state.threads.set(
    "step-thread-0",
    snapshot({
      runs: [{ id: "run-s0", ordinal: 1, status: "completed" }],
      items: [{ id: "step-r", ordinal: 1, type: "reasoning", text: "Planning", streaming: false }],
      requests: [],
    }),
  );
  return Effect.gen(function* () {
    const store = yield* seedSession({
      kind: "pipeline",
      threadId: "parent-1",
      pipelineRunId: "run-1",
    });
    yield* reconcileAfterRestart("s1");
    const first = state.sent.length;
    const kinds = state.sent.map((row) =>
      row.payload.kind === "activity" ? String(row.payload.content["type"]) : row.kind,
    );
    // The finished step's reasoning was only progress: a backfill skips it.
    assert.deepStrictEqual(kinds, ["externalUrls", "plan", "thought", "elicitation"]);
    assert.include(
      activities(state).map((a) => a.content["body"]),
      "▶ Step 1/2: Plan",
    );
    assert.strictEqual((yield* store.getSession("s1"))?.pending[0]?.kind, "gate");
    assert.strictEqual(state.calls.filter((c) => c.name === "host.linkThread").length, 1);

    yield* reconcileAfterRestart("s1");
    assert.strictEqual(state.sent.length, first);

    state.runs.set(
      "run-1",
      runWith({
        status: "completed",
        pauseReason: null,
        steps: [
          step(0, { status: "completed", attempt: 1, outputPreview: "A plan" }),
          step(1, { status: "completed", attempt: 1, outputPreview: "Built it" }),
        ],
      }),
    );
    yield* reconcileAfterRestart("s1");
    yield* reconcileAfterRestart("s1");
    const finals = activities(state).filter((a) => a.content["type"] === "response");
    assert.strictEqual(finals.length, 1);
    assert.include(String(finals[0]?.content["body"]), "Pipeline **Review** finished.");
    assert.include(String(finals[0]?.content["body"]), "Built it");
    assert.strictEqual((yield* store.getSession("s1"))?.state, "done");
  }).pipe(Effect.provide(inEnvironment(state)));
});

it.effect("notes a long silence on active work once, naming what runs", () => {
  const state = makeState();
  state.threads.set(
    "thread-1",
    snapshot({
      runs: [{ id: "run-a", ordinal: 1, status: "running" }],
      items: [
        {
          id: "item-run",
          ordinal: 1,
          type: "command_execution",
          status: "running",
          title: "Running tests",
          input: "vp test",
        },
      ],
      requests: [],
    }),
  );
  const staleNotes = () =>
    activities(state).filter((a) => a.ephemeral === true && a.content["type"] === "thought");
  return Effect.gen(function* () {
    yield* seedSession();
    yield* TestClock.adjust("19 minutes");
    yield* reconcileAfterRestart("s1");
    assert.strictEqual(staleNotes().length, 0);

    yield* TestClock.adjust("2 minutes");
    yield* reconcileAfterRestart("s1");
    yield* reconcileAfterRestart("s1");
    assert.deepStrictEqual(
      staleNotes().map((a) => a.content["body"]),
      ["Still working: Running tests"],
    );
  }).pipe(Effect.provide(inEnvironment(state)));
});

const reasoning = (id: string, ordinal: number, runId: string, text: string) => ({
  id,
  ordinal,
  type: "reasoning",
  runId,
  text,
  streaming: false,
});
const finalAnswer = (id: string, ordinal: number, runId: string, text: string) => ({
  id,
  ordinal,
  type: "assistant_message",
  runId,
  text,
  streaming: false,
});

/** One mirror over the database, so an event and the pass after it see each other. */
const withMirror = <A, E>(
  body: (mirror: LinearAgentMirror.LinearAgentMirror["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    return yield* body(yield* LinearAgentMirror.LinearAgentMirror);
  }).pipe(Effect.provide(LinearAgentMirror.layer.pipe(Layer.provide(LinearAgentSessions.layer))));

describe("a new run in a finished chat session", () => {
  const firstRun = snapshot({
    runs: [{ id: "r1", ordinal: 1, status: "completed", startedAt: EPOCH }],
    items: [reasoning("t1", 1, "r1", "First"), finalAnswer("a1", 2, "r1", "Answer one")],
    requests: [],
  });
  const secondRun = snapshot({
    runs: [
      { id: "r1", ordinal: 1, status: "completed", startedAt: EPOCH },
      { id: "r2", ordinal: 2, status: "running", startedAt: EPOCH },
    ],
    items: [
      reasoning("t1", 1, "r1", "First"),
      finalAnswer("a1", 2, "r1", "Answer one"),
      reasoning("t2", 3, "r2", "Second"),
    ],
    requests: [],
  });
  const newRun = { kind: "run-created", threadId: "thread-1", runId: "r2", ordinal: 2 } as const;
  const bodies = (state: FakeState) => activities(state).map((a) => a.content["body"]);

  const finishFirstRun = (state: FakeState, over: Parameters<typeof seedSession>[0] = {}) =>
    Effect.gen(function* () {
      const store = yield* seedSession(over);
      yield* store.markMirrored("s1", "linked");
      yield* store.markMirrored("s1", "created:thought");
      state.threads.set("thread-1", firstRun);
      yield* reconcileAfterRestart("s1");
      assert.strictEqual((yield* store.getSession("s1"))?.state, "done");
      return store;
    });

  it.effect("makes the session work again and posts only the new run", () => {
    const state = makeState();
    return Effect.gen(function* () {
      const store = yield* finishFirstRun(state);
      state.threads.set("thread-1", secondRun);
      yield* withMirror((mirror) =>
        Effect.gen(function* () {
          yield* mirror.handleEvent(newRun);
          assert.strictEqual((yield* store.getSession("s1"))?.state, "working");
          yield* mirror.reconcileSession("s1");
        }),
      );
      assert.deepStrictEqual(bodies(state), ["Answer one", "Second"]);
    }).pipe(Effect.provide(inEnvironment(state)));
  });

  it.effect("does not post the earlier runs again after their mirror keys were pruned", () => {
    const state = makeState();
    return Effect.gen(function* () {
      const store = yield* finishFirstRun(state);
      yield* store.pruneFinished({ outboxBefore: 0, sessionsBefore: "9999-01-01T00:00:00.000Z" });
      assert.isFalse(yield* store.isMirrored("s1", "settle:r1"));

      state.threads.set("thread-1", secondRun);
      yield* withMirror((mirror) =>
        Effect.gen(function* () {
          yield* mirror.handleEvent(newRun);
          yield* mirror.reconcileSession("s1");
          yield* mirror.reconcileSession("s1");
        }),
      );
      assert.deepStrictEqual(bodies(state), ["Answer one", "Second"]);
      // Unlinking still ends it: the link marker was restored with the keys.
      assert.isTrue(yield* store.isMirrored("s1", "linked"));
    }).pipe(Effect.provide(inEnvironment(state)));
  });

  it.effect("ends a pruned attached session on unlink, and a new run does not reopen it", () => {
    const state = makeState();
    return Effect.gen(function* () {
      const store = yield* finishFirstRun(state, { origin: "attached" });
      yield* store.pruneFinished({ outboxBefore: 0, sessionsBefore: "9999-01-01T00:00:00.000Z" });
      state.threads.set("thread-1", { ...secondRun, issueLinked: false });
      yield* withMirror((mirror) =>
        Effect.gen(function* () {
          yield* mirror.handleEvent({ kind: "issue-synced", threadId: "thread-1", links: [] });
          yield* mirror.handleEvent(newRun);
          yield* mirror.reconcileSession("s1");
        }),
      );
      assert.strictEqual((yield* store.getSession("s1"))?.state, "ended");
      assert.deepStrictEqual(bodies(state), ["Answer one", "Unlinked in J4 Code"]);
    }).pipe(Effect.provide(inEnvironment(state)));
  });

  it.effect("ends an idle session when its issue is unlinked, once", () => {
    const state = makeState();
    return Effect.gen(function* () {
      const store = yield* finishFirstRun(state);
      state.threads.set("thread-1", asSnapshot({ ...firstRun, issueLinked: false }));
      const synced = { kind: "issue-synced", threadId: "thread-1", links: [] } as const;
      yield* withMirror((mirror) =>
        Effect.gen(function* () {
          yield* mirror.handleEvent(synced);
          yield* mirror.handleEvent(synced);
        }),
      );
      assert.strictEqual((yield* store.getSession("s1"))?.state, "ended");
      assert.deepStrictEqual(
        activities(state)
          .filter((a) => a.content["type"] === "response" && a.content["body"] !== "Answer one")
          .map((a) => a.content["body"]),
        ["Unlinked in J4 Code"],
      );
    }).pipe(Effect.provide(inEnvironment(state)));
  });

  it.effect("never brings back a session that ended", () => {
    const state = makeState();
    return Effect.gen(function* () {
      const store = yield* seedSession({ state: "ended" });
      state.threads.set("thread-1", secondRun);
      yield* withMirror((mirror) => mirror.handleEvent(newRun));
      assert.strictEqual((yield* store.getSession("s1"))?.state, "ended");
      assert.strictEqual(state.sent.length, 0);
    }).pipe(Effect.provide(inEnvironment(state)));
  });
});
