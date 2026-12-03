import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BotId,
  BotProfile,
  ScheduledTaskError,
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
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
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

interface ThreadFixture {
  readonly shell: {
    readonly tags: ReadonlyArray<string>;
    readonly runtimeMode: string;
  } | null;
  readonly runs: ReadonlyArray<{ readonly id: string; readonly status: string }>;
}

const botShell = (over: Record<string, unknown> = {}): NonNullable<ThreadFixture["shell"]> =>
  ({
    tags: ["bot:dev"],
    runtimeMode: "auto",
    ...over,
  }) as NonNullable<ThreadFixture["shell"]>;

interface Harness {
  readonly calls: TaskCalls;
  readonly threads: {
    readonly shells: Map<string, ThreadFixture["shell"]>;
    readonly runs: Map<string, ReadonlyArray<{ readonly id: string; readonly status: string }>>;
  };
  readonly failTaskDelete: { current: boolean };
}

const withService = <E>(
  enabled: boolean,
  body: (
    service: ProcedureService.ProcedureService["Service"],
    harness: Harness,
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
    const harness: Harness = {
      calls: { upserts: [], deletes: [] },
      threads: {
        // The default fixture is the happy path most tests want: a thread the
        // dev bot owns, running in the same mode the bot would.
        shells: new Map([["thread-1", botShell()]]),
        runs: new Map(),
      },
      failTaskDelete: { current: false },
    };
    const tasksMock = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      upsert: (input) =>
        Effect.sync(() => {
          harness.calls.upserts.push(input);
          return { task: { id: "task-1" } } as never;
        }),
      delete: (input) =>
        Effect.gen(function* () {
          harness.calls.deletes.push(input);
          if (harness.failTaskDelete.current) {
            return yield* new ScheduledTaskError({ message: "delete exploded" });
          }
          return { id: input.id } as never;
        }),
      list: () =>
        Effect.succeed({
          tasks: harness.failTaskDelete.current ? [{ id: "task-1" }] : [],
        } as never),
    });
    const threadsMock = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed((harness.threads.shells.get(threadId) ?? null) as never),
      getThreadRecords: ((threadId: string) =>
        Effect.succeed({
          runs: harness.threads.runs.get(threadId) ?? [],
          messages: [],
        })) as never,
    });
    const settingsMock = Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        botSaveProcedureEnabled: enabled,
      }),
    });
    const serviceLayer = ProcedureService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(configLayer, botStoreLayer, tasksMock, threadsMock, settingsMock),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ProcedureService.ProcedureService;
      const botStore = yield* BotStore.BotStore;
      yield* body(service, harness, botStore);
    }).pipe(Effect.provide(Layer.mergeAll(serviceLayer, botStoreLayer)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("save refuses and writes nothing while the lab is off", () =>
  withService(false, (service, harness, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      const result = yield* service.save({ ...saveInput, kind: "skill" }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect((yield* service.list({})).procedures).toHaveLength(0);
      const bot = yield* botStore.find(BotId.make("dev"));
      expect(bot?.skills ?? []).toHaveLength(0);
      expect(harness.calls.upserts).toHaveLength(0);
    }),
  ),
);

it.effect("skill save installs SKILL.md, refuses duplicates, undo removes it once", () =>
  withService(true, (service, harness, botStore) =>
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
  withService(true, (service, harness, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      const saved = yield* service.save({ ...saveInput, kind: "routine" });
      expect(harness.calls.upserts).toHaveLength(1);
      const upsert = harness.calls.upserts[0]!;
      expect(upsert.enabled).toBe(false);
      expect(upsert.botId).toBe("dev");
      expect(upsert.runtimeMode).toBe("auto");
      expect(upsert.prompt).toContain("## Verification criteria");
      expect(saved.procedure.scheduledTaskId).toBe("task-1");

      yield* service.undo({ procedureId: saved.procedure.id });
      expect(harness.calls.deletes).toHaveLength(1);
      expect(harness.calls.deletes[0]!.id).toBe("task-1");
    }),
  ),
);

it.effect("list hides undone records unless asked", () =>
  withService(true, (service, _harness, botStore) =>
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

it.effect("save rejects a source thread that does not exist", () =>
  withService(true, (service, harness, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      harness.threads.shells.delete("thread-1");
      const result = yield* service.save({ ...saveInput, kind: "skill" }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(String(result.failure)).toContain("source thread was not found");
      }
      expect((yield* service.list({})).procedures).toHaveLength(0);
    }),
  ),
);

it.effect("save rejects a thread that does not belong to the bot", () =>
  withService(true, (service, harness, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      harness.threads.shells.set("thread-1", botShell({ tags: ["bot:someone-else"] }));
      const result = yield* service.save({ ...saveInput, kind: "skill" }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(String(result.failure)).toContain("does not belong to this bot");
      }
    }),
  ),
);

it.effect("save accepts a completed cited run and rejects an incomplete one", () =>
  withService(true, (service, harness, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      harness.threads.runs.set("thread-1", [
        { id: "run-ok", status: "completed" },
        { id: "run-bad", status: "failed" },
      ]);

      const incomplete = yield* service
        .save({ ...saveInput, kind: "skill", sourceRunId: "run-bad" })
        .pipe(Effect.result);
      expect(incomplete._tag).toBe("Failure");
      if (incomplete._tag === "Failure") {
        expect(String(incomplete.failure)).toContain("completed run");
      }

      const missing = yield* service
        .save({ ...saveInput, kind: "skill", sourceRunId: "run-absent" })
        .pipe(Effect.result);
      expect(missing._tag).toBe("Failure");

      const completed = yield* service.save({ ...saveInput, kind: "skill", sourceRunId: "run-ok" });
      expect(completed.procedure.status).toBe("saved");
      expect(completed.procedure.sourceRunId).toBe("run-ok");
    }),
  ),
);

it.effect("a routine never exceeds the source thread's runtime mode", () =>
  withService(true, (service, harness, botStore) =>
    Effect.gen(function* () {
      // The bot runs full-access now, but the thread this procedure came from
      // ran approval-required — the routine inherits the narrower one.
      yield* botStore.write(profile("dev", { approvalMode: "full" }));
      harness.threads.shells.set("thread-1", botShell({ runtimeMode: "approval-required" }));
      yield* service.save({ ...saveInput, kind: "routine" });
      expect(harness.calls.upserts[0]!.runtimeMode).toBe("approval-required");

      // The other direction keeps the bot's own mode: a full-access source
      // thread must not widen an approval-required bot.
      harness.calls.upserts.length = 0;
      yield* botStore.write(profile("dev", { approvalMode: "ask" }));
      harness.threads.shells.set("thread-1", botShell({ runtimeMode: "full-access" }));
      yield* service.save({ ...saveInput, kind: "routine" });
      expect(harness.calls.upserts[0]!.runtimeMode).toBe("approval-required");
    }),
  ),
);

it.effect("undo fails honestly when the routine survives deletion", () =>
  withService(true, (service, harness, botStore) =>
    Effect.gen(function* () {
      yield* botStore.write(profile("dev"));
      const saved = yield* service.save({ ...saveInput, kind: "routine" });

      harness.failTaskDelete.current = true;
      const result = yield* service.undo({ procedureId: saved.procedure.id }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      // Nothing was undone: the record must stay saved so the user can retry.
      const record = (yield* service.list({})).procedures.find(
        (procedure) => procedure.id === saved.procedure.id,
      );
      expect(record?.status).toBe("saved");
    }),
  ),
);
