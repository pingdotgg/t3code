import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import { ClaudeBackgroundWorkBlocksQueryReplacementError } from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE } from "@t3tools/contracts/orchestrationV2";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Provider switch with running background work", () => {
  const claudeId = ProviderInstanceId.make("claude");
  const claude2Id = ProviderInstanceId.make("claude2");
  const claudeModel = { instanceId: claudeId, model: "claude-sonnet-4-6" };
  const claudeOpus = { instanceId: claudeId, model: "claude-opus-4-6" };
  const claude2Model = { instanceId: claude2Id, model: "claude-sonnet-4-6" };
  const tests = {
    taskId: "tests",
    kind: "command" as const,
    description: "Run web then mobile tests one at a time",
  };
  const story = Story.make({
    name: "provider-switch-background-work",
    defaultModel: claudeModel,
    providers: {
      claude: {
        driver: "claudeAgent",
        continuationKey: "claude:home:/shared",
        reportsBackgroundWork: true,
        planSelectionTransition: ({ current, target }) =>
          Effect.succeed(
            current.model === target.model
              ? { type: "apply_on_next_turn" }
              : { type: "restart_session" },
          ),
      },
      claude2: {
        driver: "claudeAgent",
        continuationKey: "claude:home:/shared",
        reportsBackgroundWork: true,
      },
    },
  });
  const { claude, claude2 } = story.providers;
  const stoppedNote = /stopped[\s\S]*Run web then mobile tests one at a time/;

  it.effect(
    "switches provider instead of refusing, stops the old session's command, and tells the new turn",
    () => {
      const t1 = Thread.ref("switch-busy");
      return story(
        Story.runningTurn(t1, "start the test suites"),
        Story.emit(Provider.backgroundTasks(t1, [tests])),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "proceed", { modelSelection: claude2Model })),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(t1, new RegExp(`${stoppedNote.source}[\\s\\S]*proceed`), {
          provider: claude2,
        }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const latest = p.runs.at(-1);
          assert.equal(latest?.providerInstanceId, claude2Id);
          assert.deepEqual(
            latest?.providerSwitchStoppedWork?.map((work) => [work.kind, work.label]),
            [["shell", "Run web then mobile tests one at a time (id tests)"]],
          );
        }),
      );
    },
  );

  it.effect(
    "a refused same-provider change names its own code, and stop-and-switch resends with the note",
    () => {
      const t1 = Thread.ref("model-change-busy");
      return story(
        Story.runningTurn(t1, "start the test suites"),
        Story.emit(Provider.backgroundTasks(t1, [tests])),
        Story.emit(Provider.turnCompleted(t1)),

        // The adapter refuses to replace a process running background work.
        Story.when(Thread.send(t1, "proceed", { modelSelection: claudeOpus })),
        Story.call(claude.startTurn, { threadId: t1, text: "proceed" }),
        Story.fail(
          claude.startTurn,
          Provider.startError(new ClaudeBackgroundWorkBlocksQueryReplacementError()),
        ),
        Story.projection(t1, (p) => {
          const refused = p.turnItems.findLast((item) => item.type === "error");
          assert.equal(
            refused?.type === "error" ? refused.failure.code : undefined,
            ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE,
          );
        }),

        // "Stop and switch" resends the refused turn; the provider never received it.
        Story.when(
          Thread.continue(t1, {
            from: "failed",
            modelSelection: claudeOpus,
            stopBackgroundWork: true,
          }),
        ),
        Story.turnStarts(t1, new RegExp(`${stoppedNote.source}[\\s\\S]*proceed`), {
          provider: claude,
          model: claudeOpus.model,
        }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const latest = p.runs.at(-1);
          assert.isTrue(latest?.stopBackgroundWork);
          assert.lengthOf(latest?.providerSwitchStoppedWork ?? [], 1);
        }),
      );
    },
  );
});
