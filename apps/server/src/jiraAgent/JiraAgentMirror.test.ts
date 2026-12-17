import { assert, it } from "@effect/vitest";
import type { PipelineRun } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeLayers, makeState, texts, type FakeState } from "../../testkit/JiraAgentFakes.ts";
import type { HostThreadSnapshot } from "./JiraAgentHost.ts";
import * as JiraAgentMirror from "./JiraAgentMirror.ts";
import * as JiraAgentSessions from "./JiraAgentSessions.ts";
import { JiraAgentStore } from "./JiraAgentStore.ts";
import { FINAL_LIMIT } from "./mirrorPlan.ts";

const EPOCH = "1970-01-01T00:00:00.000Z";
const PR = "https://github.com/a/b/pull/7";

const asSnapshot = (value: unknown) => value as HostThreadSnapshot;
const asRun = (value: unknown) => value as PipelineRun;

const seedSession = Effect.fn("seedSession")(function* (
  over: Partial<Parameters<JiraAgentStore["Service"]["insertSession"]>[0]> = {},
) {
  const store = yield* JiraAgentStore;
  yield* store.insertSession({
    sessionId: "s1",
    accountId: null,
    issueKey: "ENG-1",
    issueId: "10001",
    projectKey: "ENG",
    kind: "thread",
    threadId: "thread-1",
    pipelineRunId: null,
    state: "working",
    startedBy: "assignment",
    triggerPersonId: "user-1",
    triggerPersonName: "Ada",
    pending: [],
    meta: { epoch: 0 },
    lastActivityAt: EPOCH,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    ...over,
  });
  yield* store.markMirrored("s1", "linked");
  return store;
});

/** A server restart: a new mirror with no memory over the same database. */
const reconcileAfterRestart = (sessionId: string) =>
  Effect.gen(function* () {
    const mirror = yield* JiraAgentMirror.JiraAgentMirror;
    yield* mirror.reconcileSession(sessionId);
  }).pipe(Effect.provide(JiraAgentMirror.layer.pipe(Layer.provide(JiraAgentSessions.layer))));

const inEnvironment = (state: FakeState) => makeLayers(state).base;

it.effect("posts a chat's final answer once, truncated, and ends the session done", () => {
  const state = makeState();
  const answer = `${"a".repeat(FINAL_LIMIT + 500)}TAIL`;
  state.threads.set(
    "thread-1",
    asSnapshot({
      projectId: "project-1",
      runs: [{ id: "run-a", ordinal: 1, status: "completed", startedAt: EPOCH }],
      items: [
        {
          id: "item-final",
          ordinal: 1,
          type: "assistant_message",
          runId: "run-a",
          text: answer,
          streaming: false,
        },
      ],
      requests: [],
      pullRequestUrls: [],
      issueLinked: true,
    }),
  );
  return Effect.gen(function* () {
    const store = yield* seedSession();
    yield* reconcileAfterRestart("s1");

    const finals = state.sent.filter((row) => row.spec.kind === "final");
    assert.strictEqual(finals.length, 1);
    const final = finals[0]!.spec.markdown;
    assert.notInclude(final, "TAIL");
    assert.include(final, "(truncated, full text in J4 Code)");
    assert.include(final, "[Open in J4 Code](https://j4.example.com/env-1/thread-1)");
    assert.isAtMost(/a+/u.exec(final)![0].length, FINAL_LIMIT);
    assert.strictEqual((yield* store.getSession("s1"))?.state, "done");
    assert.strictEqual(state.calls.filter((call) => call.name === "api.transition").length, 0);

    const rows = state.sent.length;
    yield* reconcileAfterRestart("s1");
    yield* reconcileAfterRestart("s1");
    assert.strictEqual(state.sent.length, rows);
  }).pipe(Effect.provide(inEnvironment(state)));
});

it.effect("asks a pipeline gate once, then posts the summary with its pull requests once", () => {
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
      steps: [step(0, { status: "completed", attempt: 1, outputPreview: "A plan" }), step(1, {})],
      ...over,
    });
  state.runs.set("run-1", runWith({}));
  state.threads.set(
    "parent-1",
    asSnapshot({
      projectId: "project-1",
      runs: [],
      items: [],
      requests: [],
      pullRequestUrls: [PR],
      issueLinked: true,
    }),
  );
  return Effect.gen(function* () {
    const store = yield* seedSession({
      kind: "pipeline",
      threadId: "parent-1",
      pipelineRunId: "run-1",
    });
    yield* reconcileAfterRestart("s1");
    yield* reconcileAfterRestart("s1");

    const questions = state.sent.filter((row) => row.spec.kind === "question");
    assert.strictEqual(questions.length, 1);
    assert.isTrue(questions[0]!.spec.mention);
    assert.include(questions[0]!.spec.markdown, 'Step 2/2 "Build" is ready to continue.');
    assert.include(questions[0]!.spec.markdown, "1. Continue\n2. Skip step\n3. Cancel run");
    const waiting = yield* store.getSession("s1");
    assert.strictEqual(waiting?.state, "awaiting-input");
    assert.deepInclude(waiting?.pending[0], { kind: "gate", runId: "run-1", stepIndex: 1 });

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

    const summaries = texts(state).filter((text) => text.includes("Pipeline **Review** finished."));
    assert.strictEqual(summaries.length, 1);
    assert.include(summaries[0], "Built it");
    assert.include(summaries[0], `Pull request: ${PR}`);
    const done = yield* store.getSession("s1");
    assert.strictEqual(done?.state, "done");
    assert.strictEqual(done?.pending.length, 0);
  }).pipe(Effect.provide(inEnvironment(state)));
});
