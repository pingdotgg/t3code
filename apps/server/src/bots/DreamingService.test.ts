import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BotProfile, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotStore from "./BotStore.ts";
import { DreamingService, layer as dreamingLayer } from "./DreamingService.ts";

const decodeProfile = Schema.decodeUnknownSync(BotProfile);

const profile = (id: string, enabled = true): BotProfile =>
  decodeProfile({
    id,
    name: "Night Watch",
    enabled,
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    approvalMode: "auto-safe",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

interface FakeScheduler {
  readonly upserts: Ref.Ref<Array<Record<string, unknown>>>;
  readonly deletes: Ref.Ref<Array<string>>;
  readonly tasks: Ref.Ref<Array<{ id: string }>>;
}

const fakeSchedulerLayer = (fake: FakeScheduler) =>
  Layer.mock(ScheduledTasks.ScheduledTaskService)({
    upsert: (input: Record<string, unknown>) =>
      Effect.gen(function* () {
        yield* Ref.update(fake.upserts, (list) => [...list, input as Record<string, unknown>]);
        const id = `task-${(yield* Ref.get(fake.upserts)).length}`;
        const task = { id };
        yield* Ref.update(fake.tasks, (list) => [...list, task]);
        return { task: task as never };
      }),
    delete: ({ id }: { id: string }) =>
      Effect.gen(function* () {
        yield* Ref.update(fake.deletes, (list) => [...list, id as string]);
        yield* Ref.update(fake.tasks, (list) => list.filter((task) => task.id !== id));
      }),
    list: () => Effect.map(Ref.get(fake.tasks), (tasks) => ({ tasks: tasks as never })),
  } as never);

const settingsLayer = (enabled: boolean) =>
  Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      botMemoryDreamingEnabled: enabled,
    }),
  });

const withDreaming = <A, E>(
  enabled: boolean,
  body: (ctx: {
    readonly dreaming: { readonly reconcile: () => Effect.Effect<void> };
    readonly fake: FakeScheduler;
    readonly store: {
      readonly write: (profile: BotProfile) => Effect.Effect<unknown, never, never>;
    };
  }) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-dream-" });
    const fake: FakeScheduler = {
      upserts: yield* Ref.make<Array<Record<string, unknown>>>([]),
      deletes: yield* Ref.make<Array<string>>([]),
      tasks: yield* Ref.make<Array<{ id: string }>>([]),
    };
    const botsLayer = BotStore.layer.pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    );
    const layer = dreamingLayer.pipe(
      Layer.provide(botsLayer),
      Layer.provideMerge(botsLayer),
      Layer.provideMerge(fakeSchedulerLayer(fake)),
      Layer.provideMerge(settingsLayer(enabled)),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    );
    return yield* Effect.gen(function* () {
      const dreaming = yield* DreamingService;
      const store = yield* BotStore.BotStore;
      return yield* body({ dreaming: dreaming as never, fake, store: store as never });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("reconcile creates one fixed-time approval-required task per enabled bot", () =>
  withDreaming(true, ({ dreaming, fake, store }) =>
    Effect.gen(function* () {
      yield* store.write(profile("night-watch"));
      yield* dreaming.reconcile();
      const upserts = yield* Ref.get(fake.upserts);
      expect(upserts).toHaveLength(1);
      expect(upserts[0]).toMatchObject({
        title: "Night Watch: memory dreaming",
        botId: "night-watch",
        enabled: true,
        schedule: { type: "fixed_time", timeOfDay: "03:00" },
        runtimeMode: "approval-required",
        projectId: "project-1",
      });
    }),
  ),
);

it.effect("a second reconcile does not duplicate the task", () =>
  withDreaming(true, ({ dreaming, fake, store }) =>
    Effect.gen(function* () {
      yield* store.write(profile("night-watch"));
      yield* dreaming.reconcile();
      yield* dreaming.reconcile();
      const upserts = yield* Ref.get(fake.upserts);
      expect(upserts).toHaveLength(1);
    }),
  ),
);

it.effect("disabling the bot removes the dream task and its mapping", () =>
  withDreaming(true, ({ dreaming, fake, store }) =>
    Effect.gen(function* () {
      yield* store.write(profile("night-watch"));
      yield* dreaming.reconcile();
      yield* store.write(profile("night-watch", false));
      yield* dreaming.reconcile();
      const deletes = yield* Ref.get(fake.deletes);
      expect(deletes).toEqual(["task-1"]);
      // Re-enabling recreates it rather than erroring on a stale mapping.
      yield* store.write(profile("night-watch"));
      yield* dreaming.reconcile();
      const upserts = yield* Ref.get(fake.upserts);
      expect(upserts).toHaveLength(2);
    }),
  ),
);

it.effect("nothing is created while the dreaming setting is off", () =>
  withDreaming(false, ({ dreaming, fake, store }) =>
    Effect.gen(function* () {
      yield* store.write(profile("night-watch"));
      yield* dreaming.reconcile();
      expect(yield* Ref.get(fake.upserts)).toHaveLength(0);
    }),
  ),
);

it.effect("a vanished scheduled task is recreated from scratch, not orphaned", () =>
  withDreaming(true, ({ dreaming, fake, store }) =>
    Effect.gen(function* () {
      yield* store.write(profile("night-watch"));
      yield* dreaming.reconcile();
      // The operator deletes the scheduled task out from under the mapping.
      yield* Ref.update(fake.tasks, () => []);
      yield* dreaming.reconcile();
      const upserts = yield* Ref.get(fake.upserts);
      expect(upserts).toHaveLength(2);
      expect(upserts[1]?.botId).toBe("night-watch");
    }),
  ),
);
