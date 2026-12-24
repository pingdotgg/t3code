import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as AgentBridgeHub from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { createAttachmentId } from "../../attachmentStore.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";

import { harness, instanceId, threadId, watch } from "../../../testkit/AgentBridgeHarness.ts";

it.effect("delivers user messages to the bridge once and completes on a finishing reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, layer, start } = yield* harness("agent-bridge-reply");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const runId = yield* start();

        const first = yield* hub.takeInbox(instanceId);
        assert.deepEqual(
          first.map((task) => [task.threadId, task.messages.map((message) => message.text)]),
          [[threadId, ["Draft the launch post"]]],
        );
        assert.lengthOf(yield* hub.takeInbox(instanceId), 0);

        const posted = yield* watch(
          (event) => event.type === "message.updated" && event.payload.role === "assistant",
        );
        assert.deepEqual(yield* hub.reply({ instanceId, threadId, text: "On it.", done: false }), {
          completed: false,
          unreadMessages: 0,
        });
        yield* Fiber.join(posted);
        const working = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(working.runs[0]?.status, "running");
        assert.deepEqual(
          working.messages.filter((message) => message.role === "assistant").map((m) => m.text),
          ["On it."],
        );

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Make it shorter",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        assert.deepEqual(
          yield* hub.reply({ instanceId, threadId, text: "Draft ready.", done: true }),
          { completed: false, unreadMessages: 1 },
        );
        const steered = yield* hub.takeInbox(instanceId);
        assert.deepEqual(
          steered.flatMap((task) => task.messages.map((message) => message.text)),
          ["Make it shorter"],
        );

        const settled = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === runId &&
            event.payload.status !== "running",
        );
        assert.deepEqual(yield* hub.reply({ instanceId, threadId, text: "Shorter.", done: true }), {
          completed: true,
          unreadMessages: 0,
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        const done = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(done.runs[0]?.status, "completed");
        assert.deepEqual(
          done.messages.filter((message) => message.role === "assistant").map((m) => m.text),
          ["On it.", "Draft ready.", "Shorter."],
        );

        const late = yield* hub
          .reply({ instanceId, threadId, text: "One more thing", done: false })
          .pipe(Effect.flip);
        assert.equal(late._tag, "AgentBridgeNoOpenTaskError");
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(AgentBridgeHub.layer)),
);

it.effect(
  "routes two outstanding tasks to their original threads even when replies arrive in reverse order",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, layer, start } = yield* harness("agent-bridge-overlap");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const second = ThreadId.make("thread:second");
          const firstRun = yield* start(threadId, "Task A");
          const secondRun = yield* start(second, "Task B");
          const inbox = yield* hub.takeInbox(instanceId);
          assert.sameDeepMembers(
            inbox.map((task) => [task.threadId, task.messages.map((message) => message.text)]),
            [
              [threadId, ["Task A"]],
              [second, ["Task B"]],
            ],
          );
          for (const [id, runId, text] of [
            [second, secondRun, "Result B"],
            [threadId, firstRun, "Result A"],
          ] as const) {
            const settled = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === runId &&
                event.payload.status === "completed",
            );
            yield* hub.reply({ instanceId, threadId: id, text, done: true });
            yield* Fiber.join(settled);
            yield* worker.drain();
            const projection = yield* orchestrator.getThreadProjection(id);
            assert.deepEqual(
              projection.messages
                .filter((message) => message.role === "assistant")
                .map((message) => message.text),
              [text],
            );
          }
          assert.deepEqual(yield* hub.takeInbox(instanceId), []);
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(AgentBridgeHub.layer)),
);

it.effect("refuses a reply after the user stops the task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, layer, start } = yield* harness("agent-bridge-interrupt");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const runId = yield* start();
        const interrupted = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" && event.payload.status === "interrupted",
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId,
        });
        yield* worker.drain();
        yield* Fiber.join(interrupted);

        const late = yield* hub
          .reply({ instanceId, threadId, text: "Done!", done: true })
          .pipe(Effect.flip);
        assert.equal(late._tag, "AgentBridgeTaskInterruptedError");
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(AgentBridgeHub.layer)),
);

it.effect("answers a shared conversation's turn with preloaded replies, not the inbox", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, layer, start } = yield* harness("agent-bridge-share");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* hub.preload({ instanceId, threadId, replies: ["Here is a draft.", "Want edits?"] });
        const answered = yield* watch(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        );
        yield* start();
        yield* Fiber.join(answered);
        yield* worker.drain();

        assert.lengthOf(yield* hub.takeInbox(instanceId), 0);
        const done = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(done.runs[0]?.status, "completed");
        assert.deepEqual(
          done.messages.map((message) => [message.role, message.text]),
          [
            ["user", "Draft the launch post"],
            ["assistant", "Here is a draft."],
            ["assistant", "Want edits?"],
          ],
        );
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(AgentBridgeHub.layer)),
);

it.effect(
  "returns the user's approval decision to the open task and cancels a card left open",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, layer, start } = yield* harness("agent-bridge-approval");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const runId = yield* start();
          yield* hub.takeInbox(instanceId);

          const shown = yield* watch(
            (event) =>
              event.type === "runtime-request.updated" && event.payload.status === "pending",
          );
          const { requestId } = yield* hub.requestApproval({
            instanceId,
            threadId,
            action: "Send the launch email to jane@acme.com",
            reason: undefined,
          });
          yield* Fiber.join(shown);

          const answered = yield* watch(
            (event) =>
              event.type === "runtime-request.updated" &&
              event.payload.id === requestId &&
              event.payload.status === "resolved",
          );
          yield* orchestrator.dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("decline"),
            threadId,
            requestId,
            decision: "decline",
            feedback: "Send it to bob@acme.com instead",
          });
          yield* worker.drain();
          yield* Fiber.join(answered);
          assert.deepEqual(
            (yield* hub.takeInbox(instanceId)).flatMap((task) => task.messages.map((m) => m.text)),
            ["Declined: Send the launch email to jane@acme.com\n\nSend it to bob@acme.com instead"],
          );

          const left = yield* hub.requestApproval({
            instanceId,
            threadId,
            action: "Send the launch email to bob@acme.com",
            reason: undefined,
          });
          const cancelled = yield* watch(
            (event) =>
              event.type === "runtime-request.updated" &&
              event.payload.id === left.requestId &&
              event.payload.status === "cancelled",
          );
          const settled = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === runId &&
              event.payload.status !== "running",
          );
          yield* hub.reply({ instanceId, threadId, text: "Skipped sending.", done: true });
          yield* Fiber.join(cancelled);
          yield* Fiber.join(settled);
          yield* worker.drain();
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
            "completed",
          );
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(AgentBridgeHub.layer)),
);

function makeStoredTurn() {
  const json = Schema.fromJsonString(AgentBridgeHub.AgentBridgeHubState);
  let saved: string | undefined;
  const store: AgentBridgeHub.AgentBridgeHubStore = {
    load: Effect.suspend(() =>
      saved === undefined ? Effect.undefined : Schema.decodeEffect(json)(saved).pipe(Effect.orDie),
    ),
    save: (state) =>
      Effect.gen(function* () {
        saved = yield* Schema.encodeEffect(json)(state).pipe(Effect.orDie);
      }),
  };
  const shown: Array<string> = [];
  const turn = (providerTurnId: string, messageId: string): AgentBridgeHub.AgentBridgeTurn => ({
    instanceId,
    threadId,
    providerTurnId: ProviderTurnId.make(providerTurnId),
    message: {
      messageId: MessageId.make(messageId),
      text: "Draft the launch post",
      attachmentNames: [],
      createdAt: DateTime.makeUnsafe("2026-11-01T00:00:00Z"),
    },
    reply: () => Effect.void,
    requestApproval: ({ action }) =>
      Effect.sync(() => {
        shown.push(action);
        return RuntimeRequestId.make(`request:${shown.length}`);
      }),
  });

  return { store, shown, turn };
}

it.effect.each(["crash", "detach"])(
  "keeps picked-up work separate from new follow-ups after %s",
  (shutdown) =>
    Effect.gen(function* () {
      const { store, turn } = makeStoredTurn();
      yield* Effect.gen(function* () {
        const hub = yield* AgentBridgeHub.AgentBridgeHub;
        const first = turn("turn:1", "message:first");
        yield* hub.open(first);
        assert.lengthOf(yield* hub.takeInbox(instanceId), 1);
        yield* hub.steer({ ...first, message: turn("turn:1", "message:second").message });
        if (shutdown === "detach") yield* hub.detach(first);
      }).pipe(Effect.provide(AgentBridgeHub.layerWithStore(store)));

      yield* Effect.gen(function* () {
        const hub = yield* AgentBridgeHub.AgentBridgeHub;
        yield* hub.open(
          turn("turn:2", `${AgentBridgeHub.AGENT_BRIDGE_RESUME_MESSAGE_PREFIX}${threadId}`),
        );
        const tasks = yield* hub.takeInbox(instanceId);
        assert.deepEqual(
          tasks.flatMap((task) => task.messages.map((m) => m.messageId)),
          ["message:second"],
        );
        assert.isTrue(
          (yield* hub.reply({ instanceId, threadId, text: "Compared", done: true })).completed,
        );
        assert.deepEqual(yield* hub.takeInbox(instanceId), []);
      }).pipe(Effect.provide(AgentBridgeHub.layerWithStore(store)));
    }),
);

it.effect("retains the original pickup time and labels a stale delivery after restart", () =>
  Effect.gen(function* () {
    const { store, turn } = makeStoredTurn();
    yield* Effect.gen(function* () {
      const hub = yield* AgentBridgeHub.AgentBridgeHub;
      yield* hub.open(turn("turn:1", "message:first"));
      yield* hub.takeInbox(instanceId);
    }).pipe(Effect.provide(AgentBridgeHub.layerWithStore(store)));
    yield* TestClock.adjust(
      Duration.subtract(AgentBridgeHub.AGENT_BRIDGE_REDELIVER_AFTER, Duration.seconds(1)),
    );
    yield* Effect.gen(function* () {
      const hub = yield* AgentBridgeHub.AgentBridgeHub;
      yield* hub.open(
        turn("turn:2", `${AgentBridgeHub.AGENT_BRIDGE_RESUME_MESSAGE_PREFIX}${threadId}`),
      );
      assert.deepEqual(yield* hub.takeInbox(instanceId), []);
      yield* TestClock.adjust("1 second");
      const tasks = yield* hub.takeInbox(instanceId);
      assert.deepEqual(
        tasks.map((task) => [task.redelivered, task.messages.map((m) => m.messageId)]),
        [[true, ["message:first"]]],
      );
    }).pipe(Effect.provide(AgentBridgeHub.layerWithStore(store)));
  }),
);

it.effect(
  "keeps a task cut off by a restart and reopens it with its unread messages and approvals",
  () =>
    Effect.gen(function* () {
      const { store, shown, turn } = makeStoredTurn();
      yield* Effect.gen(function* () {
        const hub = yield* AgentBridgeHub.AgentBridgeHub;
        yield* hub.open(turn("turn:1", "message:first"));
        yield* hub.requestApproval({ instanceId, threadId, action: "Send it", reason: undefined });
        yield* hub.detach({ instanceId, threadId, providerTurnId: ProviderTurnId.make("turn:1") });
      }).pipe(Effect.provide(AgentBridgeHub.layerWithStore(store)));

      yield* Effect.gen(function* () {
        const hub = yield* AgentBridgeHub.AgentBridgeHub;
        assert.isDefined(yield* hub.lastSeenAt(instanceId));
        assert.deepEqual(
          (yield* hub.detached).map((task) => [task.threadId, task.unread.length]),
          [[threadId, 1]],
        );
        yield* hub.open(
          turn("turn:2", `${AgentBridgeHub.AGENT_BRIDGE_RESUME_MESSAGE_PREFIX}${threadId}`),
        );
        assert.lengthOf(yield* hub.detached, 0);
        assert.deepEqual(
          (yield* hub.takeInbox(instanceId)).flatMap((task) => task.messages.map((m) => m.text)),
          ["Draft the launch post"],
        );
        assert.deepEqual(shown, ["Send it", "Send it"]);
      }).pipe(Effect.provide(AgentBridgeHub.layerWithStore(store)));
    }),
);

it.effect("hands a collected message back when the agent never writes back on its task", () =>
  Effect.gen(function* () {
    const hub = yield* AgentBridgeHub.AgentBridgeHub;
    yield* hub.open({
      instanceId,
      threadId,
      providerTurnId: ProviderTurnId.make("turn:1"),
      message: {
        messageId: MessageId.make("message:first"),
        text: "Draft the launch post",
        attachmentNames: [],
        createdAt: DateTime.makeUnsafe("2026-11-01T00:00:00Z"),
      },
      reply: () => Effect.void,
      requestApproval: () => Effect.succeed(RuntimeRequestId.make("request:1")),
    });
    const inbox = Effect.map(hub.takeInbox(instanceId), (tasks) =>
      tasks.map((task) => [task.messages.map((m) => m.text), task.redelivered]),
    );

    assert.deepEqual(yield* inbox, [[["Draft the launch post"], false]]);
    yield* TestClock.adjust(
      Duration.subtract(AgentBridgeHub.AGENT_BRIDGE_REDELIVER_AFTER, Duration.seconds(1)),
    );
    assert.deepEqual(yield* inbox, []);
    yield* TestClock.adjust("1 second");
    assert.deepEqual(yield* inbox, [[["Draft the launch post"], true]]);

    yield* hub.reply({ instanceId, threadId, text: "On it.", done: false });
    yield* TestClock.adjust(AgentBridgeHub.AGENT_BRIDGE_REDELIVER_AFTER);
    assert.deepEqual(yield* inbox, []);
  }).pipe(Effect.provide(AgentBridgeHub.layer)),
);

it.effect("sends a direct personal turn without opening a shared inbox task", () =>
  Effect.gen(function* () {
    const base = yield* AgentBridgeHub.AgentBridgeHub;
    const sent: string[] = [];
    const direct = AgentBridgeHub.AgentBridgeHub.of({
      ...base,
      direct: {
        instanceId,
        projectId: "project:agent-bridge",
        request: (id, text) =>
          Effect.sync(() => {
            assert.equal(id, threadId);
            sent.push(text);
            return "433";
          }),
      },
    });
    const { layer, start } = yield* harness("agent-bridge-direct").pipe(
      Effect.provideService(AgentBridgeHub.AgentBridgeHub, direct),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settled = yield* watch(
        (event) => event.type === "run.updated" && event.payload.status === "completed",
      );
      yield* start(threadId, "127 plus 306");
      yield* Fiber.join(settled);
      assert.deepEqual(sent, ["127 plus 306"]);
      assert.deepEqual(yield* base.takeInbox(instanceId), []);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        projection.messages.filter((m) => m.role === "assistant").map((m) => m.text),
        ["433"],
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(AgentBridgeHub.layer)),
);

it.effect.each([true, false])(
  "enforces the originating company for an agent sending a file (same company %s)",
  (same) =>
    Effect.gen(function* () {
      const parent = ThreadId.make("thread:sender");
      const base = yield* AgentBridgeHub.AgentBridgeHub;
      const sent: AgentBridgeHub.DirectTask[] = [];
      const file = {
        type: "file" as const,
        id: createAttachmentId(parent, "txt")!,
        name: "example.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
      };
      const hub = AgentBridgeHub.AgentBridgeHub.of({
        ...base,
        direct: {
          instanceId,
          projectId: "personal",
          companies: { get: () => Effect.succeed(null), change: () => Effect.void },
          request: (_id, _text, task) =>
            Effect.sync(() => {
              sent.push(task);
              return "answer";
            }),
        },
      });
      const { layer } = yield* harness("agent-bridge-company-" + same).pipe(
        Effect.provideService(AgentBridgeHub.AgentBridgeHub, hub),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        for (const id of [parent, threadId]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            threadId: id,
            commandId: CommandId.make("create:" + id),
            projectId: ProjectId.make(id === parent && !same ? "other" : "company"),
            title: "test",
            modelSelection: { instanceId, model: "default" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        }
        const settled = yield* watch(
          (event) =>
            event.type === "run.updated" && ["completed", "failed"].includes(event.payload.status),
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send-file"),
          threadId,
          messageId: MessageId.make("agent-msg"),
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parent,
          text: "Read it",
          attachments: [file],
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        yield* Fiber.join(settled);
        assert.lengthOf(sent, same ? 1 : 0);
        if (same) {
          assert.equal(sent[0]?.attachmentThreadId, parent);
          assert.deepEqual(sent[0]?.attachments, [file]);
          assert.isFalse(sent[0]?.ownerDirect);
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(AgentBridgeHub.layer)),
);

it.effect("marks direct owner messages in a company thread as ownerDirect", () =>
  Effect.gen(function* () {
    const base = yield* AgentBridgeHub.AgentBridgeHub;
    const sent: AgentBridgeHub.DirectTask[] = [];
    const hub = AgentBridgeHub.AgentBridgeHub.of({
      ...base,
      direct: {
        instanceId,
        projectId: "personal",
        companies: { get: () => Effect.succeed(null), change: () => Effect.void },
        request: (_id, _text, task) =>
          Effect.sync(() => {
            sent.push(task);
            return "answer";
          }),
      },
    });
    const { layer, start } = yield* harness("agent-bridge-owner-company").pipe(
      Effect.provideService(AgentBridgeHub.AgentBridgeHub, hub),
    );
    yield* Effect.gen(function* () {
      const settled = yield* watch(
        (event) => event.type === "run.updated" && event.payload.status === "completed",
      );
      yield* start(threadId, "File this under company");
      yield* Fiber.join(settled);
      assert.lengthOf(sent, 1);
      assert.isTrue(sent[0]?.ownerDirect);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(AgentBridgeHub.layer)),
);

it.effect("changes the waiting notice to collected only when MCP takes the task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, layer, start } = yield* harness("agent-bridge-wake");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const see = (message: string) =>
          watch(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "system_notice" &&
              event.payload.message === message,
          );
        const waiting = yield* see("Waiting");
        yield* start();
        yield* Fiber.join(waiting);
        const collected = yield* see("Collected");
        yield* hub.takeInbox(instanceId);
        yield* Fiber.join(collected);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "system_notice" ? [item.message] : [],
          ),
          ["Collected"],
        );
        assert.equal(projection.runs[0]?.status, "running");
        assert.isFalse(projection.messages.some((m) => m.role === "assistant"));
        const settled = yield* watch(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        );
        yield* hub.reply({ threadId, instanceId, text: "Done", done: true });
        yield* Fiber.join(settled);
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(
    Effect.provide(
      AgentBridgeHub.layerWithStore({
        load: Effect.undefined,
        save: () => Effect.void,
        wake: { instanceId, send: Effect.succeed("Waiting"), collected: "Collected" },
      }),
    ),
  ),
);

it.effect("handles interactive approvals for direct Muse tasks right inside the T4 thread", () =>
  Effect.gen(function* () {
    const base = yield* AgentBridgeHub.AgentBridgeHub;
    const decisions: Array<"accept" | "decline"> = [];
    const hub = AgentBridgeHub.AgentBridgeHub.of({
      ...base,
      direct: {
        instanceId,
        projectId: "project:agent-bridge",
        request: (_id, _text, task) =>
          Effect.gen(function* () {
            assert.isDefined(task.requestApproval);
            const handle = yield* task.requestApproval!({
              action: "Allow Muse to send email",
              reason: "To: jane@acme.com",
            });
            const outcome = yield* handle.decision;
            decisions.push(outcome.decision);
            return outcome.decision === "accept" ? "Email sent" : "Skipped";
          }),
      },
    });
    const { layer, start } = yield* harness("agent-bridge-direct-approval").pipe(
      Effect.provideService(AgentBridgeHub.AgentBridgeHub, hub),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const approvalRequested = yield* watch(
        (event) => event.type === "runtime-request.updated" && event.payload.status === "pending",
      );
      yield* start(threadId, "Send the email");
      yield* Fiber.join(approvalRequested);
      const pendingProjection = yield* orchestrator.getThreadProjection(threadId);
      const pendingRequest = pendingProjection.runtimeRequests.find((r) => r.status === "pending");
      assert.isDefined(pendingRequest);
      const requestId = pendingRequest!.id;

      const settled = yield* watch(
        (event) => event.type === "run.updated" && event.payload.status === "completed",
      );
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("approve-muse"),
        threadId,
        requestId,
        decision: "accept",
      });
      yield* worker.drain();
      yield* Fiber.join(settled);

      assert.deepEqual(decisions, ["accept"]);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        projection.messages.filter((m) => m.role === "assistant").map((m) => m.text),
        ["Email sent"],
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(AgentBridgeHub.layer)),
);
