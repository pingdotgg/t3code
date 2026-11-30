import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ScheduledTaskId,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BotService from "../../bots/BotService.ts";
import { makeOrchestration, model, provideBots } from "../../bots/BotTestkit.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as HandoffBot from "./HandoffBot.ts";

const task = (
  threadId: ThreadId | null,
  title: string,
  schedule: ScheduledTask["schedule"],
  nextRunAt: string | null = "2026-12-01T09:00:00.000Z",
) =>
  ({
    id: ScheduledTaskId.make(`task:${title}`),
    title,
    prompt: `${title} prompt`,
    enabled: true,
    schedule,
    threadId,
    threadMode: "continue",
    nextRunAt,
  }) as ScheduledTask;

it.effect("a Bot's notes and routines arrive with it, and its webhooks arrive switched off", () => {
  const orchestration = makeOrchestration();
  const botConfig = { enabled: true } as const;
  const leaving = orchestration.addThread("thread:leaving", { botConfig });
  const arrived = orchestration.addThread("thread:arrived", { botConfig });
  const upserts: Array<ScheduledTaskUpsertInput> = [];
  const tasks = [
    task(leaving.id, "Morning PRs", { type: "interval", everyMs: 3_600_000 }),
    task(leaving.id, "Deploys", {
      type: "webhook",
      signature: { scheme: "github", header: "x-hub-signature-256", hasSecret: true } as never,
    }),
    task(leaving.id, "Ran once", { type: "once", at: "2026-11-01T09:00:00.000Z" } as never, null),
    task(null, "Someone else's", { type: "interval", everyMs: 3_600_000 }),
  ];
  return Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const handoff = yield* HandoffBot.HandoffBot;
    yield* bots.writePreferences({ threadId: leaving.id, contents: "Watch my PRs." });
    yield* bots.writeNote({
      threadId: leaving.id,
      slug: "prs",
      title: "PRs",
      summary: "Open PRs",
      body: "#1 needs a review",
    });

    const packed = yield* handoff.pack(leaving as never);
    yield* handoff.unpack({
      threadId: arrived.id,
      projectId: ProjectId.make("project:scratch"),
      bot: packed,
      modelSelection: model,
      runtimeMode: "full-access",
      interactionMode: "default",
    });

    const files = yield* bots.readFiles({ threadId: arrived.id });
    assert.strictEqual(files.preferences, "Watch my PRs.");
    assert.strictEqual(
      (yield* bots.readNote({ threadId: arrived.id, slug: "prs" })).body,
      "#1 needs a review\n",
    );
    assert.deepStrictEqual(
      upserts.map(({ title, enabled, schedule, threadId }) => ({
        title,
        enabled,
        schedule,
        threadId,
      })),
      [
        {
          title: "Morning PRs",
          enabled: true,
          schedule: { type: "interval", everyMs: 3_600_000 },
          threadId: arrived.id,
        },
        { title: "Deploys", enabled: false, schedule: { type: "webhook" }, threadId: arrived.id },
      ],
    );
  }).pipe(
    Effect.provide(
      HandoffBot.layer.pipe(
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () => Effect.succeed({ tasks }),
            upsert: (input) =>
              Effect.sync(() => {
                upserts.push(input);
                return {} as never;
              }),
          }),
        ),
      ),
    ),
    provideBots(orchestration),
  );
});
