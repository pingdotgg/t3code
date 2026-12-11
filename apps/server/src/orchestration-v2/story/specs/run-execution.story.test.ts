import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  CommandId,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { Provider, Story, Thread } from "../Story.ts";

/** The server browser keeps an agent's tab focused while this holds. */
const browserFocus = (threadId: ThreadId, focused: boolean) =>
  Story.action(`browser focus ${focused ? "held" : "released"} on ${threadId}`, (ctx) =>
    ctx.previewActivity
      .active(threadId)
      .pipe(Effect.tap((active) => Effect.sync(() => assert.equal(active, focused)))),
  );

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
      browserFocus(parent, true),

      // The root finishes while its child keeps working.
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed"]),
      browserFocus(parent, true),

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
      browserFocus(parent, false),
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
        Story.action("the stray child was never created", (ctx) =>
          ctx.orchestrator.getThreadProjection(stray).pipe(
            Effect.match({
              onSuccess: () => assert.fail(`${stray} was adopted`),
              onFailure: (error) => {
                assert.equal(error._tag, "OrchestratorProjectionError");
                if (error._tag === "OrchestratorProjectionError") {
                  assert.match(String(error.cause), /ThreadNotFound/);
                }
              },
            }),
          ),
        ),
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
        browserFocus(t1, false),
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

  it.effect("settles a run's native children when a workspace handoff ends its root turn", () => {
    const parent = Thread.ref("handoff-parent");
    const child = Thread.ref("handoff-child");
    return story(
      Story.runningTurn(parent, "spawn a helper then move to a worktree"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.action("move the thread to a worktree", (ctx) =>
        ctx.orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("handoff-move"),
          threadId: parent,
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
        Story.action("only the final reply was stored", (ctx) =>
          ctx.orchestrator
            .streamStoredEventsFrom({
              threadId: t1,
              eventType: "message.updated",
              throughSequence: Number.MAX_SAFE_INTEGER,
            })
            .pipe(
              Stream.runCollect,
              Effect.map((stored) =>
                assert.deepEqual(
                  stored.flatMap(({ event }) =>
                    event.type === "message.updated" && event.payload.id === "tiny-reply"
                      ? [event.payload.text === final]
                      : [],
                  ),
                  [true],
                ),
              ),
            ),
        ),
      );
    });

    it.effect.each([
      { name: "completed", fails: false },
      { name: "failed with its children continuing", fails: true },
    ])("flushes a continuing child's text without reopening a root that $name", ({ fails }) => {
      const parent = Thread.ref(`idle-child-parent-${fails ? "failed" : "completed"}`);
      const child = Thread.ref(`idle-child-${fails ? "failed" : "completed"}`);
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
          fails
            ? Provider.turnFailed(parent, { message: "root failed", childTurnsContinue: true })
            : Provider.turnCompleted(parent),
        ),
        // The child outlives its root either way.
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
