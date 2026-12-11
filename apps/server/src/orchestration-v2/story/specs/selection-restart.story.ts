import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";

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

  const accountSwitchModes = [
    "active",
    "idle",
    "selection-command",
    "pooled",
    "separate-home",
    "active-separate-home",
  ] as const;

  it.effect.each(accountSwitchModes)(
    "preserves native history only for compatible account switches (%s)",
    (mode) => {
      const active = mode === "active" || mode === "active-separate-home";
      const separateHome = mode === "separate-home" || mode === "active-separate-home";
      const pooled = mode === "pooled";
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

        ...(mode === "selection-command"
          ? [Story.when(Thread.switchProvider(t1, shadowSelection))]
          : []),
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
});
