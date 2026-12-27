import { assert, describe, it } from "@effect/vitest";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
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

  /** The provider accepts each restart interrupt but never reports the turn ended. */
  const ignoredSoftInterrupts = (t1: ReturnType<typeof Thread.ref>) =>
    Array.from({ length: 4 }, () => [
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.advance("10 seconds"),
    ]).flat();
  const unconfirmedRestartInterrupts = (t1: ReturnType<typeof Thread.ref>) => [
    ...ignoredSoftInterrupts(t1),
    // The last attempt uses the hard stop before the server gives up.
    Story.call(Provider.interruptTurn, { threadId: t1, requestRuntimeRestart: true }),
    Story.succeed(Provider.interruptTurn),
    Story.advance("10 seconds"),
  ];
  const handoffStory = (name: string) =>
    Story.make({
      name,
      defaultModel: codexModel,
      providers: {
        codex: {
          driver: "codex",
          planSelectionTransition: ({ current, target }) =>
            Effect.succeed(
              current.model === target.model
                ? { type: "apply_on_next_turn" }
                : { type: "create_with_handoff" },
            ),
        },
      },
    });
  const otherModel = { ...codexModel, model: "restart-model-b" };

  it.effect("[#66223] a restart starts once its last hard stop ends the old turn", () => {
    const story = Story.make({ name: "restart-hard-stop", defaultModel: codexModel });
    const t1 = Thread.ref("restart-hard-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.restart(t1, "second")),
      ...ignoredSoftInterrupts(t1),
      Story.call(Provider.interruptTurn, { threadId: t1, requestRuntimeRestart: true }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "second"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
    );
  });

  it.effect.each([
    ["Stop", "same model"],
    ["Stop", "create_with_handoff"],
    ["archive", "same model"],
  ] as const)("[#66223] %s reaches the turn a restart gave up on (%s)", ([action, mode]) => {
    const story = handoffStory("restart-gave-up-stop");
    const t1 = Thread.ref("restart-gave-up-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(
        Thread.restart(t1, "second", mode === "same model" ? {} : { modelSelection: otherModel }),
      ),
      ...unconfirmedRestartInterrupts(t1),
      Story.runs(t1, ["failed"]),

      Story.when(action === "Stop" ? Thread.stop(t1) : Thread.archive(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1, requestRuntimeRestart: true }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      ...(action === "archive"
        ? [
            Story.call(Provider.unloadThread, { threadId: t1 }),
            Story.succeed(Provider.unloadThread),
          ]
        : []),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.providerTurns.map((turn) => turn.status),
          ["interrupted"],
        );
      }),
    );
  });

  it.effect("[#66223] the message after a restart gave up stops the old turn first", () => {
    const story = handoffStory("restart-gave-up-send");
    const t1 = Thread.ref("restart-gave-up-send");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.restart(t1, "second", { modelSelection: otherModel })),
      ...unconfirmedRestartInterrupts(t1),
      Story.runs(t1, ["failed"]),

      Story.when(Thread.send(t1, "third", { modelSelection: otherModel })),
      Story.call(Provider.interruptTurn, { threadId: t1, requestRuntimeRestart: true }),
      Story.succeed(Provider.interruptTurn),
      Story.turnStarts(t1, /third/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(p.providerTurns.map((turn) => turn.status).toSorted(), [
          "completed",
          "interrupted",
        ]);
      }),
    );
  });

  it.effect.each(["stop", "send"] as const)(
    "[#66223] a failed release keeps a given-up turn on its old account (then %s)",
    (next) => {
      const primarySelection = {
        instanceId: ProviderInstanceId.make("codex_primary"),
        model: "gpt-5.4",
      };
      const shadowSelection = {
        instanceId: ProviderInstanceId.make("codex_shadow"),
        model: "gpt-5.4",
      };
      const account = {
        driver: "codex",
        scriptResumeThread: true,
        continuationKey: "codex:home:/shared",
      } as const;
      const story = Story.make({
        name: "account-switch-gave-up",
        defaultModel: primarySelection,
        providers: { codex_primary: account, codex_shadow: account },
      });
      const { codex_primary: primary, codex_shadow: shadow } = story.providers;
      const t1 = Thread.ref("account-switch-gave-up");
      const hardStop = [
        Story.call(primary.interruptTurn, { threadId: t1, requestRuntimeRestart: true }),
        Story.succeed(primary.interruptTurn),
      ];
      return story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        Story.turnStarts(t1, "first", { provider: primary }),
        Story.when(Thread.restart(t1, "second", { modelSelection: shadowSelection })),
        ...unconfirmedRestartInterrupts(t1),

        Story.when(Thread.send(t1, "third", { modelSelection: shadowSelection })),
        hardStop,
        Story.call(primary.unloadThread, { threadId: t1 }),
        Story.fail(
          primary.unloadThread,
          (call) =>
            new ProviderAdapterProtocolError({ driver: call.driver, detail: "thread not closed" }),
        ),
        Story.runs(t1, ["failed", "failed"]),

        ...(next === "stop"
          ? [
              Story.when(Thread.stop(t1)),
              hardStop,
              Story.emit(Provider.turnInterrupted(t1)),
              Story.projection(t1, (p) => {
                assert.deepEqual(
                  p.providerTurns.map((turn) => turn.status),
                  ["interrupted"],
                );
              }),
            ]
          : [
              // Shadow starts only after the old account lets go of the native thread.
              Story.when(Thread.send(t1, "fourth", { modelSelection: shadowSelection })),
              hardStop,
              Story.call(primary.unloadThread, { threadId: t1 }),
              Story.succeed(primary.unloadThread),
              Story.call(shadow.resumeThread, { threadId: t1 }),
              Story.succeed(shadow.resumeThread),
              Story.turnStarts(t1, /fourth/, { provider: shadow }),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["failed", "failed", "completed"]),
            ]),
      );
    },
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
