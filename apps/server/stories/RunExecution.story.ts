import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import { vi } from "vite-plus/test";
import * as McpAppModelContext from "../src/mcpApps/McpAppModelContext.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { limitRecoveryCommand } from "../src/orchestration-v2/usageLimitRecovery.ts";

const messageText = (projection: OrchestrationV2ThreadProjection, id: string) =>
  projection.messages.find((message) => message.id === id)?.text;

describe("Spec: Run Execution", () => {
  const story = Story.make({ name: "run-execution" });

  it.effect("routes an attachment-free /compact to native compaction", () => {
    const t1 = Thread.ref("compact-native");
    return story(
      // An empty thread has nothing to compact, so the conversation starts first.
      Story.runningTurn(t1, "hello"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, " /compact ")),
      Story.call(Provider.compactThread, { threadId: t1, text: " /compact " }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });

  it.effect("sends a /compact with attachments to the provider as a normal prompt", () => {
    const t1 = Thread.ref("compact-with-attachment");
    const notes = ChatFileAttachment.make({
      type: "file",
      id: ChatAttachmentId.make("compact-file-12345678-1234-1234-1234-123456789abc"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
    });
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "/compact", { attachments: [notes] })),
      Story.turnStarts(t1, "/compact"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
    );
  });

  it.effect("keeps ingesting an owned native child after the root turn completes", () => {
    const parent = Thread.ref("native-child-parent");
    const child = Thread.ref("native-child");
    return story(
      Story.runningTurn(parent, "spawn a reviewer"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.emit(Provider.nativeChildTurn(parent, { child, ordinal: 1, status: "running" })),
      Story.browserFocus(parent, true),

      // The root finishes while its child keeps working.
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed"]),
      Story.browserFocus(parent, true),

      // The child's later output still lands on its own thread.
      Story.emit(
        Provider.assistantSnapshot(parent, {
          id: "native-child-reply",
          child,
          text: "REVIEW_DONE",
          streaming: false,
        }),
      ),
      Story.emit(Provider.nativeChildTurn(parent, { child, ordinal: 1, status: "completed" })),
      Story.emit(
        Provider.nativeChild(parent, { child, status: "completed", result: "REVIEW_DONE" }),
      ),
      Story.browserFocus(parent, false),
      Story.projection(child, (p) => {
        assert.include(
          p.messages.map((message) => message.text),
          "REVIEW_DONE",
        );
      }),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.status, "completed");
      }),
    );
  });

  it.effect(
    "ingests a workflow member enrolled before the root ended, but not an unrelated late child",
    () => {
      const parent = Thread.ref("workflow-parent");
      const coordinator = Thread.ref("workflow-coordinator");
      const member = Thread.ref("workflow-member");
      const stray = Thread.ref("workflow-stray");
      return story(
        Story.runningTurn(parent, "run a review workflow"),
        Story.emit(
          Provider.nativeChild(parent, {
            child: coordinator,
            status: "running",
            members: [member],
          }),
        ),
        Story.emit(Provider.turnCompleted(parent)),

        // The coordinator creates its enrolled member after the root turn ended.
        Story.emit(Provider.nativeGrandchild(parent, { parent: coordinator, child: member })),
        Story.emit(
          Provider.assistantSnapshot(parent, {
            id: "workflow-member-reply",
            child: member,
            text: "MEMBER_OK",
            streaming: false,
          }),
        ),
        Story.projection(member, (p) => {
          assert.include(
            p.messages.map((message) => message.text),
            "MEMBER_OK",
          );
        }),

        // A child the ended root never owned is not adopted.
        Story.emit(Provider.noWait(Provider.nativeGrandchild(parent, { parent, child: stray }))),
        Story.absent(stray),
        Story.emit(Provider.nativeChild(parent, { child: coordinator, status: "completed" })),
      );
    },
  );

  const outcomes: ReadonlyArray<"completed" | "failed"> = ["completed", "failed"];
  it.effect.each(outcomes)(
    "persists a background roster clear that arrives after a %s turn and releases browser focus",
    (outcome) => {
      const t1 = Thread.ref(`roster-clear-${outcome}`);
      return story(
        Story.runningTurn(t1, "start a build in the background"),
        Story.emit(Provider.backgroundTasks(t1, [{ taskId: "running-build", kind: "command" }])),
        Story.emit(
          outcome === "completed"
            ? Provider.turnCompleted(t1)
            : Provider.turnFailed(t1, { message: "model overloaded" }),
        ),
        // Only a background command remains, which does not hold the agent's tab.
        Story.browserFocus(t1, false),
        Story.emit(Provider.backgroundTasks(t1, [])),
        Story.projection(t1, (p) => {
          assert.deepEqual(
            p.providerThreads.flatMap(
              (providerThread) => providerThread.pendingBackgroundTasks ?? [],
            ),
            [],
          );
        }),
      );
    },
  );

  it.effect("[#38930] keeps a roster clear that arrives before a follow-up's turn starts", () => {
    const t1 = Thread.ref("roster-clear-before-follow-up");
    return story(
      Story.runningTurn(t1, "start a build in the background"),
      Story.emit(Provider.backgroundTasks(t1, [{ taskId: "running-build", kind: "command" }])),
      Story.emit(Provider.turnCompleted(t1)),

      // The follow-up's run has claimed the provider thread; its turn has not started.
      Story.whenBeforeEffects(
        Thread.send(t1, "also check the migration"),
        Provider.noWait(Provider.backgroundTasks(t1, [])),
      ),
      Story.turnStarts(t1, "also check the migration"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(p.providerThreads[0]?.pendingBackgroundTasks ?? [], []);
      }),
    );
  });

  it.effect("[#38930] starts a turn without work that ended while its thread loaded", () => {
    const t1 = Thread.ref("roster-clear-during-load");
    const instanceId = ProviderInstanceId.make("codex");
    return Story.make({
      name: "roster-clear-during-load",
      providers: { codex: { driver: "codex", scriptResumeThread: true } },
    })(
      Story.runningTurn(t1, "start a build in the background"),
      Story.emit(Provider.backgroundTasks(t1, [{ taskId: "running-build", kind: "command" }])),
      Story.emit(Provider.turnCompleted(t1)),

      // Another model makes the follow-up load the thread again, after it read the roster.
      Story.when(
        Thread.send(t1, "also check the migration", {
          modelSelection: { instanceId, model: "another-model" },
        }),
      ),
      Story.call(Provider.resumeThread, { threadId: t1 }),
      Story.emit(Provider.backgroundTasks(t1, [])),
      Story.succeed(Provider.resumeThread),
      Story.call(Provider.startTurn, { threadId: t1, pendingBackgroundTaskIds: [] }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });

  it.effect("[#38930] completes a delegated task whose work ends before a follow-up starts", () => {
    const parent = Thread.ref("roster-clear-parent");
    const child = Thread.ref("roster-clear-child");
    return story(
      Story.runningTurn(parent, "delegate the build"),
      Story.when(Thread.delegate(parent, "build it", { as: child })),
      Story.turnStarts(child, /build it/),
      Story.emit(
        Provider.backgroundTasks(child, [{ taskId: "build", kind: "command", awaited: true }]),
      ),
      Story.emit(Provider.turnCompleted(child)),

      Story.whenBeforeEffects(
        Thread.send(child, "also check the migration"),
        Provider.noWait(Provider.backgroundTasks(child, [])),
      ),
      Story.turnStarts(child, "also check the migration"),
      Story.emit(Provider.assistantMessage(child, "DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent, text: /DONE/, delegatedCompletion: true }),
      Story.succeed(Provider.steerTurn),
      Story.projection(parent, (p) => {
        assert.deepEqual(
          p.subagents.map((task) => task.status),
          ["completed"],
        );
      }),
    );
  });

  it.effect("starts a turn beside background work without reading its subagents' records", () => {
    const parent = Thread.ref("roster-read-parent");
    const child = Thread.ref("roster-read-child");
    const rowsRead: Array<number> = [];
    return Story.make({
      name: "roster-read",
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: (threadId, fields, filter) =>
          store.getThreadRecords(threadId, fields, filter).pipe(
            Effect.tap((records) =>
              Effect.sync(() => {
                // The turn start's own read of the roster asks for nothing else.
                if (threadId !== parent || fields.join() !== "providerThreads") return;
                const { providerThreads } = records as {
                  readonly providerThreads?: ReadonlyArray<unknown>;
                };
                rowsRead.push(providerThreads?.length ?? 0);
              }),
            ),
          ),
      }),
    })(
      Story.runningTurn(parent, "delegate the build"),
      Story.when(Thread.delegate(parent, "build it", { as: child })),
      Story.turnStarts(child, /build it/),
      Story.emit(Provider.assistantMessage(child, "DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent, text: /DONE/, delegatedCompletion: true }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.backgroundTasks(parent, [{ taskId: "watcher", kind: "command" }])),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, () => {
        rowsRead.length = 0;
      }),

      Story.when(Thread.send(parent, "also check the migration")),
      Story.call(Provider.startTurn, { threadId: parent, pendingBackgroundTaskIds: ["watcher"] }),
      Story.succeed(Provider.startTurn),
      Story.projection(parent, () => {
        assert.deepEqual(rowsRead, [1]);
      }),
    );
  });

  it.effect.each([true, false] as const)(
    "records lost background work on idle session exit and wakes only when awaited (%s)",
    (awaited) => {
      const idleExitStory = Story.make({
        name: `idle-exit-bg-${String(awaited)}`,
        providers: {
          claudeAgent: { driver: "claudeAgent", backgroundTasksEndWithProcess: true },
        },
      });
      const t1 = Thread.ref(`idle-exit-bg-${String(awaited)}`);
      const taskId = "b8sleep180";
      return idleExitStory(
        Story.runningTurn(t1, "Sleep 180 seconds in the background and wait for it."),
        Story.emit(
          Provider.backgroundTasks(t1, [
            {
              taskId,
              kind: "command",
              description: "sleep 180",
              ...(awaited ? { awaited: true } : {}),
            },
          ]),
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.emit(Provider.streamEnded(t1)),
        ...(awaited
          ? [
              Story.turnStarts(t1, new RegExp(taskId)),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["completed", "completed"]),
            ]
          : [Story.runs(t1, ["completed"])]),
        Story.projection(t1, (p) => {
          assert.deepEqual(
            p.runs[0]?.restartCancelledBackgroundWork?.map((work) => work.id),
            [taskId],
          );
          assert.equal(p.messages.filter((message) => message.createdBy === "user").length, 1);
        }),
      );
    },
  );

  it.effect("settles a run's native children when a workspace handoff ends its root turn", () => {
    const parent = Thread.ref("handoff-parent");
    const child = Thread.ref("handoff-child");
    return story(
      Story.runningTurn(parent, "spawn a helper then move to a worktree"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.when(
        Thread.updateMetadata(parent, {
          worktreePath: "/story/worktrees/handoff",
          expectedWorktreePath: null,
        }),
      ),
      // The handoff interrupts the root turn; the run completes and its children settle with it.
      Story.call(Provider.interruptTurn, { threadId: parent }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.noWait(Provider.turnInterrupted(parent))),
      // The provider thread bound to the old workspace is unloaded.
      Story.call(Provider.unloadThread, { threadId: parent }),
      Story.succeed(Provider.unloadThread),
      Story.runs(parent, ["completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.status, "interrupted");
        assert.isFalse(p.turnItems.some((item) => item.type === "run_interrupt_result"));
      }),
    );
  });

  it.effect("refuses a runtime mode change that would detach a session mid-turn", () => {
    const fixedMode = Story.make({
      name: "run-execution-fixed-runtime-mode",
      providers: {
        codex: { capabilities: { sessions: { supportsRuntimeModeSwitchInSession: false } } },
      },
    });
    const t1 = Thread.ref("runtime-mode-mid-turn");
    return fixedMode(
      Story.runningTurn(t1, "long answer"),
      Story.when(Thread.setRuntimeMode(t1, "approval-required")),
      Story.rejected(
        "OrchestratorDispatchError",
        /Stop the current turn to change the runtime mode/,
      ),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
    );
  });

  describe("paragraph streaming", () => {
    const paragraphs = Story.make({
      name: "run-execution-paragraphs",
      responseStreamingMode: "paragraph",
    });

    it.effect("flushes held text during a pause, and final text wins over a delayed append", () => {
      const t1 = Thread.ref("paragraph-pause");
      const reply = (text: string, streaming: boolean) =>
        Story.emit(Provider.assistantSnapshot(t1, { id: "paragraph-reply", text, streaming }));
      return paragraphs(
        Story.runningTurn(t1, "build and test"),
        reply("First.\n\nWaiting on the build", true),
        Story.projection(t1, (p) => assert.equal(messageText(p, "paragraph-reply"), "First.\n\n")),

        // The provider idles mid-paragraph while a command runs; the held tail still shows.
        Story.advance("2 seconds"),
        Story.projection(t1, (p) =>
          assert.equal(messageText(p, "paragraph-reply"), "First.\n\nWaiting on the build"),
        ),

        // An append is held, then the final snapshot lands before the append comes due.
        reply("First.\n\nWaiting on the build.\n\nRunning tests", true),
        reply("First.\n\nWaiting on the build.\n\nRunning tests passed.", false),
        Story.advance("2 seconds"),
        Story.projection(t1, (p) =>
          assert.equal(
            messageText(p, "paragraph-reply"),
            "First.\n\nWaiting on the build.\n\nRunning tests passed.",
          ),
        ),
        Story.emit(Provider.turnCompleted(t1)),
      );
    });

    it.effect("stores held text ahead of the tool call that follows it", () => {
      const t1 = Thread.ref("words-before-tool-call");
      return paragraphs(
        Story.runningTurn(t1, "fix it"),
        Story.emit(
          Provider.assistantSnapshot(t1, {
            id: "words",
            text: "I'll run the tests.",
            streaming: true,
          }),
        ),
        Story.emit(Provider.commandItem(t1, { id: "tests", command: "npm test" })),
        Story.events(t1, (events) =>
          assert.deepEqual(
            events.flatMap((event) => {
              if (event.type !== "turn-item.updated") return [];
              if (event.payload.type === "assistant_message") return [event.payload.text];
              return event.payload.type === "command_execution" ? [event.payload.input] : [];
            }),
            ["I'll run the tests.", "npm test"],
          ),
        ),
        Story.emit(Provider.turnCompleted(t1)),
      );
    });

    it.effect("stores only the final reply of a turn that streams many tiny deltas", () => {
      const t1 = Thread.ref("tiny-deltas");
      const deltas = Array.from({ length: 400 }, (_, index) =>
        Story.emit(
          Provider.assistantSnapshot(t1, {
            id: "tiny-reply",
            text: "word ".repeat(index + 1),
            streaming: true,
          }),
        ),
      );
      const final = `${"word ".repeat(400)}done.`;
      return paragraphs(
        Story.runningTurn(t1, "write a long sentence"),
        deltas,
        Story.emit(
          Provider.assistantSnapshot(t1, { id: "tiny-reply", text: final, streaming: false }),
        ),
        Story.emit(Provider.turnCompleted(t1)),
        // Held deltas never reach storage, so they cost no transactions.
        Story.events(t1, (events) =>
          assert.deepEqual(
            events.flatMap((event) =>
              event.type === "message.updated" && event.payload.id === "tiny-reply"
                ? [event.payload.text === final]
                : [],
            ),
            [true],
          ),
        ),
      );
    });

    it.effect.each([
      { name: "completed", status: "completed" },
      { name: "failed with its children continuing", status: "failed" },
      { name: "was interrupted with its children continuing", status: "interrupted" },
    ])("flushes a continuing child's text without reopening a root that $name", ({ status }) => {
      const parent = Thread.ref(`idle-child-parent-${status}`);
      const child = Thread.ref(`idle-child-${status}`);
      return paragraphs(
        Story.runningTurn(parent, "delegate natively"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.emit(
          Provider.assistantSnapshot(parent, {
            id: "child-partial",
            child,
            text: "partial response",
            streaming: true,
          }),
        ),
        // The root ends mid-paragraph: its tail is held and the run settles without it.
        Story.emit(
          Provider.assistantSnapshot(parent, {
            id: "root-tail",
            text: "Root.\n\nhalf",
            streaming: true,
          }),
        ),
        Story.emit(
          status === "failed"
            ? Provider.turnFailed(parent, { message: "root failed", childTurnsContinue: true })
            : status === "interrupted"
              ? Provider.turnInterrupted(parent, { childTurnsContinue: true })
              : Provider.turnCompleted(parent),
        ),
        Story.projection(parent, (p) => assert.equal(p.subagents[0]?.status, "running")),
        Story.advance("2 seconds"),
        Story.projection(child, (p) =>
          assert.equal(messageText(p, "child-partial"), "partial response"),
        ),
        Story.projection(parent, (p) => assert.equal(messageText(p, "root-tail"), "Root.\n\n")),
        Story.emit(Provider.nativeChild(parent, { child, status: "completed" })),
      );
    });
  });
});

describe("Spec: Turn Lifecycle & Runtime Requests", () => {
  const story = Story.make({ name: "turn-lifecycle" });

  it.effect("completes a turn with an approval request round-trip", () => {
    const t1 = Thread.ref("approval-round-trip");
    return story(
      Story.runningTurn(t1, "run tests"),

      // Provider asks for command approval.
      Story.emit(Provider.approvalRequest(t1, { id: "req-1" })),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests.length, 1);
        assert.equal(p.runtimeRequests[0]?.status, "pending");
      }),

      // User approves; server delivers the decision to the provider.
      Story.when(Thread.respond(t1, "req-1", { decision: "accept" })),
      Story.call(Provider.respondToRuntimeRequest, { threadId: t1, decision: "accept" }),
      Story.succeed(Provider.respondToRuntimeRequest),

      // Provider streams the reply and completes the turn.
      Story.emit(Provider.assistantMessage(t1, "All tests passed.")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "resolved");
        assert.equal(p.messages.find((m) => m.role === "assistant")?.text, "All tests passed.");
      }),
    );
  });
});

const errorText = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) => (item.type === "error" ? [item.failure.message] : []));

// Fails run reads between `failNext(n)` and the next `recover`, as a locked database would.
const unreadableRuns = (name: string, thread: ThreadId) => {
  let remaining = 0;
  const failNext = (reads: number) =>
    Story.projection(thread, () => {
      remaining = reads;
    });
  return {
    failNext,
    recover: failNext(0),
    story: Story.make({
      name,
      wrapProjectionStore: (store) => ({
        ...store,
        getRun: (threadId, runId) =>
          Effect.suspend(() => {
            if (remaining === 0) return store.getRun(threadId, runId);
            remaining -= 1;
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: new Error("database is locked"),
              }),
            );
          }),
      }),
    }),
  };
};

/** High-consequence regression guards migrated from RunExecutionService. */
describe("Regressions: Run Execution", () => {
  const story = Story.make({ name: "run-execution-regressions" });

  it.effect("[#52467] Stop during the app context read releases the agent's browser focus", () =>
    Effect.gen(function* () {
      const thread = Thread.ref("stop-during-context");
      using _context = vi
        .spyOn(McpAppModelContext, "forProvider")
        .mockReturnValueOnce(
          Effect.flatMap(Quiescence.Quiescence, (tracker) => tracker.waiting(Effect.never)),
        );
      yield* story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "first")),
        Story.browserFocus(thread, true),
        Story.when(Thread.stop(thread)),
        Story.runs(thread, ["interrupted"]),
        Story.browserFocus(thread, false),
        Story.when(Thread.send(thread, "follow-up")),
        Story.turnStarts(thread, /follow-up$/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["interrupted", "completed"]),
        Story.browserFocus(thread, false),
      );
    }),
  );

  it.effect("[#25715] Stop wins over a provider start that is still in flight", () => {
    const t1 = Thread.ref("stop-during-start");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      Story.call(Provider.startTurn, { threadId: t1, text: "first" }),

      // Stop commits while the provider is still accepting the prompt.
      Story.when(Thread.stop(t1)),
      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect(
    "[PR #15442] keeps Stop when the provider reports completion while the interrupt is in flight",
    () => {
      const t1 = Thread.ref("stop-wins-finalization");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.emit(Provider.noWait(Provider.turnCompleted(t1))),
        Story.succeed(Provider.interruptTurn),
        Story.runs(t1, ["interrupted"]),
      );
    },
  );

  it.effect.each([true, false])(
    "[#66243] one failed ownership read neither outruns Stop nor ends a live turn (stopped: %s)",
    (stopped) => {
      const t1 = Thread.ref(`ownership-read-once-${String(stopped)}`);
      const runs = unreadableRuns("ownership-read-once", t1);
      return runs.story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        Story.call(Provider.startTurn, { threadId: t1 }),
        Story.succeed(Provider.startTurn),
        // Stop lands before the provider reports the turn, so it finds none to interrupt.
        ...(stopped ? [Story.when(Thread.stop(t1))] : []),
        runs.failNext(1),
        Story.emit(Provider.turnRunning(t1)),
        ...(stopped
          ? [...Story.turnInterrupts(t1), Story.runs(t1, ["interrupted"])]
          : [Story.emit(Provider.turnCompleted(t1)), Story.runs(t1, ["completed"])]),
      );
    },
  );

  it.effect(
    "[#66243] a send waits for the stopped turn to end when the ownership read keeps failing",
    () => {
      const t1 = Thread.ref("ownership-read-down");
      const runs = unreadableRuns("ownership-read-down", t1);
      const ingestion = Story.tag("ingestion", Provider.interruptTurn);
      const followUp = Story.tag("follow-up", Provider.interruptTurn);
      return runs.story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        Story.call(Provider.startTurn, { threadId: t1 }),
        Story.succeed(Provider.startTurn),
        Story.when(Thread.stop(t1)),
        runs.failNext(Infinity),
        Story.emit(Provider.noWait(Provider.turnRunning(t1))),
        Story.call(ingestion, { threadId: t1, requestRuntimeRestart: true }),
        runs.recover,
        // Sent while the provider is still stopping the first turn, so it must not start yet.
        Story.when(Thread.send(t1, "follow-up")),
        Story.call(followUp, { threadId: t1, requestRuntimeRestart: true }),
        Story.succeed(ingestion),
        Story.runs(t1, ["interrupted", "starting"]),
        Story.succeed(followUp),
        Story.turnStarts(t1, /follow-up$/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["interrupted", "completed"]),
      );
    },
  );

  it.effect("[#54037] a failed first turn keeps its checkpoint and the thread baseline", () => {
    const t1 = Thread.ref("failed-turn-checkpoint");
    return story(
      Story.runningTurn(t1, "first"),
      Story.emit(Provider.turnFailed(t1, { message: "model overloaded" })),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        const run = p.runs[0]!;
        assert.isNotNull(run.checkpointId);
        assert.deepEqual(
          p.checkpoints.map((checkpoint) => checkpoint.ordinalWithinScope).toSorted(),
          [0, 1],
        );
      }),
    );
  });

  it.effect(
    "[#23019] records a provider's input rejection at turn start as the run's failure",
    () => {
      const t1 = Thread.ref("start-rejected");
      const rejection = "goal objective must be at most 4000 characters";
      return story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "set a long goal")),
        Story.call(Provider.startTurn, { threadId: t1 }),
        Story.fail(
          Provider.startTurn,
          Provider.startError(
            new CodexAppServerRequestError({
              code: -32600,
              errorMessage: rejection,
              method: "thread/goal/set",
            }),
          ),
        ),
        Story.runs(t1, ["failed"]),
        Story.projection(t1, (p) => {
          assert.isTrue(errorText(p).some((message) => message.includes(rejection)));
        }),
      );
    },
  );

  it.effect.each([
    { name: "below the trigger", from: 3_000, count: 60 },
    { name: "across the trigger", from: 64_960, count: 128 },
  ])("[#58594] background compaction sees live usage ticks $name", ({ from, count }) => {
    const t1 = Thread.ref(`bg-compaction-usage-${from}`);
    const compactingStory = Story.make({
      name: "bg-compaction-usage",
      providers: { claude: { driver: "claudeAgent", prepareCompaction: true } },
      defaultModel: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" },
      settings: { backgroundCompactionEnabled: true },
    });
    const last = from + count - 1;
    return compactingStory(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.noWait(Provider.usageTicks(t1, from, count, 100_000))),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
      Story.events(t1, (events) => {
        const stored = events.flatMap((event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.tokenUsage
            ? [event.payload.tokenUsage.usedTokens]
            : [],
        );
        // Compaction observes every published tick, including the exact crossing.
        assert.deepStrictEqual(
          stored,
          Array.from({ length: count }, (_, i) => from + i),
        );
      }),
      Story.projection(t1, (p) => {
        assert.equal(p.providerTurns.at(-1)?.tokenUsage?.usedTokens, last);
      }),
    );
  });

  it.effect(
    "[#37290] fails the run and ends its running command when the provider process exits",
    () => {
      const t1 = Thread.ref("process-exit");
      return story(
        Story.runningTurn(t1, "run the tests"),
        Story.emit(Provider.turnRunning(t1, 100)),
        Story.emit(Provider.noWait(Provider.turnRunning(t1, 125))),
        Story.emit(Provider.commandItem(t1, { id: "cmd:tests", command: "vp test" })),
        Story.emit(Provider.streamFailed(t1, { cause: "provider process exited" })),
        // The dead process cannot take the interrupt either.
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.fail(Provider.interruptTurn, Provider.interruptError("provider already exited")),
        Story.runs(t1, ["failed"]),
        Story.projection(t1, (p) => {
          assert.isTrue(
            errorText(p).some((message) =>
              message.includes("provider event stream closed unexpectedly"),
            ),
          );
          assert.notEqual(p.turnItems.find((item) => item.id === "cmd:tests")?.status, "running");
          assert.equal(p.providerTurns[0]?.tokenUsage?.usedTokens, 125);
          assert.equal(p.providerTurns[0]?.status, "running");
        }),
      );
    },
  );

  it.effect("a crash of the shared provider process is not an error of its idle threads", () => {
    const done = Thread.ref("shared-crash-done");
    const limited = Thread.ref("shared-crash-limited");
    const working = Thread.ref("shared-crash-working");
    const resetInMs = 60 * 60_000;
    return story(
      Story.runningTurn(done, "finish first"),
      Story.emit(Provider.turnCompleted(done)),
      Story.runningTurn(limited, "hit the limit"),
      Story.emit(
        Provider.turnFailed(limited, {
          message: "Plan limit reached.",
          class: "usage_limit",
          resetInMs,
        }),
      ),
      Story.runningTurn(working, "keep working"),
      Story.emit(Provider.streamFailed(working, { cause: "provider process exited" })),
      Story.call(Provider.interruptTurn, { threadId: working }),
      Story.fail(Provider.interruptTurn, Provider.interruptError("provider already exited")),
      Story.runs(working, ["failed"]),
      Story.shell(working, (shell) =>
        assert.include(shell.lastError, "provider event stream closed unexpectedly"),
      ),
      Story.shell(done, (shell) => assert.isNull(shell.lastError)),
      // The limit still counts, so auto-resume can continue the thread after the reset.
      Story.shell(limited, (shell) => {
        assert.equal(shell.lastError, "Plan limit reached.");
        const now = DateTime.toEpochMillis(shell.updatedAt);
        assert.equal(limitRecoveryCommand(shell, true, now)?.type, "thread.metadata.update");
      }),
    );
  });

  it.effect("[#19127] fails the run when its event stream ends without a terminal", () => {
    const t1 = Thread.ref("stream-eof");
    const paragraphs = Story.make({ name: "stream-eof", responseStreamingMode: "paragraph" });
    return paragraphs(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.turnRunning(t1, 100)),
      Story.emit(Provider.noWait(Provider.turnRunning(t1, 125))),
      // Paragraph streaming shows the first paragraph and holds the rest back.
      Story.emit(
        Provider.assistantSnapshot(t1, {
          id: "reply",
          text: "Shown.\n\nHeld back",
          streaming: true,
        }),
      ),
      Story.emit(
        Provider.turnItem(t1, {
          id: "compaction",
          type: "compaction",
          driver: null,
          status: "running",
        }),
      ),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.messages.filter((message) => message.streaming).map((message) => message.text),
          ["Shown.\n\n"],
        );
      }),
      Story.emit(Provider.streamEnded(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        assert.equal(p.providerTurns[0]?.tokenUsage?.usedTokens, 125);
        assert.equal(p.providerTurns[0]?.status, "interrupted");
        assert.isTrue(
          p.providerThreads.every((providerThread) => providerThread.status === "idle"),
        );
        assert.deepEqual(
          p.messages
            .filter((message) => message.role === "assistant")
            .map((message) => [message.text, message.streaming]),
          [["Shown.\n\n", false]],
        );
        assert.deepEqual(
          p.turnItems.flatMap((item) =>
            item.type === "assistant_message" || item.type === "compaction" ? [item.status] : [],
          ),
          ["interrupted", "interrupted"],
        );
      }),
    );
  });

  it.effect(
    "[#19127] cancels an in-flight run on shutdown without recording a provider failure",
    () => {
      const t1 = Thread.ref("stream-shutdown");
      const recovering = Story.make({
        name: "run-execution-shutdown",
        continueThreadsAfterServerUpdate: false,
      });
      return recovering(
        Story.runningTurn(t1, "work"),
        // Recovery cancels the run; shutdown never reports it as a provider failure.
        Story.reconcile("shutdown"),
        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => assert.deepEqual(errorText(p), [])),
      );
    },
  );

  const streamEnds: ReadonlyArray<{
    readonly name: string;
    readonly raisedByT3: boolean;
    readonly expected: "failed" | "running";
  }> = [
    { name: "[#37290] a dead provider fails it", raisedByT3: false, expected: "failed" },
    {
      name: "[#40724] a release T3 started leaves it to Stop",
      raisedByT3: true,
      expected: "running",
    },
  ];
  it.effect.each(streamEnds)(
    "a native child that outlived its root when the stream ends: $name",
    ({ raisedByT3, expected }) => {
      const parent = Thread.ref(`outlived-parent-${raisedByT3 ? "released" : "dead"}`);
      const child = Thread.ref(`outlived-child-${raisedByT3 ? "released" : "dead"}`);
      return story(
        Story.runningTurn(parent, "spawn and finish"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.streamFailed(parent, { cause: "provider process exited", raisedByT3 })),
        Story.runs(parent, ["completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, expected);
        }),
      );
    },
  );

  it.effect(
    "[#65778] a native child that outlived its root still settles after one failed write",
    () => {
      const parent = Thread.ref("failed-write-parent");
      const child = Thread.ref("failed-write-child");
      return story(
        Story.runningTurn(parent, "spawn and finish"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.failWrites(true),
        Story.emit(
          Provider.noWait(
            Provider.nativeChildTurn(parent, { child, ordinal: 1, status: "running" }),
          ),
        ),
        Story.failWrites(false),

        Story.emit(Provider.noWait(Provider.nativeChild(parent, { child, status: "completed" }))),
        Story.runs(parent, ["completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "completed");
        }),
      );
    },
  );

  it.effect("[#69048] a run that fails on a database write ends its open tool calls", () => {
    const t1 = Thread.ref("failed-write-tools");
    const openTools = (p: OrchestrationV2ThreadProjection) =>
      p.turnItems.filter(
        (item) =>
          (item.type === "command_execution" || item.type === "dynamic_tool") &&
          item.status === "running",
      );
    let busyReads = 0;
    return Story.make({
      name: "failed-write-tools",
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: (threadId, fields, filter) =>
          Effect.suspend(() => {
            // Only the lookup of the work a lost run leaves open asks for these three.
            if (busyReads === 0 || fields.join() !== "subagents,nodes,turnItems") {
              return store.getThreadRecords(threadId, fields, filter);
            }
            busyReads -= 1;
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: Object.assign(new Error("database is locked"), { errcode: 5 }),
              }),
            );
          }),
      }),
    })(
      Story.runningTurn(t1, "build and read"),
      Story.emit(Provider.commandItem(t1, { id: "build", command: "sleep 900" })),
      Story.emit(
        Provider.turnItem(t1, {
          id: "read",
          type: "dynamic_tool",
          toolName: "Read",
          input: { path: "notes.txt" },
          status: "running",
        }),
      ),
      Story.projection(t1, (p) => {
        assert.lengthOf(openTools(p), 2);
        busyReads = 1;
      }),
      Story.failWrites("completion"),
      Story.emit(
        Provider.commandItem(t1, { id: "build", command: "sleep 900", status: "completed" }),
      ),
      Story.advance("10 seconds"),
      Story.failWrites(false),
      Story.advance("30 seconds"),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        assert.equal(busyReads, 0);
        assert.deepEqual(
          openTools(p).map((item) => item.id),
          [],
        );
      }),
      // That interrupt went unanswered, so the work stays listed and Stop asks the provider again.
      Story.shell(t1, (shell) => {
        assert.deepEqual(
          shell.pendingBackgroundTasks?.map((task) => task.taskId),
          ["build", "read"],
        );
      }),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.advance("30 seconds"),
      Story.shell(t1, (shell) => assert.deepEqual(shell.pendingBackgroundTasks, [])),
    );
  });

  it.effect("a rolled-back tool completion stays visible to run failure recovery", () =>
    Effect.gen(function* () {
      const thread = Thread.ref("rolled-back-tool");
      const command = { id: "build", command: "vp build" };
      yield* story(
        Story.runningTurn(thread, "build"),
        Story.emit(Provider.commandItem(thread, command)),
        Story.projection(thread, (p) => {
          assert.equal(p.turnItems.find((item) => item.id === command.id)?.status, "running");
        }),
        Story.failWrites("completion"),
        Story.emit(
          Provider.noWait(Provider.commandItem(thread, { ...command, status: "completed" })),
        ),
        Story.advance("10 seconds"),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("30 seconds"),
        Story.runs(thread, ["failed"]),
        Story.projection(thread, (p) => {
          assert.equal(p.turnItems.find((item) => item.id === command.id)?.status, "interrupted");
        }),
      );
    }),
  );

  it.effect("[#69048] a stopped turn whose write failed leaves nothing to wait for", () => {
    const t1 = Thread.ref("failed-write-stopped");
    return story(
      Story.runningTurn(t1, "build"),
      Story.emit(Provider.commandItem(t1, { id: "build", command: "sleep 900" })),
      Story.projection(t1, (p) =>
        assert.lengthOf(
          p.turnItems.filter((item) => item.status === "running"),
          1,
        ),
      ),
      Story.failWrites("completion"),
      Story.emit(
        Provider.commandItem(t1, { id: "build", command: "sleep 900", status: "completed" }),
      ),
      Story.emit(Provider.noWait(Provider.turnCompleted(t1))),
      Story.failWrites(false),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.advance("30 seconds"),
      Story.runs(t1, ["failed"]),
      Story.shell(t1, (shell) => assert.deepEqual(shell.pendingBackgroundTasks, [])),
    );
  });

  it.effect("a rejected tool completion fails a run even when the provider reports success", () => {
    const t1 = Thread.ref("refused-final-tool");
    const call = { id: "build", command: "sleep 900" };
    const completion = Provider.commandItem(t1, { ...call, status: "completed" });
    const terminal = Provider.turnCompleted(t1);
    return story(
      Story.runningTurn(t1, "build"),
      Story.emit(Provider.commandItem(t1, call)),
      Story.emit(Provider.commandItem(t1, { id: "server", command: "serve" })),
      Story.projection(t1, (p) =>
        assert.equal(p.turnItems.find((item) => item.id === call.id)?.status, "running"),
      ),
      Story.failWrites("completion"),
      // Build both before emitting either. Building a terminal reads a snapshot, which
      // would otherwise force a save before the terminal reaches the consumer.
      Story.emit({
        ...terminal,
        build: Effect.fn("Story.toolAndTerminal")(function* (turn, ctx) {
          const tool = yield* completion.build(turn, ctx);
          const ended = yield* terminal.build(turn, ctx);
          return { events: [...tool.events, ...ended.events] };
        }),
      }),
      Story.failWrites(false),
      Story.advance("30 seconds"),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        assert.equal(p.turnItems.find((item) => item.id === call.id)?.status, "interrupted");
        assert.equal(p.turnItems.find((item) => item.id === "server")?.status, "running");
        assert.isTrue(p.turnItems.some((item) => item.type === "error"));
      }),
    );
  });

  it.effect("[#70637] closing the session ends the command its run had open", () => {
    const t1 = Thread.ref("closed-session-command");
    // The provider's own process ends with the close, so it never answers the interrupt.
    return Story.make({
      name: "closed-session-command",
      providers: { codex: { processExit: Effect.void } },
    })(
      Story.runningTurn(t1, "build"),
      Story.emit(Provider.commandItem(t1, { id: "build", command: "sleep 900" })),
      Story.closeSession(t1),
      Story.advance("30 seconds"),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.turnItems.flatMap((item) => (item.type === "command_execution" ? [item.status] : [])),
          ["interrupted"],
        );
      }),
      Story.shell(t1, (shell) => assert.deepEqual(shell.pendingBackgroundTasks, [])),
    );
  });

  it.effect("[#70637] a background command ends with the provider's own process", () => {
    const t1 = Thread.ref("closed-session-dead-shell");
    return Story.make({
      name: "closed-session-dead-shell",
      providers: {
        codex: {
          processExit: Effect.void,
          // The adapter never heard the shell end, so its own list still has it.
          backgroundTaskProbeAfterStop: () => Effect.succeed(() => true),
        },
      },
    })(
      Story.runningTurn(t1, "serve"),
      Story.emit(
        Provider.commandItem(t1, { id: "serve", command: "sleep 900", nativeId: "shell-1" }),
      ),
      Story.emit(Provider.backgroundTasks(t1, [{ taskId: "shell-1", kind: "command" }])),
      Story.closeSession(t1),
      Story.advance("30 seconds"),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.turnItems.flatMap((item) => (item.type === "command_execution" ? [item.status] : [])),
          ["interrupted"],
        );
      }),
      Story.shell(t1, (shell) => assert.deepEqual(shell.pendingBackgroundTasks, [])),
    );
  });

  it.effect(
    "[#70637] a command stays running when a server that goes on refuses the interrupt",
    () => {
      const t1 = Thread.ref("closed-session-live-command");
      return Story.make({
        name: "closed-session-live-command",
        // A foreground command is on no background roster.
        providers: { codex: { backgroundTaskProbeAfterStop: () => Effect.succeed(() => false) } },
      })(
        Story.runningTurn(t1, "build"),
        Story.emit(Provider.commandItem(t1, { id: "build", command: "sleep 900" })),
        Story.closeSession(t1),
        Story.advance("30 seconds"),
        Story.runs(t1, ["failed"]),
        Story.projection(t1, (p) => {
          assert.deepEqual(
            p.turnItems.flatMap((item) => (item.type === "command_execution" ? [item.status] : [])),
            ["running"],
          );
        }),
      );
    },
  );

  it.effect.each(["confirmed", "refused"] as const)(
    "[#70637] a background command the provider stopped ends when the interrupt is %s",
    (interrupt) => {
      const t1 = Thread.ref(`closed-session-stopped-shell-${interrupt}`);
      return Story.make({
        name: `closed-session-stopped-shell-${interrupt}`,
        // The provider removed the shell before it answered the interrupt, or never answered.
        providers: { codex: { backgroundTaskProbeAfterStop: () => Effect.succeed(() => false) } },
      })(
        Story.runningTurn(t1, "serve and build"),
        Story.emit(
          Provider.commandItem(t1, { id: "serve", command: "sleep 900", nativeId: "shell-1" }),
        ),
        Story.emit(
          Provider.turnItem(t1, {
            id: "build",
            type: "command_execution",
            input: "make",
            status: "running",
          }),
        ),
        Story.emit(Provider.backgroundTasks(t1, [{ taskId: "shell-1", kind: "command" }])),
        Story.closeSession(t1),
        ...(interrupt === "confirmed"
          ? [
              Story.call(Provider.interruptTurn, { threadId: t1 }),
              Story.succeed(Provider.interruptTurn),
            ]
          : [Story.advance("30 seconds")]),
        Story.runs(t1, ["failed"]),
        Story.projection(t1, (p) => {
          assert.deepEqual(
            p.turnItems.flatMap((item) =>
              item.type === "command_execution" ? [[item.id, item.status]] : [],
            ),
            [
              ["serve", "interrupted"],
              // Only a confirmed interrupt says the turn's own command stopped.
              ["build", interrupt === "confirmed" ? "interrupted" : "running"],
            ],
          );
        }),
        Story.shell(t1, (shell) => {
          assert.deepEqual(
            shell.pendingBackgroundTasks?.map((task) => task.taskId),
            interrupt === "confirmed" ? [] : ["build"],
          );
        }),
      );
    },
  );

  it.effect("[#70637] a shell the provider still runs after the close stays running", () => {
    const t1 = Thread.ref("closed-session-surviving-shell");
    return Story.make({
      name: "closed-session-surviving-shell",
      providers: {
        codex: {
          backgroundTaskProbeAfterStop: () => Effect.succeed((nativeId) => nativeId === "shell-1"),
        },
      },
    })(
      Story.runningTurn(t1, "serve and build"),
      Story.emit(
        Provider.commandItem(t1, { id: "serve", command: "sleep 900", nativeId: "shell-1" }),
      ),
      Story.emit(
        Provider.turnItem(t1, {
          id: "build",
          type: "command_execution",
          input: "make",
          status: "running",
        }),
      ),
      Story.closeSession(t1),
      // The shared server confirms the turn's interrupt but could not remove the shell.
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.turnItems.flatMap((item) =>
            item.type === "command_execution" ? [[item.id, item.status]] : [],
          ),
          [
            ["serve", "running"],
            ["build", "interrupted"],
          ],
        );
      }),
    );
  });

  it.effect("[#65778] a native child's completion is stored once writes work again", () => {
    const parent = Thread.ref("failed-completion-parent");
    const child = Thread.ref("failed-completion-child");
    return story(
      Story.runningTurn(parent, "spawn and finish"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.emit(Provider.turnCompleted(parent)),
      Story.failWrites(true),
      Story.emit(Provider.noWait(Provider.nativeChild(parent, { child, status: "completed" }))),
      Story.failWrites(false),
      Story.advance("30 seconds"),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.status, "completed");
      }),
    );
  });

  it.effect(
    "[#65778] a held write does not reopen a native child that Stop ended meanwhile",
    () => {
      const parent = Thread.ref("held-write-parent");
      const child = Thread.ref("held-write-child");
      const running = Provider.noWait(Provider.nativeChild(parent, { child, status: "running" }));
      return story(
        Story.runningTurn(parent, "spawn and finish"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.failWrites(true),
        Story.emit(running),
        Story.failWrites(false),
        Story.advance("100 millis"),
        Story.when(Thread.stop(parent)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "interrupted");
        }),
        Story.advance("30 seconds"),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "interrupted");
        }),
      );
    },
  );

  it.effect(
    "[#66172] a completed turn settles as completed and keeps tracking its child after a transient storage error",
    () => {
      const parent = Thread.ref("terminal-write-retry-parent");
      const child = Thread.ref("terminal-write-retry-child");
      let beforeOutageAt = 0;
      return story(
        Story.runningTurn(parent, "spawn and finish"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.projection(parent, (p) => {
          beforeOutageAt = DateTime.toEpochMillis(p.runs[0]!.startedAt!);
        }),
        Story.failWrites(true),
        // Adapters report the ended turn before its terminal, so the outage meets this write first.
        Story.emit(Provider.noWait(Provider.turnCompletedSnapshot(parent))),
        Story.emit(Provider.noWait(Provider.turnCompleted(parent))),
        Story.advance("10 seconds"),
        Story.failWrites(false),
        Story.advance("30 seconds"),
        Story.runs(parent, ["completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.providerTurns[0]?.status, "completed");
          assert.equal(p.turnItems.filter((item) => item.type === "error").length, 0);
          assert.isBelow(DateTime.toEpochMillis(p.runs[0]!.completedAt!) - beforeOutageAt, 5_000);
          assert.isBelow(
            DateTime.toEpochMillis(p.providerTurns[0]!.completedAt!) - beforeOutageAt,
            5_000,
          );
        }),
        Story.emit(Provider.nativeChild(parent, { child, status: "completed" })),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "completed");
        }),
      );
    },
  );

  it.effect(
    "[#66172] a completed turn survives a transient storage error during finalization and runs queued follow-ups",
    () => {
      const t1 = Thread.ref("finalize-write-retry-queue");
      const child = Thread.ref("finalize-write-retry-child");
      let snapshotCompletedAt = 0;
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "follow-up")),
        Story.emit(Provider.nativeChild(t1, { child, status: "running" })),
        // With the provider_turn already stored as completed, ingestDelivered writes nothing and
        // the first storage write is finalizeRootRun's writeIfRunCurrent.
        Story.emit(Provider.turnCompletedSnapshot(t1)),
        Story.projection(t1, (p) => {
          snapshotCompletedAt = DateTime.toEpochMillis(p.providerTurns[0]!.completedAt!);
        }),
        Story.failWrites(true),
        Story.emit(Provider.noWait(Provider.turnCompleted(t1))),
        Story.advance("10 seconds"),
        Story.failWrites(false),
        Story.advance("30 seconds"),
        Story.projection(t1, (p) => {
          assert.equal(p.subagents[0]?.status, "running");
        }),
        Story.turnStarts(t1, "follow-up"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
        Story.projection(t1, (p) => {
          assert.isBelow(
            DateTime.toEpochMillis(p.runs[0]!.completedAt!) - snapshotCompletedAt,
            5_000,
          );
        }),
      );
    },
  );

  it.effect(
    "[#66172] a child that outlives its failed root settles when a refused write ends the run's stream",
    () => {
      const parent = Thread.ref("refused-write-parent");
      const child = Thread.ref("refused-write-child");
      return story(
        Story.runningTurn(parent, "spawn and fail"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.failWrites("refused"),
        Story.emit(
          Provider.noWait(
            Provider.turnFailed(parent, { message: "root failed", childTurnsContinue: true }),
          ),
        ),
        Story.failWrites(false),
        Story.advance("30 seconds"),
        Story.runs(parent, ["failed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "failed");
        }),
      );
    },
  );

  it.effect("[#66172] Stop still wins over a completed turn whose terminal write was held", () => {
    const t1 = Thread.ref("terminal-write-held-stop");
    return story(
      Story.runningTurn(t1, "finish the task"),
      Story.failWrites(true),
      Story.emit(Provider.noWait(Provider.turnCompleted(t1))),
      Story.advance("10 seconds"),
      Story.failWrites(false),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.fail(
        Provider.interruptTurn,
        (call) =>
          new ProviderAdapter.ProviderAdapterInterruptError({
            driver: call.driver,
            providerThreadId: call.providerThreadId,
            providerTurnId: call.providerTurnId,
            cause: "Provider turn is not active.",
          }),
      ),
      Story.runs(t1, ["interrupted"]),
      Story.projection(t1, (p) => {
        assert.equal(p.providerTurns[0]?.status, "interrupted");
      }),
      Story.advance("30 seconds"),
      Story.runs(t1, ["interrupted"]),
      Story.projection(t1, (p) => {
        assert.equal(p.providerTurns[0]?.status, "interrupted");
      }),
    );
  });

  it.effect(
    "[PR #21615] a superseded attempt's late terminal cannot overwrite its replacement or cascade into its children",
    () => {
      const t1 = Thread.ref("stale-attempt");
      const child = Thread.ref("stale-attempt-child");
      let checkpointsBefore = 0;
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.restart(t1, "replacement")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "replacement"),
        Story.emit(Provider.nativeChild(t1, { child, status: "running" })),
        Story.projection(t1, (p) => {
          checkpointsBefore = p.checkpoints.length;
        }),

        // The first attempt reports late, after the replacement took over.
        Story.emit(Provider.noWait(Provider.fromPreviousTurn(Provider.turnCompleted(t1)))),
        Story.projection(t1, (p) => {
          assert.equal(p.runs.at(-1)?.status, "running");
          assert.equal(p.subagents[0]?.status, "running");
          assert.equal(p.checkpoints.length, checkpointsBefore);
        }),
        Story.emit(Provider.nativeChild(t1, { child, status: "completed" })),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("[PR #35710] captures a fork's baseline before prompting the provider", () => {
    const forkStory = Story.make({ name: "run-execution-fork-baseline" });
    const parent = Thread.ref("baseline-parent");
    const fork = Thread.ref("baseline-fork");
    return forkStory(
      Story.runningTurn(parent, "explore"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, fork)),
      Story.when(Thread.send(fork, "try another approach")),
      Story.call(Provider.forkThread, { threadId: fork }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(fork),
      Story.emit(Provider.turnCompleted(fork)),
      // The baseline the fork captured before its first prompt is a usable checkpoint.
      Story.projection(fork, (p) => {
        const baseline = p.checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === 0);
        assert.equal(baseline?.status, "ready");
      }),
    );
  });

  it.effect(
    "[#17154] Stop settles a run's native children and a late child completion cannot reopen them",
    () => {
      const parent = Thread.ref("stop-cascade-parent");
      const child = Thread.ref("stop-cascade-child");
      return story(
        Story.runningTurn(parent, "spawn a helper"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.when(Thread.stop(parent)),
        Story.turnInterrupts(parent),
        Story.projection(parent, (p) => assert.equal(p.subagents[0]?.status, "interrupted")),
        Story.emit(
          Provider.noWait(
            Provider.nativeChild(parent, {
              child,
              status: "completed",
              result: "should-not-apply",
            }),
          ),
        ),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "interrupted");
          assert.isNull(p.subagents[0]?.result ?? null);
        }),
      );
    },
  );
});
