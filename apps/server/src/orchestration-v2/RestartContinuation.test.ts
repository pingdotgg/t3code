import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../serverSettings.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread:restart");
const runId = RunId.make("run:restart");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:restart");
const sessionId = ProviderSessionId.make("session:restart");
const attemptId = RunAttemptId.make("attempt:restart");
const now = DateTime.makeUnsafe("2026-10-03T12:00:00.000Z");

function makeProjection() {
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("restart-project"),
      providerInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
    runs: [
      {
        id: runId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6" },
        providerThreadId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "active",
      },
    ],
    providerSessions: [
      { id: sessionId, driver, providerInstanceId: instanceId, status: "running" },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn:restart"),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

const continuationDispatches = (
  projection: OrchestrationV2ThreadProjection,
  sourceRunId: RunId = runId,
  continuationPrompt?: string,
) =>
  Effect.gen(function* () {
    const dispatches: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
    yield* continueRestartedRun({ threadId, sourceRunId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            recoverDelegatedTask: () => Effect.void,
            dispatch: (command) => {
              if (command.type === "message.dispatch") dispatches.push(command);
              return Effect.succeed({ sequence: 0, storedEvents: [] });
            },
          }),
          ServerSettings.layerTest({
            continueThreadsAfterServerUpdate: true,
            ...(continuationPrompt === undefined ? {} : { continuationPrompt }),
          }),
        ),
      ),
    );
    return dispatches;
  });

const continuationTexts = (
  projection: OrchestrationV2ThreadProjection,
  continuationPrompt?: string,
) =>
  continuationDispatches(projection, runId, continuationPrompt).pipe(
    Effect.map((dispatches) => dispatches.map((command) => command.text)),
  );

const cutMidTurn = (extra: Record<string, unknown> = {}) => {
  const base = makeProjection();
  return {
    ...base,
    runs: [
      {
        ...base.runs[0]!,
        status: "cancelled",
        completedAt: now,
        userMessageId: MessageId.make("message:user"),
        ...extra,
      },
    ],
    providerTurns: [{ ...base.providerTurns[0]!, status: "cancelled" }],
  } as unknown as OrchestrationV2ThreadProjection;
};

it.effect("does not continue a cut /compact or /logout turn", () =>
  Effect.gen(function* () {
    for (const text of ["/compact", " /LOGOUT "]) {
      const texts = yield* continuationTexts({
        ...cutMidTurn(),
        messages: [{ id: MessageId.make("message:user"), text, attachments: [] }],
      } as unknown as OrchestrationV2ThreadProjection);
      assert.deepEqual(texts, [], text);
    }
    const texts = yield* continuationTexts({
      ...cutMidTurn(),
      messages: [{ id: MessageId.make("message:user"), text: "/compact later", attachments: [] }],
    } as unknown as OrchestrationV2ThreadProjection);
    assert.lengthOf(texts, 1);
  }),
);

it.effect("continues with the configured prompt first, and no account note", () =>
  Effect.gen(function* () {
    const prompt = "/poteto-mode Continue where you left off.";
    assert.deepEqual(yield* continuationTexts(cutMidTurn(), prompt), [
      `${prompt} Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.`,
    ]);
    const [withNote] = yield* continuationTexts(
      cutMidTurn({
        restartCancelledBackgroundWork: [{ kind: "subagent", label: "Background reviewer" }],
      }),
      prompt,
    );
    assert.isTrue(withNote!.startsWith(`${prompt} Your last turn was cut short`));
    assert.include(withNote!, "Background reviewer");
    assert.notInclude(withNote!, "usage limit");
  }),
);

it.effect(
  "carries the note forward when its continuation was cut before reaching the provider",
  () =>
    Effect.gen(function* () {
      const base = makeProjection();
      const original = {
        ...base.runs[0]!,
        id: RunId.make("run:original"),
        status: "completed",
        activeAttemptId: RunAttemptId.make("attempt:original"),
        restartCancelledBackgroundWork: [{ kind: "shell", label: "sleep 25 && echo DONE" }],
      };
      const projection = {
        ...base,
        runs: [
          original,
          {
            ...base.runs[0]!,
            ordinal: 2,
            status: "cancelled",
            restartContinuationOfRunId: original.id,
          },
        ],
        providerTurns: [
          {
            ...base.providerTurns[0]!,
            runAttemptId: original.activeAttemptId,
            status: "completed",
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const texts = yield* continuationTexts(projection);
      assert.lengthOf(texts, 1);
      assert.include(texts[0]!, "sleep 25 && echo DONE");
      assert.notInclude(texts[0]!, "Continue where");
    }),
);

it.effect("keeps the restart hold when a restarted /compact continuation is replayed", () =>
  Effect.gen(function* () {
    const compactionMessage = {
      id: MessageId.make("message:user"),
      role: "user",
      text: "/compact",
      attachments: [],
    };
    const continuationMessageId = MessageId.make(`message:restart-continuation:${runId}`);
    const runWith = (
      projection: OrchestrationV2ThreadProjection,
      replayed: boolean,
    ): Effect.Effect<"hold" | "resume"> =>
      continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(projection),
              recoverDelegatedTask: () => Effect.void,
              dispatch: () =>
                Effect.succeed({
                  sequence: 0,
                  storedEvents: [],
                  ...(replayed ? { replayed: true as const } : {}),
                }),
            }),
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          ),
        ),
        Effect.orDie,
      );

    assert.equal(
      yield* runWith(
        {
          ...cutMidTurn(),
          messages: [compactionMessage, { ...compactionMessage, id: continuationMessageId }],
        } as unknown as OrchestrationV2ThreadProjection,
        false,
      ),
      "hold",
    );
    assert.equal(
      yield* runWith(
        {
          ...cutMidTurn(),
          messages: [compactionMessage],
        } as unknown as OrchestrationV2ThreadProjection,
        true,
      ),
      "hold",
    );
  }),
);
