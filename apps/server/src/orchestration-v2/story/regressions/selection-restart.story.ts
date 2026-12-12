import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, TurnItemId } from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";

describe("Regressions: Selection Restart & Workspace Handoff", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "restart-model-a",
  };

  it.effect.each(["pooled", "exclusive"] as const)(
    "[#22971] [#39410] [#54236] a workspace handoff on a %s session completes its run and starts the queued continuation",
    (mode) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`story-handoff-${mode}`);
        const handoffCwd = yield* checkpointWorkspace(`story-handoff-${mode}-target`);
        const exclusive = mode === "exclusive";
        const story = Story.make({
          name: `workspace-handoff-${mode}`,
          defaultModel: codexModel,
          providers: {
            codex: {
              driver: "codex",
              // An ACP session counts the handoff caller's own open prompt.
              openTurnIsBackgroundWork: exclusive,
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
        const handoffToolId = TurnItemId.make(`turn-item:handoff:${mode}:tool`);

        yield* story(
          Story.when(Thread.create(t1, { worktreePath: cwd })),
          Story.when(Thread.send(t1, "move to a worktree")),
          Story.call(Provider.startTurn, { threadId: t1, text: "move to a worktree", cwd }),
          Story.succeed(Provider.startTurn),
          Story.emit(Provider.turnRunning(t1)),
          ...(exclusive
            ? [
                Story.emit(
                  Provider.turnItem(t1, {
                    id: handoffToolId,
                    type: "dynamic_tool",
                    status: "running",
                    toolName: "t3-code.t3_worktree_handoff",
                    input: {},
                    output: null,
                  }),
                ),
              ]
            : []),

          // Handoff rebinds the thread's worktree and commits a queued continuation in one command.
          Story.when(
            Thread.updateMetadata(t1, {
              branch: "repro-handoff",
              worktreePath: handoffCwd,
              continuation: { text: "continue in the worktree" },
            }),
          ),
          // Pooled sessions interrupt and unload the old turn; the server settles the handoff run as completed.
          ...(exclusive
            ? []
            : [
                Story.call(Provider.interruptTurn, { threadId: t1 }),
                Story.succeed(Provider.interruptTurn),
                Story.emit(Provider.noWait(Provider.turnInterrupted(t1))),
                Story.call(Provider.unloadThread, { threadId: t1 }),
                Story.succeed(Provider.unloadThread),
              ]),
          Story.call(Provider.startTurn, {
            threadId: t1,
            text: /continue in the worktree/,
            cwd: handoffCwd,
          }),
          Story.succeed(Provider.startTurn),
          Story.emit(Provider.turnRunning(t1)),
          Story.emit(Provider.turnCompleted(t1)),

          Story.runs(t1, ["completed", "completed"]),
          Story.projection(t1, (p) => {
            assert.equal(p.thread.worktreePath, handoffCwd);
            assert.isFalse(
              p.turnItems.some(
                (item) => item.type === "run_interrupt_result" || item.type === "error",
              ),
            );
            if (exclusive) {
              assert.equal(
                p.turnItems.find((item) => item.id === handoffToolId)?.status,
                "interrupted",
              );
            }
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
});
