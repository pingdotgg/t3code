import { assert, describe, it } from "@effect/vitest";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

describe("Spec: Selection Restart & Account Switches", () => {
  const primaryId = ProviderInstanceId.make("codex_primary");
  const shadowId = ProviderInstanceId.make("codex_shadow");
  const modelA = { instanceId: primaryId, model: "restart-model-a" };
  const modelB = { instanceId: primaryId, model: "restart-model-b" };

  it.effect("retries a failed selection restart session open before completing", () => {
    const story = Story.make({
      name: "selection-restart-retry-open",
      defaultModel: modelA,
      providers: {
        codex_primary: {
          driver: "codex",
          scriptOpenSession: true,
          planSelectionTransition: ({ current, target }) =>
            Effect.succeed(
              current.model === target.model
                ? { type: "apply_on_next_turn" }
                : { type: "restart_session" },
            ),
        },
      },
    });
    const t1 = Thread.ref("retry-open");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      Story.call(Provider.openSession, { threadId: t1, model: modelA.model }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(t1, "first", { model: modelA.model }),

      // Restart active turn on model B: old turn interrupts, first replacement open fails,
      // outbox retry opens the replacement session cleanly and completes the run.
      Story.when(Thread.restart(t1, "second", { modelSelection: modelB })),
      Story.turnInterrupts(t1),
      Story.call(Provider.openSession, { threadId: t1, model: modelB.model }),
      Story.fail(Provider.openSession, Provider.openSessionError("simulated open failure")),
      Story.advance("10 seconds"),
      Story.call(Provider.openSession, { threadId: t1, model: modelB.model }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(t1, "second", { model: modelB.model }),
      Story.emit(Provider.turnCompleted(t1)),

      Story.runs(t1, ["completed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.attempts.map((attempt) => attempt.status),
          ["superseded", "completed"],
        );
        assert.deepEqual(
          p.providerTurns.map((turn) => turn.status),
          ["interrupted", "completed"],
        );
        assert.isFalse(
          p.turnItems.some(
            (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
          ),
        );
        assert.equal(p.runs.at(-1)?.modelSelection.model, modelB.model);
        assert.deepEqual(
          p.turnItems.flatMap((item) =>
            item.type === "user_message" && item.modelSwitch !== undefined
              ? [item.modelSwitch]
              : [],
          ),
          [{ from: modelA, to: modelB }],
        );
        const replacement = p.providerSessions.find((session) => session.model === modelB.model);
        assert.isDefined(replacement);
        assert.equal(p.providerThreads[0]?.providerSessionId, replacement.id);
        assert.notEqual(p.providerSessions[0]?.id, replacement.id);
      }),
    );
  });

  const accountSwitchModes = ["active", "pooled", "active-pooled", "separate-home"] as const;

  it.effect.each(accountSwitchModes)(
    "preserves native history only for compatible account switches (%s)",
    (mode) => {
      const active = mode === "active" || mode === "active-pooled";
      const separateHome = mode === "separate-home";
      const pooled = mode === "pooled" || mode === "active-pooled";
      const capabilities = pooled
        ? {}
        : {
            sessions: {
              supportsMultipleProviderThreadsPerSession: false,
              supportsModelSwitchInSession: false,
            },
          };
      const primarySelection = { instanceId: primaryId, model: "gpt-5.4" };
      const shadowSelection = { instanceId: shadowId, model: "gpt-5.4" };
      const story = Story.make({
        name: `account-switch-${mode}`,
        defaultModel: primarySelection,
        providers: {
          codex_primary: {
            driver: "codex",
            capabilities,
            scriptResumeThread: true,
            continuationKey: separateHome ? "codex:home:/primary" : "codex:home:/shared",
          },
          codex_shadow: {
            driver: "codex",
            capabilities,
            scriptResumeThread: true,
            continuationKey: separateHome ? "codex:home:/shadow" : "codex:home:/shared",
          },
        },
      });
      const { codex_primary: primary, codex_shadow: shadow } = story.providers;
      const t1 = Thread.ref(`switch-${mode}`);
      let originalProviderThreadId = "";
      let originalSessionId = "";

      return story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        Story.turnStarts(t1, "first", { provider: primary }),
        ...(active ? [] : [Story.emit(Provider.turnCompleted(t1))]),
        Story.projection(t1, (p) => {
          const current = p.providerThreads.find((pt) => pt.id === p.thread.activeProviderThreadId);
          assert.isDefined(current);
          originalProviderThreadId = current.id;
          originalSessionId = current.providerSessionId ?? "";
        }),

        Story.when(
          active
            ? Thread.restart(t1, "second", { modelSelection: shadowSelection })
            : Thread.send(t1, "second", { modelSelection: shadowSelection }),
        ),
        ...(active ? [Story.turnInterrupts(t1, { provider: primary })] : []),
        ...(pooled
          ? [
              Story.call(primary.unloadThread, { threadId: t1 }),
              Story.succeed(primary.unloadThread),
            ]
          : []),

        ...(separateHome
          ? [
              // Incompatible account home creates a fresh thread with handoff, never resumes.
              Story.turnStarts(t1, /first[\s\S]*second/, { provider: shadow }),
              Story.emit(Provider.turnCompleted(t1)),
              Story.projection(t1, (p) => {
                const target = p.providerThreads.find(
                  (pt) => pt.id === p.thread.activeProviderThreadId,
                );
                assert.isDefined(target);
                assert.notEqual(target.id, originalProviderThreadId);
                assert.lengthOf(p.contextHandoffs, 1);
                assert.lengthOf(p.contextTransfers, 1);
                assert.deepEqual(
                  p.turnItems.flatMap((item) =>
                    item.type === "handoff" ? [item.contextHandoffId] : [],
                  ),
                  [p.contextHandoffs[0]!.id],
                );
              }),
            ]
          : [
              // Compatible account home resumes the native thread directly with no handoff,
              // then round-trips back to the original instance just as cleanly.
              Story.call(shadow.resumeThread, { threadId: t1 }),
              Story.succeed(shadow.resumeThread),
              Story.turnStarts(t1, "second", { provider: shadow }),
              Story.emit(Provider.turnCompleted(t1)),
              Story.projection(t1, (p) => {
                const target = p.providerThreads.find(
                  (pt) => pt.id === p.thread.activeProviderThreadId,
                );
                assert.isDefined(target);
                assert.equal(target.id, originalProviderThreadId);
                assert.equal(target.providerInstanceId, shadowId);
                assert.notEqual(target.providerSessionId, originalSessionId);
                assert.isEmpty(p.contextHandoffs);
                assert.isEmpty(p.contextTransfers);
              }),

              Story.when(Thread.send(t1, "third", { modelSelection: primarySelection })),
              ...(pooled
                ? [
                    Story.call(shadow.unloadThread, { threadId: t1 }),
                    Story.succeed(shadow.unloadThread),
                  ]
                : []),
              Story.call(primary.resumeThread, { threadId: t1 }),
              Story.succeed(primary.resumeThread),
              Story.turnStarts(t1, "third", { provider: primary }),
              Story.emit(Provider.turnCompleted(t1)),
              Story.projection(t1, (p) => {
                const returned = p.providerThreads.find(
                  (pt) => pt.id === p.thread.activeProviderThreadId,
                );
                assert.equal(returned?.id, originalProviderThreadId);
                assert.equal(returned?.providerInstanceId, primaryId);
                assert.isEmpty(p.contextHandoffs);
              }),
            ]),
      );
    },
  );

  it.effect.each(["text", "image", "terminal"] as const)(
    "a mid-run account switch requeues a held steer only when the handoff omits content (%s)",
    (kind) => {
      const capabilities = {
        sessions: {
          supportsMultipleProviderThreadsPerSession: false,
          supportsModelSwitchInSession: false,
        },
      };
      const primarySelection = { instanceId: primaryId, model: "gpt-5.4" };
      const shadowSelection = { instanceId: shadowId, model: "gpt-5.4" };
      const story = Story.make({
        name: `held-steer-${kind}`,
        defaultModel: primarySelection,
        providers: {
          codex_primary: {
            driver: "codex",
            capabilities,
            continuationKey: "codex:home:/primary",
          },
          codex_shadow: {
            driver: "codex",
            capabilities,
            continuationKey: "codex:home:/shadow",
          },
        },
      });
      const { codex_primary: primary, codex_shadow: shadow } = story.providers;
      const t1 = Thread.ref(`held-steer-${kind}`);
      const image = ChatImageAttachment.make({
        type: "image",
        id: ChatAttachmentId.make("held-image-12345678-1234-1234-1234-123456789abc"),
        name: "held.png",
        mimeType: "image/png",
        sizeBytes: 4,
      });
      const steer = Thread.steer(
        t1,
        kind === "terminal"
          ? "held steer [Terminal 1 lines 1-1](t3-context://v1/terminal/ctx_held)"
          : "held steer",
        { attachments: kind === "image" ? [image] : [] },
      );
      const terminalContext: OrchestrationMessageContext = {
        version: 1,
        records: [
          {
            version: 1,
            contextId: ComposerContextId.make("ctx_held"),
            kind: "terminal",
            label: "Terminal 1 lines 1-1",
            terminalId: "term-1",
            terminalLabel: "Terminal 1",
            lineStart: 1,
            lineEnd: 1,
            text: "held terminal output",
          },
        ],
      };
      const heldSteer =
        kind !== "terminal" || steer.peerId !== undefined
          ? steer
          : {
              ...steer,
              build: (...args: Parameters<typeof steer.build>) =>
                steer
                  .build(...args)
                  .pipe(
                    Effect.map((command) =>
                      command.type === "message.dispatch"
                        ? { ...command, context: terminalContext }
                        : command,
                    ),
                  ),
            };
      const heldRuns = (p: OrchestrationV2ThreadProjection) => {
        const held = p.turnItems.find(
          (item) => item.type === "user_message" && item.inputIntent === "steer",
        );
        return p.runs.filter(
          (run) => held?.type === "user_message" && run.userMessageId === held.messageId,
        );
      };

      return story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        Story.turnStarts(t1, "first", { provider: primary }),
        // The provider still holds this steer when the account switch hands the context away.
        Story.when(heldSteer),
        Story.call(primary.steerTurn, {
          threadId: t1,
          text: kind === "terminal" ? /held steer[\s\S]*held terminal output/ : "held steer",
        }),
        Story.succeed(primary.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),

        Story.when(Thread.restart(t1, "second", { modelSelection: shadowSelection })),
        Story.turnInterrupts(t1, { provider: primary }),
        Story.turnStarts(t1, /first[\s\S]*held steer[\s\S]*second/, { provider: shadow }),
        Story.when(Thread.queue(t1, "after", { modelSelection: shadowSelection })),
        Story.emit(Provider.turnCompleted(t1)),

        ...(kind !== "text"
          ? [
              // The handoff carried only the steer's raw text, so the steer still requeues with its
              // image or terminal output.
              Story.turnStarts(
                t1,
                kind === "terminal" ? /held steer[\s\S]*held terminal output/ : /held steer/,
                { provider: primary },
              ),
              Story.emit(Provider.turnCompleted(t1)),
              Story.turnStarts(t1, /after/, { provider: shadow }),
              Story.emit(Provider.turnCompleted(t1)),
              Story.projection(t1, (p) => assert.lengthOf(heldRuns(p), 1)),
            ]
          : [
              // The handoff carried the held steer, so the run's end must not send it again.
              Story.turnStarts(t1, /after/, { provider: shadow }),
              Story.emit(Provider.turnCompleted(t1)),
              Story.projection(t1, (p) => {
                assert.isEmpty(heldRuns(p));
                assert.equal(
                  p.turnItems.find(
                    (item) => item.type === "user_message" && item.inputIntent === "steer",
                  )?.status,
                  "completed",
                );
              }),
            ]),
      );
    },
  );

  it.effect("[#54516] retries the release after the old account keeps a steered thread", () => {
    const primarySelection = { instanceId: primaryId, model: "gpt-5.4" };
    const shadowSelection = { instanceId: shadowId, model: "gpt-5.4" };
    const account = {
      driver: "codex",
      scriptResumeThread: true,
      continuationKey: "codex:home:/shared",
    } as const;
    const story = Story.make({
      name: "account-switch-unreleased",
      defaultModel: primarySelection,
      providers: { codex_primary: account, codex_shadow: account },
    });
    const { codex_primary: primary, codex_shadow: shadow } = story.providers;
    const t1 = Thread.ref("switch-unreleased");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      Story.turnStarts(t1, "first", { provider: primary }),
      Story.when(Thread.restart(t1, "second", { modelSelection: shadowSelection })),
      Story.turnInterrupts(t1, { provider: primary }),
      Story.call(primary.unloadThread, { threadId: t1 }),
      Story.fail(
        primary.unloadThread,
        (call) =>
          new ProviderAdapterProtocolError({ driver: call.driver, detail: "thread not closed" }),
      ),
      Story.runs(t1, ["failed"]),

      Story.when(Thread.send(t1, "third", { modelSelection: shadowSelection })),
      Story.call(primary.unloadThread, { threadId: t1 }),
      Story.succeed(primary.unloadThread),
      Story.call(shadow.resumeThread, { threadId: t1 }),
      Story.succeed(shadow.resumeThread),
      // The failed run's message never reached a provider, so it goes along with this one.
      Story.turnStarts(t1, /second[\s\S]*third/, { provider: shadow }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed"]),
      Story.projection(t1, (p) => {
        assert.lengthOf(p.providerThreads, 1);
        assert.equal(p.providerThreads[0]?.providerInstanceId, shadowId);
      }),
    );
  });
});

describe("Regressions: Selection Restart & Workspace Handoff", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "restart-model-a",
  };

  it.effect.each([{ mode: "pooled" }, { mode: "exclusive" }] as const)(
    "[#22971] [#39410] a workspace handoff on a $mode session resumes in the worktree",
    ({ mode }) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`story-handoff-${mode}`);
        const handoffCwd = yield* checkpointWorkspace(`story-handoff-${mode}-target`);
        const exclusive = mode === "exclusive";
        let nativeThreadId: string | undefined;
        const story = Story.make({
          name: `workspace-handoff-${mode}`,
          defaultModel: codexModel,
          providers: {
            codex: {
              driver: "codex",
              scriptResumeThread: true,
              capabilities: exclusive
                ? {
                    sessions: {
                      supportsMultipleProviderThreadsPerSession: false,
                      supportsModelSwitchInSession: false,
                    },
                  }
                : {},
            },
          },
        });
        const t1 = Thread.ref(`handoff-${mode}`);
        const handoffTool = {
          id: TurnItemId.make(`turn-item:handoff:${mode}:tool`),
          type: "dynamic_tool",
          toolName: exclusive ? "mcp__t3-code__t3_worktree_handoff" : "t3-code.t3_worktree_handoff",
          input: { branch: "repro-handoff" },
          output: null,
        } as const;

        yield* story(
          Story.when(Thread.create(t1, { worktreePath: cwd })),
          Story.when(Thread.send(t1, "move to a worktree")),
          Story.call(Provider.startTurn, { threadId: t1, text: "move to a worktree", cwd }),
          Story.succeed(Provider.startTurn),
          Story.emit(Provider.turnRunning(t1)),
          Story.projection(t1, (p) => {
            nativeThreadId = p.providerThreads[0]?.nativeThreadRef?.nativeId ?? undefined;
            assert.isDefined(nativeThreadId);
          }),
          Story.emit(Provider.turnItem(t1, { ...handoffTool, status: "running" })),

          // Handoff rebinds the thread's worktree and commits a queued continuation in one command.
          Story.when(
            Thread.updateMetadata(t1, {
              branch: "repro-handoff",
              worktreePath: handoffCwd,
              continuation: "resume",
            }),
          ),
          // Pooled sessions interrupt and unload the old turn; the server settles the handoff run as completed.
          ...(exclusive
            ? []
            : [
                Story.call(Provider.interruptTurn, { threadId: t1 }),
                Story.succeed(Provider.interruptTurn),
                Story.emit(Provider.turnItem(t1, { ...handoffTool, status: "interrupted" })),
                Story.emit(Provider.noWait(Provider.turnInterrupted(t1))),
                Story.call(Provider.unloadThread, { threadId: t1 }),
                Story.succeed(Provider.unloadThread),
              ]),
          Story.call(Provider.resumeThread, { threadId: t1, nativeThreadId: /^native:/ }),
          Story.succeed(Provider.resumeThread),
          Story.call(Provider.startTurn, {
            threadId: t1,
            text: /Handoff succeeded\..*If work remains, continue here\. Otherwise, confirm the move and stop\./,
            cwd: handoffCwd,
          }),
          Story.succeed(Provider.startTurn),
          Story.emit(Provider.turnRunning(t1)),
          Story.emit(Provider.turnCompleted(t1)),

          Story.runs(t1, ["completed", "completed"]),
          Story.projection(t1, (p) => {
            assert.equal(p.thread.worktreePath, handoffCwd);
            assert.deepEqual(
              p.turnItems.filter((item) => item.type === "user_message").map((item) => item.text),
              ["move to a worktree"],
            );
            assert.isTrue(
              p.turnItems.some(
                (item) => item.type === "notification" && item.summary === "Resumed thread",
              ),
            );
            assert.equal(p.runs[1]?.providerThreadId, p.runs[0]?.providerThreadId);
            assert.equal(p.providerThreads[0]?.nativeThreadRef?.nativeId, nativeThreadId);
            assert.isFalse(
              p.turnItems.some(
                (item) => item.type === "run_interrupt_result" || item.type === "error",
              ),
            );
            assert.equal(
              p.turnItems.find((item) => item.id === handoffTool.id)?.status,
              "completed",
            );
          }),
        );
      }),
  );

  it.effect("[#64083] a handoff that lands after Stop moves the thread without resuming it", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("story-handoff-stopped");
      const handoffCwd = yield* checkpointWorkspace("story-handoff-stopped-target");
      const story = Story.make({ name: "handoff-stopped-caller", defaultModel: codexModel });
      const t1 = Thread.ref("handoff-stopped-caller");
      yield* story(
        Story.when(Thread.create(t1, { worktreePath: cwd })),
        Story.when(Thread.send(t1, "move to a worktree")),
        Story.call(Provider.startTurn, { threadId: t1, cwd }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.when(Thread.interrupt(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.when(Thread.updateMetadata(t1, { worktreePath: handoffCwd, continuation: "resume" })),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),
        Story.runs(t1, ["interrupted"]),
        Story.projection(t1, (p) => {
          assert.equal(p.thread.worktreePath, handoffCwd);
        }),
      );
    }),
  );

  it.effect(
    "[PR #27141] Stop during a restart interrupts the turn the restart could not stop",
    () => {
      const story = Story.make({ name: "stop-during-restart", defaultModel: codexModel });
      const t1 = Thread.ref("stop-during-restart");
      const softCancel = Story.tag("soft-cancel", Provider.interruptTurn);
      const hardStop = Story.tag("hard-stop", Provider.interruptTurn);

      return story(
        Story.runningTurn(t1, "first"),
        // Restart's soft interrupt hangs (wedged provider); user Stop sends requestRuntimeRestart=true.
        Story.when(Thread.restart(t1, "Are you still going?")),
        Story.call(softCancel, { threadId: t1 }),
        Story.when(Thread.interrupt(t1)),
        Story.call(hardStop, { threadId: t1, requestRuntimeRestart: true }),
        Story.succeed(hardStop),
        Story.emit(Provider.turnInterrupted(t1)),

        Story.runs(t1, ["interrupted"]),
        Story.projection(t1, (p) => {
          assert.deepEqual(
            p.providerTurns.map((turn) => turn.status),
            ["interrupted"],
          );
        }),
      );
    },
  );

  it.effect(
    "[#66454] recovering a stopped turn keeps a late report that its prompt was dropped",
    () => {
      const thread = Thread.ref("stopped-restart-dropped");
      const restart = Story.tag("restart", Provider.interruptTurn);
      const reported = Story.projection(thread, ({ providerTurns }) => {
        assert.isTrue(providerTurns[0]?.promptDropped);
      });
      return Story.make({ name: "stopped-restart-dropped" })(
        Story.runningTurn(thread, "first"),
        Story.when(Thread.restart(thread, "second")),
        Story.call(restart, { threadId: thread }),
        Story.when(Thread.stop(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread, requestRuntimeRestart: true }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("3 seconds"),
        Story.runs(thread, ["interrupted"]),
        Story.when(Thread.send(thread, "third")),
        Story.call(Provider.interruptTurn, { threadId: thread, requestRuntimeRestart: true }),
        Story.emit(Provider.turnInterrupted(thread, { promptDropped: true })),
        reported,
        Story.succeed(Provider.interruptTurn),
        reported,
        Story.turnStarts(thread, /third/),
        Story.emit(Provider.turnCompleted(thread)),
      );
    },
  );
});
