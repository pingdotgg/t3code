import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  materializeReplayTranscriptWorkspace,
  readProviderReplayTranscript,
} from "@t3tools/provider-testing/replayTranscript";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { ProviderAdapterRegistryV2 } from "../ProviderAdapterRegistry.ts";
import {
  CODEX_MODEL_SELECTION,
  TURN_INTERRUPT_PROMPT,
  WORKSPACE_NEVER_POLICY,
} from "../testkit/fixtures/shared.ts";
import * as CodexAdapterV2Testkit from "./CodexAdapterV2.testkit.ts";
import { CODEX_DRIVER_KIND } from "./CodexAdapterV2.ts";

it.effect("stops a queued Codex turn that enters capacity retry while Stop waits", () =>
  Effect.gen(function* () {
    const recorded = yield* readProviderReplayTranscript(
      new URL("../testkit/fixtures/turn_interrupt/codex_transcript.ndjson", import.meta.url),
    );
    const acknowledgement = recorded.entries.findIndex(
      (entry) => entry.type === "emit_inbound" && entry.label === "turn/start",
    );
    const ack = recorded.entries[acknowledgement];
    const terminal = recorded.entries.find(
      (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed",
    );
    if (
      ack?.type !== "emit_inbound" ||
      !Predicate.isObject(ack.frame) ||
      !Predicate.isObject(ack.frame.result) ||
      !Predicate.isObject(ack.frame.result.turn) ||
      typeof ack.frame.result.turn.id !== "string" ||
      terminal?.type !== "emit_inbound" ||
      !Predicate.isObject(terminal.frame) ||
      !Predicate.isObject(terminal.frame.params)
    ) {
      return yield* Effect.die(
        "The Codex Stop replay must include a turn acknowledgement and terminal.",
      );
    }
    const nativeTurn = ack.frame.result.turn;
    const nativeTurnId = ack.frame.result.turn.id;
    const cwd = "/workspace";
    const transcript = yield* CodexAdapterV2Testkit.CodexOrchestratorReplayHarness.decodeTranscript(
      materializeReplayTranscriptWorkspace(
        {
          ...recorded,
          entries: [
            ...recorded.entries.slice(0, acknowledgement),
            {
              ...ack,
              frame: { ...ack.frame, result: { turn: { ...nativeTurn, startedAt: null } } },
            },
            {
              ...terminal,
              afterMs: 1_000,
              frame: {
                ...terminal.frame,
                params: {
                  ...terminal.frame.params,
                  turn: {
                    ...nativeTurn,
                    startedAt: null,
                    status: "failed",
                    error: { message: "At capacity", codexErrorInfo: "serverOverloaded" },
                  },
                },
              },
            },
          ],
        },
        cwd,
      ),
    );
    yield* Effect.gen(function* () {
      const modelSelection = CODEX_MODEL_SELECTION;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        ...WORKSPACE_NEVER_POLICY,
        cwd,
      });
      const registry = yield* ProviderAdapterRegistryV2;
      const adapter = yield* registry.get(modelSelection.instanceId);
      const threadId = ThreadId.make("queued-capacity-stop");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("queued-capacity-stop"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const terminalEvent = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("queued-capacity-stop"),
          title: "Replay fixture: turn_interrupt",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: runtimePolicy.runtimeMode,
          interactionMode: runtimePolicy.interactionMode,
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("queued-capacity-stop"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("queued-capacity-stop"),
        rootNodeId: NodeId.make("queued-capacity-stop"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("queued-capacity-stop"),
          text: TURN_INTERRUPT_PROMPT,
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: CODEX_DRIVER_KIND,
        nativeTurnId,
      });
      const stop = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      assert.isTrue((yield* Fiber.join(stop))._tag === "Success");
      assert.nestedPropertyVal(yield* Fiber.join(terminalEvent), "value.status", "interrupted");
    }).pipe(Effect.provide(CodexAdapterV2Testkit.layer({ transcript })));
  }).pipe(
    Effect.scoped,
    Effect.provide([IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer]),
  ),
);
