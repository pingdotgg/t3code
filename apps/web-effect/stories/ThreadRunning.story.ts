import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  SKILL_REQUIRES_NEW_TURN_CODE,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import type { FakeTimeline } from "../testkit/server/Threads.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { DEFAULT_CAPABILITIES, type PlayAppOptions, PlayServers } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
const PROVIDER_THREAD = "provider-thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const button = (name: string) => HtmlLocator.role("button", { name });

/** The audit the first turn left running in the background. */
const audit = Turns.item(4, {
  id: "bash-1",
  type: "command_execution",
  title: "Audit",
  input: "python3 audit.py -j 6",
  output: "",
  status: "running",
  completedAt: null,
});

/** The clamp thread with `runs`, its provider conversation holding a paused goal. */
const appWith = (
  runs: NonNullable<NonNullable<FakeTimeline["projection"]>["runs"]>,
  extra: Partial<FakeTimeline> = {},
  backgroundAudit = false,
  server: Pick<NonNullable<PlayAppOptions["primary"]>, "capabilities" | "answers"> = {},
) =>
  threadApp({
    url: `/local/${THREAD}`,
    primary: {
      shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
      threads: {
        timelines: {
          [THREAD]: {
            projection: {
              ...clampTurn,
              runs,
              turnItems: [
                ...clampTurn.visibleTurnItems.map((row) => row.item),
                ...(backgroundAudit ? [audit.item] : []),
              ],
              providerThreads: [
                Timeline.providerThread(THREAD, PROVIDER_THREAD, {
                  lastRunOrdinal: runs.length,
                  goal: { objective: "Ship the release", status: "paused" },
                }),
              ],
            },
            record: { activeProviderThreadId: ProviderThreadId.make(PROVIDER_THREAD) },
            ...extra,
          },
        },
      },
      ...server,
    },
  });

/** The stopped turn's Force stop, answered once the story lets it: the agent is still going. */
const heldForceStop = () => {
  const reply = Deferred.makeUnsafe<void>();
  const asked: Array<unknown> = [];
  return {
    reply,
    asked,
    answers: {
      [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: (input: unknown) => {
        asked.push(input);
        return Effect.as(Deferred.await(reply), {
          outcome: "releasing" as const,
          sharedWithThreadIds: [],
        });
      },
    },
  };
};

/** The provider never confirms the Stop, so the server marks it unanswered. */
const markStopUnanswered = Effect.gen(function* () {
  const server = (yield* PlayServers).primary;
  const request = server.threads
    .projection(THREAD)
    ?.turnItems.find((item) => item.type === "run_interrupt_request");
  assert.strictEqual(request?.runId, "run-2");
  server.threads.emit(THREAD, [
    {
      type: "turn-item.updated",
      threadId: request!.threadId,
      runId: RunId.make("run-2"),
      occurredAt: Timeline.at(30),
      payload: { ...request!, unresponsiveAt: Timeline.at(30) },
    },
  ]);
});

const liveRuns = [
  Turns.run("run-1", 1, "completed", "msg-user"),
  Turns.run("run-2", 2, "running", "msg-user", { completedAt: null }),
];

it.effect(
  "work a finished turn left running streams its output under its command, and the goal opens its objective",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Running · Audit", { exact: false })).toExist();

      // apps/web shows the work inline under the line, not in a dialog.
      yield* play.click(button("Details"));
      yield* play.expect(HtmlLocator.role("region", { name: "Background work" })).toExist();
      yield* play.expect(button("Hide")).toHaveAttributes({ "aria-expanded": "true" });
      // The command reads as words whether or not the grammar has loaded.
      yield* play.expect(Locator.text("audit.py", { exact: false })).toExist();
      yield* play
        .expect(HtmlLocator.role("region", { name: "Output" }))
        .toHaveText("Earlier output not showncollecting 6 modules");
      yield* play.click(button("Hide"));
      yield* play.expect(HtmlLocator.role("region", { name: "Background work" })).toBeAbsent();
      yield* play.expect(button("Details")).toHaveAttributes({ "aria-expanded": "false" });

      yield* play.click(button("Goal paused"));
      yield* play
        .expect(HtmlLocator.role("dialog", { name: "Goal objective" }))
        .toHaveText("Ship the release");
    }).pipe(
      Effect.provide(
        appWith(
          [Turns.run("run-1", 1, "completed", "msg-user")],
          {
            commandOutput: {
              [audit.item.id]: [
                { kind: "replace", text: "collecting 6 modules\n", truncated: true, running: true },
              ],
            },
          },
          true,
        ),
      ),
    ),
);

it.effect(
  "a Stop goes from Stopping to unanswered, and Force stop runs once until the server answers, then says what it did",
  () => {
    const forceStop = heldForceStop();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      yield* play.click(button("Stop generation"));
      yield* play.expect(Locator.text("Stopping", { exact: false })).toExist();
      yield* play.expect(button("Force stop")).toBeAbsent();

      yield* markStopUnanswered;
      yield* play.expect(HtmlLocator.role("alert")).toExist();
      yield* play.expect(Locator.text("Agent not responding to Stop", { exact: false })).toExist();
      yield* play.click(button("Force stop"));
      // Until the server answers, there is no second Force stop to press.
      yield* play.expect(button("Force stop")).toBeAbsent();
      assert.strictEqual(forceStop.asked.length, 1);
      yield* Deferred.succeed(forceStop.reply, undefined);
      yield* play
        .expect(Locator.text("Turn stopped; the agent is still shutting down", { exact: false }))
        .toExist();
    }).pipe(Effect.provide(appWith(liveRuns, {}, false, { answers: forceStop.answers })));
  },
);

it.effect("a server without Force stop leaves an unanswered Stop to the agent", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(button("Stop generation"));
    yield* markStopUnanswered;
    yield* play.expect(Locator.text("Agent not responding to Stop", { exact: false })).toExist();
    yield* play.expect(button("Force stop")).toBeAbsent();
  }).pipe(
    Effect.provide(
      appWith(liveRuns, {}, false, {
        capabilities: { ...DEFAULT_CAPABILITIES, threadForceStop: false },
      }),
    ),
  ),
);

it.effect("the goal's Resume and Clear go as the composer's sends", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(button("Resume"));
    yield* play.expect(Locator.text("/goal resume", { exact: false })).toExist();
    yield* play.click(button("Clear"));
    assert.deepStrictEqual(
      server.commands.messages().map((command) => command.text),
      ["/goal resume", "/goal clear"],
    );
  }).pipe(Effect.provide(appWith([Turns.run("run-1", 1, "completed", "msg-user")]))),
);

/** The server's event for run `id` now `status`, `type` "run.created" for a new one. */
const runUpdate = (
  id: string,
  status: "interrupted" | "running",
  ordinal: number,
  type: "run.updated" | "run.created" = "run.updated",
) => {
  const run = Turns.run(id, ordinal, status, "msg-user", {
    completedAt: status === "running" ? null : Timeline.at(30),
  });
  return {
    type,
    threadId: run.threadId,
    runId: run.id,
    occurredAt: Timeline.at(30),
    providerInstanceId: run.providerInstanceId,
    payload: run,
  };
};

it.effect(
  "a turn the reader opened stays open when the next run starts, as apps/web (#63910)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const fold = HtmlLocator.role("button", { name: /^Worked for/ });
      yield* play.click(fold);
      yield* play.expect(Locator.text("Ran 2 commands", { exact: false })).toExist();
      server.threads.emit(THREAD, [runUpdate("run-2", "running", 2, "run.created")]);
      yield* play.expect(button("Stop generation")).toExist();
      yield* play.expect(fold).toHaveAttribute("aria-expanded", "true");
      yield* play.expect(Locator.text("Ran 2 commands", { exact: false })).toExist();
    }).pipe(Effect.provide(appWith([Turns.run("run-1", 1, "completed", "msg-user")]))),
);

it.effect(
  "a turn seen stopping opens its fold, which closes again when the next run starts, as apps/web (#63910)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
      server.threads.emit(THREAD, [runUpdate("run-1", "interrupted", 1)]);
      const fold = HtmlLocator.role("button", { name: /^You stopped/ });
      yield* play.expect(fold).toHaveAttribute("aria-expanded", "true");
      yield* play.expect(Locator.text("Ran 2 commands", { exact: false })).toExist();

      server.threads.emit(THREAD, [runUpdate("run-2", "running", 2, "run.created")]);
      yield* play
        .expect(HtmlLocator.role("button", { name: /^Worked for/ }))
        .toHaveAttribute("aria-expanded", "false");
      yield* play.expect(Locator.text("Ran 2 commands", { exact: false })).toBeAbsent();
    }).pipe(
      Effect.provide(
        appWith([Turns.run("run-1", 1, "running", "msg-user", { completedAt: null })]),
      ),
    ),
);

it.effect(
  "a queued skill the provider can't steer in offers to stop the turn and send it, as apps/web (#69653)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const promotions = () =>
        server.commands.log.flatMap((command) =>
          command.type === "queued-message.promote-to-steer" ? [command] : [],
        );
      const sendNow = HtmlLocator.role("button", { name: /^Send now/ });
      yield* play.expect(sendNow).toExist();
      yield* play.click(sendNow);
      yield* play
        .expect(Locator.text("Skill cannot be steered without a new turn", { exact: false }))
        .toExist();
      // The refused steer started nothing; the turn stops only on the user's word.
      assert.deepStrictEqual(
        promotions().map((command) => command.restartForSkillAttemptId),
        [undefined],
      );
      yield* play.click(button("Stop turn and send"));
      // The toast leaves as it closes.
      yield* play
        .expect(
          Locator.and(
            Locator.attr("data-slot", "toast"),
            Locator.not(Locator.attr("data-ending-style", "")),
          ),
        )
        .toBeAbsent();
      assert.deepStrictEqual(
        promotions().map((command) => [command.queuedRunId, command.restartForSkillAttemptId]),
        [
          ["run-3", undefined],
          ["run-3", "attempt-2"],
        ],
      );
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            commands: {
              decide: (command) =>
                command.type === "queued-message.promote-to-steer" &&
                command.restartForSkillAttemptId === undefined
                  ? Effect.fail(
                      new OrchestrationV2DispatchCommandError({
                        commandId: command.commandId,
                        commandType: command.type,
                        message: "Skills need a new turn.",
                        code: SKILL_REQUIRES_NEW_TURN_CODE,
                      }),
                    )
                  : Effect.void,
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: {
                    ...clampTurn,
                    runs: [
                      Turns.run("run-1", 1, "completed", "msg-user"),
                      // Still starting, so a queued message may steer into it.
                      Turns.run("run-2", 2, "starting", "msg-user", {
                        completedAt: null,
                        activeAttemptId: "attempt-2",
                      }),
                      Timeline.run(THREAD, "run-3", 3, "queued", "msg-skill"),
                    ],
                    messages: [
                      ...clampTurn.messages,
                      Timeline.userMessage(THREAD, "msg-skill", "run-3", "$deploy the release"),
                    ],
                    turnItems: clampTurn.visibleTurnItems.map((row) => row.item),
                  },
                },
              },
            },
          },
        }),
      ),
    ),
);
