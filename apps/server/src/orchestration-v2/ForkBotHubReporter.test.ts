import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ForkBotHubReporter from "./ForkBotHubReporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const STARTED = DateTime.makeUnsafe("2026-12-01T18:00:00.000Z");
const FINISHED = DateTime.makeUnsafe("2026-12-01T18:02:00.000Z");
const THREAD_ID = ThreadId.make("thread:ops");
const RUN_ID = RunId.make("run:7");
const INSTANCE_ID = ProviderInstanceId.make("claude");

const message = (rest: Partial<OrchestrationV2ConversationMessage> = {}) =>
  ({ text: "Run your checks", ...rest }) as OrchestrationV2ConversationMessage;

describe("forkBotRunTrigger", () => {
  it("names a schedule, /here, another bot, or the user", () => {
    assert.deepStrictEqual(
      [
        message({ scheduledTaskId: ScheduledTaskId.make("task:1") }),
        message({ text: "  /here" }),
        message({ senderThreadId: ThreadId.make("thread:cfo") }),
        message({ text: "/hereafter is not a session" }),
        message(),
      ].map(ForkBotHubReporter.forkBotRunTrigger),
      ["scheduled", "here", "bot-sent", "user", "user"],
    );
  });
});

const run = (status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: RUN_ID,
  threadId: THREAD_ID,
  ordinal: 7,
  providerInstanceId: INSTANCE_ID,
  modelSelection: { instanceId: INSTANCE_ID, model: "test" },
  providerThreadId: null,
  userMessageId: MessageId.make("message:7"),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: STARTED,
  startedAt: STARTED,
  completedAt: status === "running" ? null : FINISHED,
  checkpointId: null,
  contextHandoffId: null,
});

describe("forkBotRunPost", () => {
  it("pairs a start and a finish on the run's own start, and says cancelled in the detail", () => {
    const post = (status: OrchestrationV2Run["status"], finished: boolean) =>
      ForkBotHubReporter.forkBotRunPost({
        botId: "ops-watch",
        run: run(status),
        trigger: "scheduled",
        finished,
      });
    const startedAt = DateTime.toEpochMillis(STARTED);
    assert.deepStrictEqual(post("running", false), {
      job_id: "t3.bot.ops-watch",
      started_at: startedAt,
      reporter: "t3",
      detail: "started · scheduled · run:7",
    });
    assert.deepStrictEqual(post("cancelled", true), {
      job_id: "t3.bot.ops-watch",
      started_at: startedAt,
      reporter: "t3",
      finished_at: DateTime.toEpochMillis(FINISHED),
      exit: "error",
      detail: "cancelled · scheduled · run:7",
    });
    assert.strictEqual(post("completed", true)?.exit, "ok");
    assert.strictEqual(post("waiting", true), null);
  });
});

const thread = {
  id: THREAD_ID,
  projectId: ProjectId.make("project:bots"),
  botId: "ops-watch",
} as OrchestrationV2AppThread;

const turnRunning = {
  type: "provider-turn.updated",
  id: EventId.make("event:turn"),
  threadId: THREAD_ID,
  runId: RUN_ID,
  occurredAt: STARTED,
  payload: {
    id: ProviderTurnId.make("turn:1"),
    providerThreadId: ProviderThreadId.make("provider-thread:1"),
    nodeId: NodeId.make("node:1"),
    runAttemptId: RunAttemptId.make("attempt:1"),
    nativeTurnRef: null,
    ordinal: 1,
    status: "running",
    startedAt: STARTED,
    completedAt: null,
  },
} as OrchestrationV2DomainEvent;

const runEnded = {
  type: "run.updated",
  id: EventId.make("event:run"),
  threadId: THREAD_ID,
  runId: RUN_ID,
  occurredAt: FINISHED,
  payload: run("completed"),
} as OrchestrationV2DomainEvent;

describe("ForkBotHubReporter", () => {
  it.effect("posts a run's start and finish once each, reading the bearer once", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const reads = yield* Queue.unbounded<void>();
      const posts: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
      const opReads: Array<ReadonlyArray<string>> = [];
      let current = run("running");
      const layer = ForkBotHubReporter.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: (_threadId, fields) =>
                ((fields as ReadonlyArray<string>).includes("runs")
                  ? Queue.offer(reads, undefined)
                  : Effect.void
                ).pipe(
                  Effect.as({
                    thread,
                    runs: [current],
                    messages: [
                      message({
                        id: MessageId.make("message:7"),
                        scheduledTaskId: ScheduledTaskId.make("task:1"),
                      }),
                    ],
                  } as never),
                ),
            }),
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: (input) =>
                Effect.sync(() => {
                  opReads.push(input.args);
                  return { stdout: "secret-token\n", code: 0 } as never;
                }),
            }),
            ServerSettings.layerTest({
              forkBotHubUrl: "https://hub.example/",
              forkBotHubBearer: "op://Vault/Hub/credential",
            }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.sync(() => {
                  posts.push({
                    url: request.url,
                    auth: request.headers.authorization,
                    body:
                      request.body._tag === "Uint8Array"
                        ? JSON.parse(new TextDecoder().decode(request.body.body))
                        : null,
                  });
                  return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
                }),
              ),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const reporter = yield* ForkBotHubReporter.ForkBotHubReporter;
        yield* reporter.start();
        yield* Queue.offerAll(events, [turnRunning, turnRunning]);
        yield* Queue.take(reads);
        yield* reporter.drain;
        current = run("completed");
        yield* Queue.offerAll(events, [runEnded, runEnded]);
        yield* Queue.take(reads);
        yield* reporter.drain;
      }).pipe(Effect.provide(layer), Effect.scoped);
      assert.deepStrictEqual(opReads, [["read", "op://Vault/Hub/credential"]]);
      assert.deepStrictEqual(
        posts.map((post) => [post.url, post.auth, (post.body as { detail: string }).detail]),
        [
          ["https://hub.example/ingest/run", "Bearer secret-token", "started · scheduled · run:7"],
          [
            "https://hub.example/ingest/run",
            "Bearer secret-token",
            "completed · scheduled · run:7",
          ],
        ],
      );
    }),
  );
});
