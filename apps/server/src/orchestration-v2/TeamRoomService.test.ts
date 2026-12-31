import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAdapter } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import {
  UNLIMITED_TURNS,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { OrchestrationEffectWorkerV2 } from "./EffectWorker.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProviderRuntimeRecoveryService } from "./ProviderRuntimeRecoveryService.ts";
import { PeerAdmission, PeerCreation } from "./PeerRoomDispatch.ts";
import { layerFromAdapters } from "./ProviderAdapterRegistry.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import type { ThreadLaunchInput } from "./ThreadLaunchService.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Room must never start a provider"),
} as ProviderAdapter["Service"];
const threadId = ThreadId.make("room");
const projectId = ProjectId.make("project:room");
const teamMembers = ["a", "b"].map((model) => ({ model, instanceId }));
it.live.each([
  "review",
  "round1-abstain",
  "stop",
  "partial",
  "failure",
  "restart",
  "delete",
  "lost-receipt",
  "missing-workspace",
  "unborn",
  "retry-write",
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
    const fs = yield* FileSystem.FileSystem;
    const workspaceFailure =
      scenario === "missing-workspace" || scenario === "unborn" || scenario === "retry-write";
    const directory =
      scenario === "partial" || workspaceFailure ? yield* fs.makeTempDirectoryScoped() : null;
    const worktreePath = scenario === "missing-workspace" ? `${directory}/missing` : directory;
    let detachedCommit: string | undefined;
    if (worktreePath && scenario === "unborn") {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* spawner.string(ChildProcess.make("git", ["init", "-q"], { cwd: worktreePath }));
    }
    if (worktreePath && !workspaceFailure) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const git = (...args: string[]) =>
        spawner.string(ChildProcess.make("git", args, { cwd: worktreePath }));
      yield* git("init", "-q");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--allow-empty",
        "-qm",
        "base",
      );
      yield* git("checkout", "-q", "--detach");
      detachedCommit = (yield* git("rev-parse", "HEAD")).trim();
    }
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
    const sql = yield* SqlClient.SqlClient;
    if (scenario === "retry-write") {
      yield* sql`CREATE TRIGGER fail_first_room_settlement BEFORE UPDATE ON orchestration_v2_projection_runs
        WHEN NEW.status = 'failed' AND EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_type='provider-turn.start' AND attempt_count=1)
        BEGIN SELECT RAISE(ABORT, 'transient write failure'); END`;
    }
    yield* worker.runOnce();
    if (scenario === "retry-write") {
      assert.equal((yield* read).runs[0]?.status, "starting");
      const pending =
        yield* sql`UPDATE orchestration_v2_effect_outbox SET available_at = created_at WHERE status='pending' AND attempt_count=1 RETURNING effect_type`;
      assert.lengthOf(pending, 1);
      yield* worker.runOnce();
    }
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
    if (workspaceFailure) {
      const failed = yield* read;
      assert.equal(failed.runs[0]?.status, "failed");
      assert.equal(failed.nodes[0]?.status, "failed");
      assert.equal(failed.attempts[0]?.status, "failed");
      yield* worker.drain();
      assert.isEmpty(launches);
      return;
    }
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
          : detachedCommit
            ? { type: "worktree", baseRef: detachedCommit }
            : { type: "root" },
      );
      assert.deepEqual(launch.linkOrigin, running.thread.linkOrigin);
      assert.include(launch.initialMessage!.text, 'round="1"');
    }
    const peers = running.thread.teamPeers!;
    assert.lengthOf(peers, 2);
    if (worktreePath) {
      assert.notEqual(peers[0]!.worktreePath, peers[1]!.worktreePath);
      for (const peer of peers) assert.notEqual(peer.worktreePath, worktreePath);
    }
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
    yield* reply(
      peers[1]!.threadId,
      scenario === "round1-abstain" ? "[NO_ADDITION]" : "second",
      scenario === "review" || scenario === "round1-abstain" ? "completed" : "failed",
    );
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
    else if (scenario === "round1-abstain") {
      assert.isUndefined(answers.find((i) => i.teamPeer?.round === 2));
      assert.equal(answers.find((i) => i.teamPeer?.childThreadId === peers[1]!.threadId)?.text, "");
    } else assert.isTrue(answers.some((i) => i.text.startsWith("Peer failed:")));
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
  }).pipe(
    Effect.provide(Layer.mergeAll(layer, NodeServices.layer, SqlitePersistence.layerMemory)),
    Effect.scoped,
  );
});

const turnsScenarios = [
  "timer",
  "queued",
  "converge",
  "max-turns",
  "unlimited",
  "stop",
  "review-failure",
  "revision-failure",
] as const;
it.live.each(turnsScenarios)("turns room %s", (scenario) => {
  let server: OrchestratorV2["Service"];
  const launches: ThreadLaunchInput[] = [];
  const layer = layerWithRegistry(
    { name: `turns-room-${scenario}` },
    layerFromAdapters([adapter]),
    {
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
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              branch: null,
              worktreePath:
                input.workspaceStrategy.type === "existing_worktree"
                  ? input.workspaceStrategy.worktreePath
                  : null,
              ...(input.toolOverrides ? { toolOverrides: input.toolOverrides } : {}),
              ...(input.linkOrigin ? { linkOrigin: input.linkOrigin } : {}),
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(Effect.provideService(PeerCreation, input.lineage));
          yield* server.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${input.commandId}:msg`),
            threadId: child,
            messageId: message.messageId!,
            text: message.text,
            attachments: message.attachments,
            modelSelection: input.modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          return {
            threadId: child,
            projection: yield* server.getThreadProjection(child),
            resumed: false,
          };
        }).pipe(Effect.orDie),
    },
  );

  return Effect.gen(function* () {
    server = yield* OrchestratorV2;
    const sink = yield* EventSinkV2;
    const worker = yield* OrchestrationEffectWorkerV2;
    const read = server.getThreadProjection(threadId);
    const waitFor = (matches: (event: OrchestrationV2DomainEvent) => boolean, count = 1) =>
      server
        .streamDomainEventsFrom(0)
        .pipe(Stream.filter(matches), Stream.take(count), Stream.runDrain);
    const reply = Effect.fnUntraced(function* (
      child: ThreadId,
      text: string,
      status: "running" | "completed" | "failed" = "completed",
    ) {
      const projection = yield* server.getThreadProjection(child);
      const run = projection.runs.at(-1)!;
      const attempt = projection.attempts.find((a) => a.id === run.activeAttemptId)!;
      const node = projection.nodes.find((n) => n.id === run.rootNodeId)!;
      const now = yield* DateTime.now;
      const base = {
        threadId: child,
        runId: run.id,
        nodeId: node.id,
        providerInstanceId: instanceId,
        occurredAt: now,
      };
      const completedAt = status === "running" ? null : now;
      yield* sink.write({
        events: [
          {
            ...base,
            id: EventId.make(`${run.id}:${status}:${text}`),
            type: "turn-item.updated",
            payload: {
              type: "assistant_message",
              id: TurnItemId.make(`item:${run.id}`),
              messageId: MessageId.make(`msg:${run.id}`),
              threadId: child,
              runId: run.id,
              nodeId: node.id,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status,
              title: null,
              startedAt: now,
              completedAt,
              updatedAt: now,
              streaming: status === "running",
              text,
            },
          },
          {
            ...base,
            id: EventId.make(`${run.id}:attempt:${status}`),
            type: "run-attempt.updated",
            payload: { ...attempt, status, startedAt: now, completedAt },
          },
          {
            ...base,
            id: EventId.make(`${run.id}:node:${status}`),
            type: "node.updated",
            payload: { ...node, status, startedAt: now, completedAt },
          },
          {
            ...base,
            id: EventId.make(`${run.id}:run:${status}`),
            type: "run.updated",
            payload: { ...run, status, startedAt: now, completedAt },
          },
        ],
      });
    });

    const cwd = yield* checkpointWorkspace("shared-turns");
    yield* server.dispatch({
      type: "thread.create",
      commandId: CommandId.make("turns-create"),
      threadId,
      projectId,
      title: "Turns Room",
      modelSelection: teamMembers[0]!,
      teamMembers,
      teamMode: "turns",
      ...(scenario === "timer" ? { teamDriverMinutes: 2 } : {}),
      teamMaxTurns:
        scenario === "queued" || scenario === "unlimited" || scenario === "stop"
          ? UNLIMITED_TURNS
          : 4,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const editedDriver = {
      ...teamMembers[0]!,
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    };
    if (scenario === "converge") {
      yield* server.dispatch({
        type: "thread.team.set",
        commandId: CommandId.make("update-driver-effort"),
        threadId,
        teamMembers: [editedDriver, teamMembers[1]!],
      });
    }
    yield* server.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("turns-send"),
      threadId,
      messageId: MessageId.make("turns-prompt"),
      text: "Build and verify feature X",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.runOnce();

    // Step 1: Driver starts first (never Reviewer concurrently).
    yield* waitFor(
      (event) =>
        event.threadId === threadId &&
        event.type === "thread.metadata-updated" &&
        event.payload.teamPeers?.length === 1,
    );
    assert.lengthOf(launches, 1);
    assert.deepEqual(launches[0]?.workspaceStrategy, {
      type: "existing_worktree",
      worktreePath: cwd,
    });
    assert.include(launches[0]!.initialMessage!.text, 'role="driver" turn="1"');
    if (scenario === "converge") {
      assert.deepEqual(launches[0]!.modelSelection, editedDriver);
      assert.deepEqual((yield* read).thread.modelSelection, teamMembers[0]);
    }
    const driverThreadId = (yield* read).thread.teamPeers![0]!.threadId;

    if (scenario === "stop") {
      yield* reply(driverThreadId, "editing file...", "running");
      yield* waitFor(
        (event) =>
          event.threadId === threadId &&
          event.type === "turn-item.updated" &&
          event.payload.type === "assistant_message" &&
          event.payload.text === "editing file...",
      );
      const running = yield* read;
      yield* server.dispatch({
        type: "run.interrupt",
        threadId,
        runId: running.runs[0]!.id,
        commandId: CommandId.make("turns-stop"),
      });
      yield* worker.drain();
      yield* waitFor(
        (event) =>
          event.threadId === driverThreadId &&
          event.type === "run.updated" &&
          event.payload.status === "interrupted",
      );
      const stopped = yield* read;
      assert.equal(stopped.runs[0]?.status, "interrupted");
      assert.lengthOf(launches, 1);
      assert.isFalse(stopped.turnItems.some((i) => i.type === "assistant_message" && i.streaming));
      return;
    }

    if (scenario === "queued") {
      yield* server.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued-request"),
        messageId: MessageId.make("queued-request"),
        threadId,
        text: "New priority: test Y",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal((yield* read).runs.at(-1)?.status, "queued");
      yield* reply(driverThreadId, "First pass");
      yield* waitFor(
        (e) =>
          e.threadId === threadId && e.type === "run.updated" && e.payload.status === "completed",
      );
      yield* worker.drain();
      yield* waitFor(
        (e) =>
          e.threadId === threadId && e.type === "run.updated" && e.payload.status === "starting",
      );
      yield* worker.runOnce();
      yield* waitFor((e) => e.threadId === driverThreadId && e.type === "run.created", 2);
      const next = yield* server.getThreadProjection(driverThreadId);
      assert.include(next.messages.at(-1)!.text, "New priority: test Y");
      assert.lengthOf(launches, 1);
      return;
    }
    if (scenario === "timer") {
      yield* reply(driverThreadId, "Partial edits", "running");
      yield* waitFor(
        (e) =>
          e.threadId === threadId &&
          e.type === "turn-item.updated" &&
          e.payload.type === "assistant_message" &&
          e.payload.text === "Partial edits",
      );
      yield* TestClock.adjust("2 minutes");
      yield* worker.drain();
    } else {
      yield* reply(driverThreadId, "Implemented feature X", "completed");
    }
    yield* waitFor(
      (event) =>
        event.threadId === threadId &&
        event.type === "thread.metadata-updated" &&
        event.payload.teamPeers?.length === 2,
    );
    assert.lengthOf(launches, 2);
    assert.deepEqual(launches[1]?.workspaceStrategy, {
      type: "existing_worktree",
      worktreePath: cwd,
    });
    assert.include(launches[1]!.initialMessage!.text, 'role="reviewer" turn="2"');
    if (scenario === "timer") {
      assert.include(launches[1]!.initialMessage!.text, "Partial edits");
      assert.include(launches[1]!.initialMessage!.text, "Driver time limit reached");
      return;
    }
    assert.include(launches[1]!.initialMessage!.text, "Implemented feature X");
    const reviewerThreadId = (yield* read).thread.teamPeers!.find(
      (p) => p.threadId !== driverThreadId,
    )!.threadId;

    const verifyFailure = Effect.gen(function* () {
      yield* waitFor(
        (event) =>
          event.threadId === threadId &&
          event.type === "run.updated" &&
          event.payload.status === "failed",
      );
      yield* worker.drain();
      const failed = yield* read;
      assert.equal(failed.nodes[0]?.status, "failed");
      assert.equal(failed.attempts[0]?.status, "failed");
      assert.isNull(failed.runs[0]?.checkpointId);
    });
    if (scenario === "review-failure") {
      yield* reply(reviewerThreadId, "review failed", "failed");
      return yield* verifyFailure;
    }
    // Reviewer raises an issue -> Driver runs Turn 3 on its persistent child thread.
    yield* reply(reviewerThreadId, "Bug: handle empty input", "completed");
    yield* waitFor((event) => event.threadId === driverThreadId && event.type === "run.created", 2);
    const driverProj3 = yield* server.getThreadProjection(driverThreadId);
    assert.include(driverProj3.messages.at(-1)!.text, 'role="driver" turn="3"');
    assert.include(driverProj3.messages.at(-1)!.text, "handle empty input");

    if (scenario === "revision-failure") {
      yield* reply(driverThreadId, "revision failed", "failed");
      return yield* verifyFailure;
    }
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(`${cwd}/README.md`, "driver edit");
    // Driver fixes issue -> Reviewer runs Turn 4.
    yield* reply(driverThreadId, "Fixed empty input check", "completed");
    yield* waitFor(
      (event) => event.threadId === reviewerThreadId && event.type === "run.created",
      2,
    );

    if (scenario === "unlimited") {
      assert.include(launches[0]!.initialMessage!.text, 'max_turns="unlimited"');
      for (let cycle = 3; cycle <= 5; cycle++) {
        yield* reply(reviewerThreadId, "Check another edge case");
        yield* waitFor(
          (event) => event.threadId === driverThreadId && event.type === "run.created",
          cycle,
        );
        yield* reply(driverThreadId, "Fixed");
        yield* waitFor(
          (event) => event.threadId === reviewerThreadId && event.type === "run.created",
          cycle,
        );
      }
    }

    if (scenario === "converge" || scenario === "unlimited") {
      yield* reply(reviewerThreadId, "[APPROVED] Looks great.", "completed");
    } else {
      // Still raising an issue at Turn 4 (= teamMaxTurns) must stop cleanly without Turn 5.
      yield* reply(reviewerThreadId, "One more nit to check next time", "completed");
    }

    yield* waitFor(
      (event) =>
        event.threadId === threadId &&
        event.type === "run.updated" &&
        event.payload.status === "completed",
    );
    yield* worker.drain();
    const final = yield* read;
    const store = yield* ProjectionStoreV2;
    const stable = yield* store.getThreadRecords(threadId, ["runs"], {
      forkSource: { point: { type: "latest_stable" } },
    });
    assert.equal(stable.runs[0]?.id, final.runs[0]?.id);
    const checkpoint = final.checkpoints.find((c) => c.id === stable.runs[0]?.checkpointId);
    assert.equal(checkpoint?.status, "ready");
    assert.equal(checkpoint?.scopeId, final.nodes[0]?.checkpointScopeId);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    assert.equal(
      yield* spawner.string(
        ChildProcess.make("git", ["show", `${checkpoint!.ref}:README.md`], { cwd }),
      ),
      "driver edit",
    );
    assert.equal(final.runs[0]?.status, "completed");
    assert.lengthOf(launches, 2);
    const items = final.turnItems.filter((i) => i.type === "assistant_message");
    if (scenario === "unlimited") {
      assert.lengthOf(final.thread.teamPeers!, 2);
      yield* server.dispatch({
        type: "thread.team.set",
        commandId: CommandId.make("clear-turns"),
        threadId,
        teamMembers: [],
      });
      const cleared = (yield* read).thread;
      assert.isEmpty(cleared.teamPeers);
      assert.deepEqual(cleared.modelSelection, final.thread.modelSelection);
      assert.equal(cleared.activeProviderThreadId, final.thread.activeProviderThreadId);
      yield* server.dispatch({
        type: "thread.team.set",
        commandId: CommandId.make("enable-team"),
        threadId,
        teamMembers,
        teamMode: "team",
      });
      assert.isEmpty((yield* read).thread.teamPeers);
      assert.lengthOf(items, 10);
      assert.equal(items.at(-1)?.teamPeer?.verdict, "approved");
      return;
    }
    assert.lengthOf(items, 4);
    assert.deepEqual(
      items.map((i) => [i.teamPeer?.role, i.teamPeer?.round, i.teamPeer?.verdict]),
      [
        ["driver", 1, undefined],
        ["reviewer", 2, "changes_requested"],
        ["driver", 3, undefined],
        ["reviewer", 4, scenario === "converge" ? "approved" : "changes_requested"],
      ],
    );
  }).pipe(
    Effect.provide(Layer.merge(layer, NodeServices.layer)),
    Effect.scoped,
    scenario === "timer" ? Effect.provide(TestClock.layer()) : (effect) => effect,
  );
});
