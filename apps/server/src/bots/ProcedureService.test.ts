import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BotId,
  BotProfile,
  ThreadId,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotStore from "./BotStore.ts";
import * as ProcedureService from "./ProcedureService.ts";

const decodeProfile = Schema.decodeUnknownSync(BotProfile);

const profile = (id: string, over: Record<string, unknown> = {}): BotProfile =>
  decodeProfile({
    id,
    name: id,
    enabled: true,
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    approvalMode: "auto-safe",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  });

const saveInput = {
  botId: BotId.make("dev"),
  name: "release-checklist",
  description: "Verify a release end to end",
  sourceThreadId: ThreadId.make("thread-1"),
  inputs: ["version"],
  criteria: ["All gates pass"],
  stepsMarkdown: "1. Run the gates",
} as const;

interface TaskCalls {
  readonly upserts: Array<ScheduledTaskUpsertInput>;
  readonly deletes: Array<ScheduledTaskDeleteInput>;
}

const withService = <E>(
  enabled: boolean,
  body: (
    service: ProcedureService.ProcedureService["Service"],
    calls: TaskCalls,
    botStore: BotStore.BotStore["Service"],
  ) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-procs-" });
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(NodeServices.layer),
    );
    const botStoreLayer = BotStore.layer.pipe(Layer.provideMerge(configLayer));
    const calls: TaskCalls = { upserts: [], deletes: [] };
    const tasksMock = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      upsert: (input) =>
        Effect.sync(() => {
          calls.upserts.push(input);
          return { task: { id: "task-1" } } as never;
        }),
      delete: (input) =>
        Effect.sync(() => {
          calls.deletes.push(input);
          return { id: input.id } as never;
        }),
    });
    const settingsMock = Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        botSaveProcedureEnabled: enabled,
      }),
    });
    const serviceLayer = ProcedureService.layer.pipe(
      Layer.provide(Layer.mergeAll(configLayer, botStoreLayer, tasksMock, settingsMock)),
    );
    yield* Effect.gen(function* () {
      const service = yield* ProcedureService.ProcedureService;
      const botStore = yield* BotStore.BotStore;
      yield* body(service, calls, botStore);
    }).pipe(Effect.provide(Layer.mergeAll(serviceLayer, botStoreLayer)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("save refuses and writes nothing while the lab is off", () =>
  withService(false, (service, calls, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      const result = yield* service.save({ ...saveInput, kind: "skill" }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect((yield* service.list({})).procedures).toHaveLength(0);
      const bot = yield* botStore.find(BotId.make("dev"));
      expect(bot?.skills ?? []).toHaveLength(0);
      expect(calls.upserts).toHaveLength(0);
    }),
  ),
);

it.effect("skill save installs SKILL.md, refuses duplicates, undo removes it once", () =>
  withService(true, (service, calls, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      const saved = yield* service.save({ ...saveInput, kind: "skill" });
      expect(saved.procedure.status).toBe("saved");
      expect(saved.procedure.skillName).toBe("release-checklist");

      const bot = yield* botStore.find(BotId.make("dev"));
      expect(bot?.skills.map((skill) => skill.name)).toContain("release-checklist");

      const duplicate = yield* service.save({ ...saveInput, kind: "skill" }).pipe(Effect.result);
      expect(duplicate._tag).toBe("Failure");

      const undone = yield* service.undo({ procedureId: saved.procedure.id });
      expect(undone.procedure.status).toBe("undone");
      expect(undone.procedure.undoneAt).not.toBeNull();
      const after = yield* botStore.find(BotId.make("dev"));
      expect(after?.skills.map((skill) => skill.name) ?? []).not.toContain("release-checklist");

      const doubleUndo = yield* service
        .undo({ procedureId: saved.procedure.id })
        .pipe(Effect.result);
      expect(doubleUndo._tag).toBe("Failure");
    }),
  ),
);

it.effect("routine save creates a disabled draft in the bot approval mode, undo deletes it", () =>
  withService(true, (service, calls, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      const saved = yield* service.save({ ...saveInput, kind: "routine" });
      expect(calls.upserts).toHaveLength(1);
      const upsert = calls.upserts[0]!;
      expect(upsert.enabled).toBe(false);
      expect(upsert.botId).toBe("dev");
      expect(upsert.runtimeMode).toBe("auto");
      expect(upsert.prompt).toContain("## Verification criteria");
      expect(saved.procedure.scheduledTaskId).toBe("task-1");

      yield* service.undo({ procedureId: saved.procedure.id });
      expect(calls.deletes).toHaveLength(1);
      expect(calls.deletes[0]!.id).toBe("task-1");
    }),
  ),
);

it.effect("list hides undone records unless asked", () =>
  withService(true, (service, _calls, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      const saved = yield* service.save({ ...saveInput, kind: "routine" });
      expect((yield* service.list({})).procedures).toHaveLength(1);
      yield* service.undo({ procedureId: saved.procedure.id });
      expect((yield* service.list({})).procedures).toHaveLength(0);
      expect((yield* service.list({ includeUndone: true })).procedures).toHaveLength(1);
    }),
  ),
);

it.effect("save fails for a missing bot", () =>
  withService(true, (service) =>
    Effect.gen(function* () {
      const result = yield* service.save({ ...saveInput, kind: "skill" }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
    }),
  ),
);
