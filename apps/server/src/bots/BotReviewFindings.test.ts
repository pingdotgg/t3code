import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { runMncodeMigrations } from "../persistence/MncodeMigrations.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const makeLayer = (stateDir: string, launches: Array<{ readonly projectId: string }>) => {
  const deps = Layer.mergeAll(
    NodeSqliteClient.layer({ filename: ":memory:" }),
    Layer.succeed(ServerConfig.ServerConfig, {
      stateDir,
      secretsDir: stateDir,
    } as ServerConfig.ServerConfig["Service"]),
    NodeCrypto.layer,
    NodeServices.layer,
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        {
          instanceId: ProviderInstanceId.make("codex"),
          status: "ready",
          enabled: true,
          models: [{ slug: "gpt-5", isDefault: true }],
        },
      ] as never),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) => {
        launches.push({ projectId: input.projectId });
        return Effect.succeed({ threadId: ThreadId.make(`launched-${launches.length}`) } as never);
      },
    }),
  );
  const base = Layer.mergeAll(BotStore.layer, BotMemoryService.layer).pipe(
    Layer.provideMerge(deps),
  );
  const serviceLayer = BotService.layer.pipe(Layer.provideMerge(base));
  return BotHandoffService.layer.pipe(Layer.provideMerge(serviceLayer));
};

type ReviewServices =
  | BotService.BotService
  | BotHandoffService.BotHandoffService
  | BotStore.BotStore
  | BotMemoryService.BotMemoryService
  | SqlClient.SqlClient;

const withServices = <A, E>(
  body: (launches: Array<{ readonly projectId: string }>) => Effect.Effect<A, E, ReviewServices>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-review-" });
      const launches: Array<{ readonly projectId: string }> = [];
      return yield* body(launches).pipe(Effect.provide(makeLayer(tmpDir, launches)));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

describe("Bots review findings", () => {
  it.effect("a bot handoff launches work for the target bot", () =>
    withServices((launches) =>
      Effect.gen(function* () {
        yield* runMncodeMigrations();
        const bots = yield* BotService.BotService;
        const handoffs = yield* BotHandoffService.BotHandoffService;
        const project = ProjectId.make("proj-a");
        const from = yield* bots.create({
          name: "Planner",
          rolePrompt: "Plans.",
          assignedProjectIds: [project],
        });
        const to = yield* bots.create({
          name: "Builder",
          rolePrompt: "Builds.",
          assignedProjectIds: [project],
        });
        const handoff = yield* handoffs.create({
          fromBotId: from.id,
          toBotIdOrHandle: `@${to.handle}`,
          sourceThreadId: ThreadId.make("source-thread"),
          prompt: "Please build it.",
        });
        assert.isAbove(launches.length, 0, "no thread was launched for the target bot");
        assert.notEqual(handoff.status, "pending", "handoff is left pending with no target thread");
      }),
    ),
  );

  it.effect("ensureMainThread for an all-projects bot does not invent a thread id", () =>
    withServices((launches) =>
      Effect.gen(function* () {
        yield* runMncodeMigrations();
        const bots = yield* BotService.BotService;
        const bot = yield* bots.create({ name: "Generalist", rolePrompt: "Helps anywhere." });
        const exit = yield* Effect.exit(bots.ensureMainThread({ botId: bot.id }));
        if (exit._tag === "Success") {
          assert.isAbove(
            launches.length,
            0,
            `returned thread ${exit.value.threadId} that was never created`,
          );
        }
      }),
    ),
  );

  it.effect("launchThread for an all-projects bot does not invent a thread id", () =>
    withServices((launches) =>
      Effect.gen(function* () {
        yield* runMncodeMigrations();
        const bots = yield* BotService.BotService;
        const bot = yield* bots.create({ name: "Generalist", rolePrompt: "Helps anywhere." });
        const exit = yield* Effect.exit(
          bots.launchThread({ botId: bot.id, title: "Do something", prompt: "Go." }),
        );
        if (exit._tag === "Success") {
          assert.isAbove(
            launches.length,
            0,
            `returned thread ${exit.value.threadId} that was never created`,
          );
        }
      }),
    ),
  );
});
