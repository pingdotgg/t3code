import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { ProviderAdapterV2 } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { OrchestrationEffectWorkerV2 } from "./EffectWorker.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProviderRuntimeRecoveryService } from "./ProviderRuntimeRecoveryService.ts";
import { PeerAdmission, PeerCreation } from "./PeerRoomDispatch.ts";
import { layerFromAdapters } from "./ProviderAdapterRegistry.ts";
import { layerWithRegistry } from "./testkit/ProviderReplayHarness.ts";
import type { ThreadLaunchInput } from "./ThreadLaunchService.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Room must never start a provider"),
} as ProviderAdapterV2["Service"];
const threadId = ThreadId.make("room");
const projectId = ProjectId.make("project:room");
const teamMembers = ["a", "b"].map((model) => ({ model, instanceId }));
it.live.each([
  "review",
  "stop",
  "partial",
  "failure",
  "restart",
  "delete",
  "lost-receipt",
] as const)("peer room %s", (scenario) => {
  let server: OrchestratorV2["Service"];
  const launches: ThreadLaunchInput[] = [];
  const layer = layerWithRegistry({ name: "peer-room" }, layerFromAdapters([adapter]), {
    runEffectWorker: false,
    peerLaunch: (input) =>
      Effect.gen(function* () {
        launches.push(input);
        const child = input.threadId!;
        const message = input.initialMessage!;
        yield* server
          .dispatch({
            type: "thread.create",
            commandId: input.commandId,
            threadId: child,
            projectId,
            title: input.title,
            ...(input.linkOrigin ? { linkOrigin: input.linkOrigin } : {}),
            ...(input.toolOverrides ? { toolOverrides: input.toolOverrides } : {}),
            modelSelection: input.modelSelection,
            branch: null,
            worktreePath:
              input.workspaceStrategy.type === "worktree"
                ? `/tmp/${child}`
                : input.workspaceStrategy.type === "existing_worktree"
                  ? input.workspaceStrategy.worktreePath
                  : null,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.provideService(PeerCreation, input.lineage));
        const busy = scenario === "stop" && input.modelSelection.model === teamMembers[0]!.model;
        if (busy)
          yield* server.dispatch({
            type: "message.dispatch",
            threadId: child,
            commandId: CommandId.make("independent"),
            messageId: MessageId.make("independent"),
            text: "independent",
            attachments: [],
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });
        yield* server.dispatch({
          type: "message.dispatch",
          threadId: child,
          commandId: CommandId.make(input.commandId + ":msg"),
          messageId: message.messageId!,
          text: message.text,
          attachments: message.attachments,
          dispatchMode: busy ? { type: "start_immediately" } : { type: "defer_start" },
          createdBy: "agent",
          creationSource: "server",
        });
        if (scenario === "lost-receipt")
          return yield* Effect.die("projection unavailable after commit");
        return {
          threadId: child,
          projection: yield* server.getThreadProjection(child),
          resumed: false,
        };
      }).pipe(Effect.orDie),
  });
  return Effect.gen(function* () {
    server = yield* OrchestratorV2;
    const worker = yield* OrchestrationEffectWorkerV2;
    const sink = yield* EventSinkV2;
    const worktreePath = scenario === "partial" ? "/tmp/moved-room" : null;
    const branch = scenario === "review" ? "main" : null;
    yield* server.dispatch({
      type: "thread.create",
      threadId,
      projectId,
      commandId: CommandId.make("room:create"),
      title: "Peers",
      linkOrigin: { sessionId: "link-test", label: "test" },
      toolOverrides: { mcpServers: { test: false } },
      modelSelection: teamMembers[0]!,
      teamMembers,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch,
      worktreePath,
      createdBy: "user",
      creationSource: "web",
    });
    yield* server.dispatch({
      type: "message.dispatch",
      threadId,
      commandId: CommandId.make("room:send"),
      messageId: MessageId.make("prompt"),
      text: "question",
      attachments:
        scenario === "delete"
          ? [
              {
                type: "file",
                id: "shared_file",
                name: "notes.txt",
                sizeBytes: 8,
                mimeType: "text/plain",
              },
            ]
          : [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const read = server.getThreadProjection(threadId);
    if (scenario === "stop") {
      const clear = yield* server
        .dispatch({
          type: "thread.team.set",
          threadId,
          commandId: CommandId.make("early-clear"),
          teamMembers: [],
        })
        .pipe(Effect.result);
      assert.equal(clear._tag, "Failure");
    }
    yield* worker.runOnce();
    const waitFor = (matches: (event: OrchestrationV2DomainEvent) => boolean, count = 1) =>
      server
        .streamDomainEventsFrom(0)
        .pipe(Stream.filter(matches), Stream.take(count), Stream.runDrain);
    const finished = (count = 1) =>
      waitFor(
        (event) =>
          event.threadId === threadId &&
          event.type === "run.updated" &&
          (event.payload.status === "completed" || event.payload.status === "failed"),
        count,
      );
    if (scenario === "lost-receipt") {
      yield* finished();
      assert.equal((yield* read).runs[0]?.status, "failed");
      assert.lengthOf(launches, 2);
      for (const launch of launches)
        assert.equal(
          (yield* server.getThreadProjection(launch.threadId!)).runs[0]?.status,
          "interrupted",
        );
      return;
    }
    yield* waitFor(
      (event) =>
        event.threadId === threadId &&
        event.type === "thread.metadata-updated" &&
        event.payload.teamPeers?.length === 2,
    );
    const running = yield* read;
    assert.equal(running.runs[0]?.status, "running");
    assert.isNull(running.thread.activeProviderThreadId);
    assert.isEmpty(running.providerSessions);
    assert.lengthOf(launches, 2);
    for (const launch of launches) {
      assert.deepEqual(
        launch.workspaceStrategy,
        branch
          ? { type: "worktree", baseRef: branch }
          : worktreePath
            ? { type: "existing_worktree", worktreePath }
            : { type: "root" },
      );
      assert.deepEqual(launch.linkOrigin, running.thread.linkOrigin);
      assert.include(launch.initialMessage!.text, 'round="1"');
    }
    const peers = running.thread.teamPeers!;
    assert.lengthOf(peers, 2);
    assert.deepEqual((yield* server.getThreadShell(threadId))?.teamPeers, peers);
    const items = running.turnItems.filter((i) => i.type === "assistant_message");
    assert.lengthOf(items, 2);
    assert.isTrue(items.every((i) => i.streaming && i.teamPeer?.round === 1));
    if (scenario === "restart") {
      yield* (yield* ProviderRuntimeRecoveryService).reconcile("startup");
      assert.equal((yield* read).runs[0]?.status, "cancelled");
      return;
    }
    if (scenario === "delete") {
      yield* server.dispatch({
        type: "thread.delete",
        threadId,
        commandId: CommandId.make("delete"),
      });
      yield* waitFor(
        (event) =>
          event.threadId !== threadId &&
          event.type === "run.updated" &&
          event.payload.status === "interrupted",
        2,
      );
      const store = yield* ProjectionStoreV2;
      assert.deepEqual(yield* store.sharedMessageAttachmentIds(threadId, ["shared_file"]), [
        "shared_file",
      ]);
      for (const peer of peers)
        assert.equal(
          (yield* server.getThreadProjection(peer.threadId)).runs[0]?.status,
          "interrupted",
        );
      yield* server.dispatch({
        type: "thread.delete",
        threadId: peers[0]!.threadId,
        commandId: CommandId.make("delete-first"),
      });
      assert.deepEqual(
        yield* store.sharedMessageAttachmentIds(peers[1]!.threadId, ["shared_file"]),
        [],
      );
      return;
    }
    if (scenario === "stop") {
      yield* server.dispatch({
        type: "run.interrupt",
        threadId,
        runId: running.runs[0]!.id,
        commandId: CommandId.make("stop"),
      });
      // A stale sender can arrive before the Stop job has reached the coordinator.
      const child = peers.find((p) => p.modelSelection.model === teamMembers[1]!.model)!.threadId;
      yield* server
        .dispatch({
          type: "message.dispatch",
          threadId: child,
          commandId: CommandId.make("late"),
          messageId: MessageId.make("late"),
          text: "late",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.provideService(PeerAdmission, {
            threadId,
            runId: running.runs[0]!.id,
            activeAttemptId: running.attempts[0]!.id,
            branch,
            worktreePath,
            projectId,
            childPath: null,
          }),
          Effect.exit,
        );
      assert.lengthOf((yield* server.getThreadProjection(child)).messages, 1);
      yield* worker.drain();
      yield* waitFor(
        (event) =>
          event.threadId !== threadId &&
          event.type === "run.updated" &&
          (event.payload.status === "cancelled" || event.payload.status === "interrupted"),
        2,
      );
      const stopped = yield* read;
      assert.equal(stopped.runs[0]?.status, "interrupted");
      assert.isFalse(stopped.turnItems.some((i) => i.type === "assistant_message" && i.streaming));
      for (const peer of peers)
        assert.deepEqual(
          (yield* server.getThreadProjection(peer.threadId)).runs.map((r) => r.status),
          peer.threadId === child ? ["interrupted"] : ["preparing", "cancelled"],
        );
      return;
    }
    const reply = Effect.fn("test.reply")(function* (
      child: ThreadId,
      text: string,
      status: "completed" | "failed" | "running",
    ) {
      const projection = yield* server.getThreadProjection(child);
      assert.equal(projection.thread.lineage.relationshipToParent, "peer");
      const run = projection.runs.at(-1)!;
      const now = yield* DateTime.now;
      const base = { threadId: child, runId: run.id, occurredAt: now };
      const completedAt = status === "running" ? null : now;
      yield* sink.write({
        events: [
          {
            ...base,
            id: EventId.make(run.id + status + "item"),
            type: "turn-item.updated",
            payload: {
              type: "assistant_message",
              id: TurnItemId.make(run.id + "reply"),
              threadId: child,
              runId: run.id,
              messageId: MessageId.make(run.id + "reply"),
              text,
              streaming: !completedAt,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status,
              title: null,
              startedAt: now,
              updatedAt: now,
              completedAt,
            },
          },
          {
            ...base,
            id: EventId.make(run.id + status),
            type: "run.updated",
            payload: { ...run, status, startedAt: now, completedAt },
          },
        ],
      });
    });
    yield* reply(peers[0]!.threadId, "partial text", "running");
    yield* waitFor(
      (event) =>
        event.threadId === threadId &&
        event.type === "turn-item.updated" &&
        event.payload.type === "assistant_message" &&
        event.payload.text === "partial text",
    );
    assert.isTrue(
      (yield* read).turnItems.some(
        (i) => i.type === "assistant_message" && i.text === "partial text" && i.streaming,
      ),
    );
    yield* reply(peers[0]!.threadId, "first", scenario === "failure" ? "failed" : "completed");
    yield* reply(peers[1]!.threadId, "second", scenario === "review" ? "completed" : "failed");
    const secondDispatch = waitFor(
      (event) => event.threadId !== threadId && event.type === "run.created",
      4,
    );
    if (scenario === "review") {
      yield* secondDispatch;
      for (const [index, peer] of peers.entries()) {
        const projection = yield* server.getThreadProjection(peer.threadId);
        assert.lengthOf(projection.runs, 2);
        const prompt = projection.messages.at(-1)!.text;
        assert.include(prompt, 'round="2"');
        assert.include(prompt, "first");
        assert.include(prompt, "second");
        yield* reply(peer.threadId, index ? "[NO_ADDITION]" : "refined", "completed");
      }
    }
    yield* finished();
    const final = yield* read;
    const expected = scenario === "failure" ? "failed" : "completed";
    assert.equal(final.runs[0]?.status, expected);
    assert.equal(final.nodes[0]?.status, expected);
    assert.equal(final.attempts[0]?.status, expected);
    const answers = final.turnItems.filter((i) => i.type === "assistant_message");
    assert.lengthOf(answers, scenario === "review" ? 3 : 2);
    assert.isTrue(answers.every((i) => !i.streaming && i.text !== "[NO_ADDITION]"));
    assert.lengthOf(launches, 2);
    if (scenario === "review")
      assert.equal(answers.find((i) => i.teamPeer?.round === 2)?.text, "refined");
    else assert.isTrue(answers.some((i) => i.text.startsWith("Peer failed:")));
    if (scenario === "partial") {
      yield* server.dispatch({
        type: "thread.tool-overrides.set",
        threadId,
        commandId: CommandId.make("reset-tools"),
        toolOverrides: {},
      });
      yield* server.dispatch({
        type: "thread.interaction-mode.set",
        threadId,
        commandId: CommandId.make("plan"),
        interactionMode: "plan",
      });
      yield* server.dispatch({
        type: "thread.runtime-mode.set",
        threadId,
        commandId: CommandId.make("restrict"),
        runtimeMode: "approval-required",
      });
      yield* server.dispatch({
        type: "message.dispatch",
        threadId,
        commandId: CommandId.make("followup"),
        messageId: MessageId.make("followup"),
        text: "follow-up",
        freshContext: true,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.runOnce();
      yield* secondDispatch;
      for (const peer of peers) {
        const projection = yield* server.getThreadProjection(peer.threadId);
        assert.lengthOf(projection.runs, 2);
        assert.isTrue(projection.runs.at(-1)?.freshContext);
        assert.deepEqual(projection.thread.toolOverrides, {});
        assert.equal(projection.thread.runtimeMode, "approval-required");
        assert.equal(projection.thread.interactionMode, "plan");
        assert.include(projection.messages.at(-1)!.text, "follow-up");
        yield* reply(peer.threadId, "", "completed");
      }
      yield* finished(2);
      assert.equal((yield* read).runs.at(-1)?.status, "completed");
      assert.lengthOf(launches, 2);
      yield* server.dispatch({
        type: "thread.metadata.update",
        threadId,
        commandId: CommandId.make("move-room"),
        worktreePath: "/tmp/new-room",
      });
      assert.isEmpty((yield* read).thread.teamPeers);
    }
  }).pipe(Effect.provide(layer));
});
