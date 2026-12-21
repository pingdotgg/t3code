// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite and node:fs/promises are used to exercise real WAL SQLite snapshots and file permissions in isolated temp directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import { makeRun, runEvent } from "../../testkit/PersistenceFixtures.ts";
import {
  BOT_SQLITE_PATH,
  BOT_SYNC_CANDIDATES_ROUTE,
  BOT_SYNC_PEER_WORK_ROUTE,
  BOT_SYNC_ROUTE,
  BOT_SYNC_STATUS_ROUTE,
  BotSyncPeerWorkResponse,
  CommandId,
  DEFAULT_MODEL,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  botThreadId,
  EventId,
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type ScheduledTask,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { importedMessageEvents } from "../orchestration-v2/importedHistory.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Documents from "./botDocuments.ts";
import * as Failover from "./botFailover.ts";
import * as GitSync from "./botGitSync.ts";
import * as ScheduledSync from "./botScheduledSync.ts";
import * as SqliteSnapshot from "./botSqliteSnapshot.ts";
import type { Negotiate } from "./BotNegotiation.ts";
import * as BotSync from "./BotSync.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const encodePolicy = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodePeerWorkResponse = Schema.decodeUnknownEffect(BotSyncPeerWorkResponse);
const a = descriptorOf("env-a", "Laptop");
const b = descriptorOf("env-b", "Desktop");

const open = Effect.fn("test.openBot")(function* (
  dir: string,
  id: EnvironmentId,
  negotiate: Negotiate,
  isPrimary = true,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const root = path.join(dir, "bot");
  const stateDir = path.join(dir, "data");
  yield* fs.makeDirectory(root, { recursive: true });
  const threadId = botThreadId(id);
  const context = yield* EventSink.layer.pipe(
    Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
    Layer.provideMerge(ThreadCommandExecutor.layer),
    Layer.provideMerge(Sqlite.layerFromPath(path.join(stateDir, "statev2.sqlite"))),
    Layer.build,
  );
  const sink = Context.get(context, EventSink.EventSinkV2);
  const store = Context.get(context, ProjectionStore.ProjectionStoreV2);
  if ((yield* store.getThreadShell(threadId)) === null) {
    const thread = idleThreadProjection(liveThreadShell(threadId, { activeRunId: null })).thread;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`create:${id}`),
          type: "thread.created",
          threadId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: { ...thread, worktreePath: root },
        },
      ],
    });
  }
  const say = (
    index: number,
    text: string,
    role: "user" | "assistant" = "user",
    prefix = "test",
  ) => {
    const now = DateTime.makeUnsafe(index * 1000);
    const run = makeRun(threadId, RunId.make(`local:${index}`), now, { ordinal: index + 1 });
    const events = importedMessageEvents({
      prefix,
      threadId,
      index,
      ...(index === 0 ? { stableKey: "copied" } : {}),
      message: {
        role,
        text,
        createdAt: DateTime.formatIso(now),
      },
    }).map((event): OrchestrationV2DomainEvent => {
      if (event.type === "message.updated") {
        return { ...event, runId: run.id, payload: { ...event.payload, runId: run.id } };
      }
      if (event.type === "turn-item.updated") {
        return { ...event, runId: run.id, payload: { ...event.payload, runId: run.id } };
      }
      return event;
    });
    return sink.write({ events: [runEvent(`run:${index}`, "run.created", run), ...events] });
  };
  const texts = store
    .getThreadSnapshotWindow(threadId, { rowLimit: 20, pruneOffWindowMessages: true })
    .pipe(
      Effect.map(({ projection }) => projection),
      Effect.map((p) => {
        expect(p.runs.every((run) => run.id.startsWith("local:"))).toBe(true);
        expect(p.providerSessions).toHaveLength(0);
        return p.visibleTurnItems
          .flatMap(({ item }) =>
            item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
          )
          .sort();
      }),
    );
  const replica = yield* BotSync.makeReplica({
    id,
    dir: stateDir,
    negotiate,
    root,
    ensureThread: Effect.die("unexpected launch"),
    isPrimary,
  }).pipe(Effect.provide(context));
  return {
    context,
    say,
    texts,
    replica,
    stateDir,
    root,
    file: (name: string) => path.join(root, name),
  };
});

function makeInMemoryScheduledTasks(initial: ReadonlyArray<ScheduledTask> = []) {
  const tasks = new Map<ScheduledTaskId, ScheduledTask>(initial.map((task) => [task.id, task]));
  const service: ScheduledTaskService.ScheduledTaskService["Service"] = {
    list: () => Effect.succeed({ tasks: [...tasks.values()], timeZone: "UTC" }),
    find: (id) => Effect.succeed(tasks.get(id) ?? null),
    findSettled: (id) => Effect.succeed(tasks.get(id) ?? null),
    subscribeList: () => Effect.die("unused") as never,
    upsert: (input) =>
      Effect.sync(() => {
        const id = input.id ?? ScheduledTaskId.make("scheduled-task:new");
        const now = "2026-12-20T12:00:00.000Z";
        const schedule =
          input.schedule.type === "webhook"
            ? { type: "webhook" as const, signature: null }
            : input.schedule;
        const saved: ScheduledTask = {
          id,
          title: input.title,
          prompt: input.prompt,
          enabled: input.enabled,
          schedule,
          projectId: input.projectId,
          threadId: input.threadId ?? null,
          threadMode: input.threadMode ?? "continue",
          sendMode: input.sendMode ?? "queue",
          workspaceStrategy: input.workspaceStrategy,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          createdBy: input.createdBy ?? "user",
          creationSource: input.creationSource ?? "server",
          createdAt: tasks.get(id)?.createdAt ?? now,
          updatedAt: now,
          nextRunAt: input.enabled ? "2026-12-21T00:00:00.000Z" : null,
          lastRunAt: tasks.get(id)?.lastRunAt ?? null,
          lastRunStatus: tasks.get(id)?.lastRunStatus ?? "never",
          lastRunError: null,
          runCount: tasks.get(id)?.runCount ?? 0,
          ...(input.gateScript ? { gateScript: input.gateScript } : {}),
        };
        tasks.set(id, saved);
        return { task: saved };
      }),
    setEnabled: ({ id, enabled }) =>
      Effect.sync(() => {
        const existing = tasks.get(id)!;
        const next = { ...existing, enabled };
        tasks.set(id, next);
        return { task: next };
      }),
    delete: ({ id }) =>
      Effect.sync(() => {
        tasks.delete(id);
        return { id };
      }),
    deleteForThread: () => Effect.void,
    moveThreadTasks: () => Effect.void,
    runNow: () => Effect.die("unused") as never,
    rotateWebhookToken: () => Effect.die("unused") as never,
    listWebhookDeliveries: () => Effect.die("unused") as never,
    getWebhookDelivery: () => Effect.die("unused") as never,
    triggerWebhook: () => Effect.die("unused") as never,
  };
  return { tasks, layer: Layer.succeed(ScheduledTaskService.ScheduledTaskService, service) };
}

function makeScratchFoldersLayer(projectId: ProjectId, root: string) {
  return Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    scratchRoot: Effect.succeedSome(root),
    botFolder: Effect.succeedSome(root),
    isScratchProject: (id: ProjectId) => Effect.succeed(id === projectId),
    ensureScratchProject: Effect.succeed({ projectId, workspaceRoot: root }),
    folderForThread: () => Effect.succeed(root),
    ensureProjectFolder: () => Effect.succeed(root),
    folderExists: () => Effect.succeed(true),
  } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);
}

it.live(
  "joins offline bot branches, full operational files, WAL SQLite snapshots and scheduled tasks over one approved link",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dirA = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const dirB = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const prompts: string[] = [];
      let behavior: "accept" | "disagree" | "unavailable" = "accept";
      const propose: Negotiate = (prompt) =>
        Effect.gen(function* () {
          prompts.push(prompt);
          if (behavior === "unavailable") return yield* new BotSync.Refused();
          return {
            accept: behavior === "accept" && prompts.length > 2,
            summary: "A done",
            question: "",
          };
        });
      const review: Negotiate = (prompt) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return { accept: false, summary: "A and B done", question: "Which color?" };
        });
      const lost = new Set([1, 2]);
      const botTaskId = ScheduledTaskId.make("scheduled-task:bot-daily");
      const otherTaskId = ScheduledTaskId.make("scheduled-task:project-only");
      const scratchA = ProjectId.make("scratch-a");
      const scratchB = ProjectId.make("scratch-b");
      const schedulesA = makeInMemoryScheduledTasks([
        {
          id: botTaskId,
          title: "Daily tidy",
          prompt: "Tidy bot memory",
          enabled: true,
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
          projectId: scratchA,
          threadId: botThreadId(a.environmentId),
          threadMode: "continue",
          sendMode: "queue",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2026-12-20T01:00:00.000Z",
          updatedAt: "2026-12-20T01:00:00.000Z",
          nextRunAt: "2026-12-21T09:00:00.000Z",
          lastRunAt: null,
          lastRunStatus: "never",
          lastRunError: null,
          runCount: 0,
        },
        {
          id: otherTaskId,
          title: "Non-bot task",
          prompt: "Keep local",
          enabled: true,
          schedule: { type: "interval", everyMs: 600_000 },
          projectId: ProjectId.make("proj-other"),
          threadId: null,
          threadMode: "new_thread",
          sendMode: "queue",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2026-12-20T01:00:00.000Z",
          updatedAt: "2026-12-20T01:00:00.000Z",
          nextRunAt: "2026-12-21T09:00:00.000Z",
          lastRunAt: null,
          lastRunStatus: "never",
          lastRunError: null,
          runCount: 0,
        },
      ]);
      const schedulesB = makeInMemoryScheduledTasks();

      const round = (restart: boolean) =>
        Effect.scoped(
          Effect.gen(function* () {
            const left = yield* open(dirA, a.environmentId, propose, true);
            const right = yield* open(dirB, b.environmentId, review, false);
            const folder = right.file("");
            const peer = yield* servePeer(
              b,
              Layer.empty,
              BotSync.route.pipe(
                Layer.provide(
                  Layer.effect(
                    BotSync.BotSync,
                    BotSync.make({
                      stateDir: path.join(dirB, "data"),
                      botFolder: Effect.succeedSome(folder),
                      negotiate: review,
                      ensureThread: Effect.void,
                      autoStartMonitor: false,
                    }).pipe(
                      Effect.map((service) =>
                        BotSync.BotSync.of({
                          ...service,
                          accept: (caller, request) =>
                            service.accept(caller, request).pipe(
                              Effect.filterOrFail(
                                () => request.type !== "review" || !lost.delete(request.round),
                                () => new BotSync.Refused(),
                              ),
                            ),
                        }),
                      ),
                    ),
                  ).pipe(
                    Layer.provide(
                      Layer.mergeAll(
                        Layer.succeedContext(right.context),
                        schedulesB.layer,
                        makeScratchFoldersLayer(scratchB, right.root),
                        layerLinkingEnvironment(b),
                        FetchHttpClient.layer,
                      ),
                    ),
                  ),
                ),
              ),
            );
            const links = yield* PeerLinks.PeerLinks;
            yield* linkTo(links, peer, "full-access");
            const sync = left.replica
              .sync(b.environmentId)
              .pipe(
                Effect.provide(
                  Layer.mergeAll(
                    FetchHttpClient.layer,
                    schedulesA.layer,
                    makeScratchFoldersLayer(scratchA, left.root),
                  ),
                ),
              );
            expect(yield* Effect.flip(sync)).toBeDefined();
            const sessionId = (yield* peer.linkedSessions)[0]!.sessionId;
            const policyFile = path.join(dirB, "data", "bot-sync.jsonc");
            const approve = (sessionId: string) =>
              fs.writeFileString(
                policyFile,
                encodePolicy({
                  folder,
                  inbound: [{ environmentId: a.environmentId, sessionId }],
                  outbound: [],
                }),
              );
            yield* approve("wrong-session");
            expect(yield* Effect.flip(sync)).toBeInstanceOf(BotSync.Refused);
            yield* approve(sessionId);

            if (!restart) {
              yield* left.say(0, "common");
              yield* right.say(0, "common");
              yield* right.say(1, "before pairing");
              for (const name of ["note.md", "delete.txt", "keep.txt", "draft.txt"]) {
                yield* fs.writeFileString(left.file(name), "base");
              }
              yield* fs.makeDirectory(left.file(".claude"), { recursive: true });
              yield* fs.makeDirectory(left.file("prompts"), { recursive: true });
              yield* fs.makeDirectory(left.file("scripts"), { recursive: true });
              yield* fs.makeDirectory(left.file("workspace/tracking"), { recursive: true });
              yield* fs.makeDirectory(left.file("workspace/backup"), { recursive: true });

              // Operational bot files that MUST sync
              yield* fs.writeFileString(left.file("AGENTS.md"), "# Bot rules");
              yield* fs.writeFileString(
                left.file("TODO.json"),
                JSON.stringify([{ id: "t1", status: "open" }]),
              );
              yield* fs.writeFileString(
                left.file("QUESTIONS.json"),
                JSON.stringify({ version: 1, questions: [] }),
              );
              yield* fs.writeFileString(left.file("prompts/work.yml"), "mode: autonomous\n");
              yield* fs.writeFileString(
                left.file(".claude/hooks.mjs"),
                "export const check = ({ token }) => ({ token: Boolean(token) });\n",
              );
              yield* fs.writeFileString(left.file(".claude/settings.json"), '{"hooks":{}}\n');
              yield* fs.writeFileString(
                left.file("scripts/watch.mjs"),
                "#!/usr/bin/env node\nconsole.log('ok');\n",
              );
              yield* Effect.promise(() => NodeFSP.chmod(left.file("scripts/watch.mjs"), 0o755));

              // Machine-local / secret files that MUST NOT sync
              yield* fs.writeFileString(left.file(".env"), "SECRET_VAL=private");
              yield* fs.writeFileString(left.file(".claude/settings.local.json"), '{"local":true}');
              yield* fs.writeFileString(
                left.file("workspace/tracking/.watch-session.json"),
                '{"sid":"1"}',
              );
              yield* fs.writeFileString(left.file("workspace/backup/old.json"), "skip");
              yield* fs.writeFileString(left.file("key.txt"), "api_key=private");
              yield* fs.writeFileString(
                left.file("scripts/leaked.mjs"),
                "const key = 'sk-1234567890abcdef';\n",
              );
              yield* fs.symlink(dirB, left.file("outside"));

              // Live WAL-mode SQLite database with active uncheckpointed writes
              const leftDb = new NodeSqlite.DatabaseSync(left.file(BOT_SQLITE_PATH));
              leftDb.exec(
                "PRAGMA journal_mode=WAL; CREATE TABLE todos(id TEXT PRIMARY KEY, text TEXT); INSERT INTO todos VALUES ('t1', 'failover ready');",
              );
              try {
                yield* sync;
              } finally {
                leftDb.close();
              }

              expect(yield* right.texts).toEqual(["before pairing", "common"]);
              expect(yield* left.texts).toEqual(yield* right.texts);
              expect(prompts).toHaveLength(0);
              expect(yield* fs.readFileString(right.file("note.md"))).toBe("base");
              expect(yield* fs.readFileString(right.file("AGENTS.md"))).toBe("# Bot rules");
              expect(yield* fs.readFileString(right.file("TODO.json"))).toContain('"t1"');
              expect(yield* fs.readFileString(right.file("QUESTIONS.json"))).toContain(
                '"version":1',
              );
              expect(yield* fs.readFileString(right.file("prompts/work.yml"))).toBe(
                "mode: autonomous\n",
              );
              expect(yield* fs.readFileString(right.file(".claude/hooks.mjs"))).toContain(
                "Boolean(token)",
              );
              expect(yield* fs.readFileString(right.file(".claude/settings.json"))).toBe(
                '{"hooks":{}}\n',
              );
              expect(yield* fs.readFileString(right.file("scripts/watch.mjs"))).toContain(
                "#!/usr/bin/env node",
              );
              const watchMode = (yield* Effect.promise(() =>
                NodeFSP.stat(right.file("scripts/watch.mjs")),
              )).mode;
              expect(Boolean(watchMode & 0o100)).toBe(true);

              // Verify SQLite snapshot transferred cleanly via online backup (and no WAL sidecar copy)
              expect(yield* fs.exists(right.file("workspace/bot.sqlite-wal"))).toBe(false);
              const rightDb = new NodeSqlite.DatabaseSync(right.file(BOT_SQLITE_PATH), {
                readOnly: true,
              });
              try {
                expect(rightDb.prepare("PRAGMA integrity_check").all()).toEqual([
                  { integrity_check: "ok" },
                ]);
                expect(rightDb.prepare("SELECT id, text FROM todos").all()).toEqual([
                  { id: "t1", text: "failover ready" },
                ]);
              } finally {
                rightDb.close();
              }

              // Verify scheduled task mirrored to B as DISABLED (standby), and non-bot task excluded
              const mirroredTask = schedulesB.tasks.get(botTaskId);
              expect(mirroredTask?.title).toBe("Daily tidy");
              expect(mirroredTask?.threadId).toBe(botThreadId(b.environmentId));
              expect(mirroredTask?.enabled).toBe(false);
              expect(schedulesB.tasks.has(otherTaskId)).toBe(false);

              for (const name of [
                ".env",
                ".claude/settings.local.json",
                "workspace/tracking/.watch-session.json",
                "workspace/backup/old.json",
                "key.txt",
                "scripts/leaked.mjs",
                "outside",
              ]) {
                expect(yield* fs.exists(right.file(name))).toBe(false);
              }

              // Diverge offline and test backup on SQLite update + AI negotiation
              yield* fs.writeFileString(left.file("draft.txt"), "api_key=hidden");
              yield* fs.remove(policyFile);
              yield* left.say(2, "offline A");
              yield* right.say(3, "offline B", "assistant");
              yield* right.say(
                4,
                "private progress",
                "assistant",
                "native-item:message%3Athinking%3A1",
              );
              yield* fs.writeFileString(left.file("note.md"), "left");
              yield* fs.writeFileString(right.file("note.md"), "right");
              yield* fs.remove(left.file("delete.txt"));
              yield* fs.remove(right.file("keep.txt"));
              yield* fs.writeFileString(left.file("keep.txt"), "edited");
              yield* fs.writeFileString(right.file("from-b.txt"), "new");
              const rightWriteDb = new NodeSqlite.DatabaseSync(right.file(BOT_SQLITE_PATH));
              try {
                rightWriteDb.exec("INSERT INTO todos VALUES ('t2', 'from standby');");
              } finally {
                rightWriteDb.close();
              }

              expect(yield* Effect.flip(sync)).toBeInstanceOf(BotSync.Refused);
              expect(yield* left.texts).not.toContain("offline B");
              yield* approve(sessionId);
              expect(yield* Effect.flip(sync)).toBeInstanceOf(BotSync.Refused);
              expect(prompts).toHaveLength(2);
              return;
            }

            expect(yield* Effect.flip(sync)).toBeInstanceOf(BotSync.Refused);
            expect(prompts).toHaveLength(3);
            yield* sync;
            expect(yield* fs.readFileString(right.file("draft.txt"))).toBe("base");
            yield* sync;
            expect(prompts).toHaveLength(3);
            expect(prompts[0]).toContain("offline A");
            expect(prompts[0]).toContain("offline B");
            expect(prompts[1]).toContain("A done");
            expect(prompts[2]).toContain("Which color?");

            // Verify right's SQLite row synced back to left and left's old SQLite was backed up
            const leftAfterDb = new NodeSqlite.DatabaseSync(left.file(BOT_SQLITE_PATH), {
              readOnly: true,
            });
            try {
              expect(leftAfterDb.prepare("SELECT id FROM todos ORDER BY id").all()).toEqual([
                { id: "t1" },
                { id: "t2" },
              ]);
            } finally {
              leftAfterDb.close();
            }
            const backups = yield* fs.readDirectory(path.join(left.stateDir, "bot-backups"));
            expect(backups.some((name) => name.endsWith(".sqlite"))).toBe(true);

            for (const side of [left, right]) {
              expect(yield* side.texts).toEqual([
                "Bot handoff: A and B done\nNeeds your decision: Which color?",
                "before pairing",
                "common",
                "offline A",
                "offline B",
                ...(side === right ? ["private progress"] : []),
              ]);
              expect(yield* fs.exists(side.file("delete.txt"))).toBe(false);
              expect(yield* fs.readFileString(side.file("keep.txt"))).toBe("edited");
              expect(yield* fs.readFileString(side.file("from-b.txt"))).toBe("new");
              const notes = (yield* fs.readDirectory(side.file(""))).filter((name) =>
                name.startsWith("note"),
              );
              expect(
                (yield* Effect.forEach(notes, (name) => fs.readFileString(side.file(name)))).sort(),
              ).toEqual(["left", "right"]);
            }
            behavior = "disagree";
            yield* left.say(5, "New choice A");
            yield* right.say(5, "New choice B");
            yield* sync;
            yield* sync;
            expect(prompts).toHaveLength(9);
            for (const side of [left, right]) {
              expect(
                (yield* side.texts).filter((text) => text.includes("could not be reconciled")),
              ).toHaveLength(1);
            }
            behavior = "unavailable";
            yield* left.say(6, "A again");
            yield* right.say(6, "B again");
            yield* sync;
            yield* sync;
            expect(prompts).toHaveLength(10);
            for (const side of [left, right]) {
              expect(
                (yield* side.texts).filter((text) => text.includes("could not be reconciled")),
              ).toHaveLength(2);
            }
          }).pipe(
            Effect.provide(
              Layer.merge(layerLinkingEnvironment(a), Layer.fresh(NodeHttpServer.layerTest)),
            ),
          ),
        );
      yield* round(false);
      yield* round(true);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "rejects links, traversal, local secret files, raw WAL copies and stale changes on receipt",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const root = path.join(dir, "bot");
      yield* fs.makeDirectory(root);
      yield* fs.symlink(dir, path.join(root, "link"));
      yield* fs.writeFileString(path.join(root, "edited.md"), "changed");

      for (const change of [
        { path: "../escape.txt", expected: null, text: "received" },
        { path: "link/escape.txt", expected: null, text: "received" },
        { path: ".env", expected: null, text: "SECRET=1" },
        { path: ".claude/settings.local.json", expected: null, text: "{}" },
        { path: "workspace/bot.sqlite-wal", expected: null, text: "raw" },
        { path: "workspace/tracking/.watch-session.json", expected: null, text: "{}" },
        { path: "note.md", expected: null, text: "hello", executable: true },
        { path: "scripts/bad.mjs", expected: null, text: "const k = 'sk-abcdefghijkl1234';" },
        { path: "edited.md", expected: null, text: "received" },
      ]) {
        const result = yield* Effect.result(
          Effect.tryPromise({
            try: () => Documents.apply(root, dir, [change]),
            catch: (cause) => new BotSync.Refused({ cause }),
          }),
        );
        expect(result._tag).toBe("Failure");
      }

      // Tampered SQLite snapshot fails integrity/hash verification
      const badSnap = yield* Effect.result(
        Effect.tryPromise({
          try: () =>
            SqliteSnapshot.restoreSqliteSnapshot(root, dir, {
              path: BOT_SQLITE_PATH,
              hash: Documents.digest("corrupt"),
              byteLength: 7,
              gzipBase64: Buffer.from("not-gzip").toString("base64"),
            }),
          catch: (cause) => new BotSync.Refused({ cause }),
        }),
      );
      expect(badSnap._tag).toBe("Failure");

      expect(yield* fs.exists(path.join(dir, "escape.txt"))).toBe(false);
      expect(yield* fs.readFileString(path.join(root, "edited.md"))).toBe("changed");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "pushes committed bot repo changes periodically without force-pushing diverged remotes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const bare = path.join(temp, "remote.git");
      const repo = path.join(temp, "bot");
      const other = path.join(temp, "other");

      const git = (cwd: string, args: ReadonlyArray<string>) =>
        runner
          .run({ command: "git", args, cwd, timeout: "10 seconds" })
          .pipe(Effect.tap((r) => Effect.sync(() => expect(r.code).toBe(0))));

      yield* fs.makeDirectory(bare);
      yield* git(bare, ["init", "--bare", "-b", "main"]);
      yield* git(temp, ["clone", bare, repo]);
      yield* git(repo, ["config", "user.name", "Bot Test"]);
      yield* git(repo, ["config", "user.email", "bot@example.test"]);
      yield* fs.writeFileString(path.join(repo, "README.md"), "v1\n");
      yield* git(repo, ["add", "README.md"]);
      yield* git(repo, ["commit", "-m", "initial"]);
      yield* git(repo, ["push", "-u", "origin", "main"]);

      expect((yield* GitSync.pushBotRepoIfAhead(repo)).status).toBe("up-to-date");

      yield* fs.writeFileString(path.join(repo, "README.md"), "v2\n");
      yield* git(repo, ["add", "README.md"]);
      yield* git(repo, ["commit", "-m", "second"]);
      const pushed = yield* GitSync.pushBotRepoIfAhead(repo);
      expect(pushed.status).toBe("pushed");
      expect(pushed.aheadCount).toBe(1);
      expect((yield* GitSync.pushBotRepoIfAhead(repo)).status).toBe("up-to-date");

      // Diverge the remote and confirm auto-push refuses safely rather than force-pushing
      yield* git(temp, ["clone", bare, other]);
      yield* git(other, ["config", "user.name", "Other"]);
      yield* git(other, ["config", "user.email", "other@example.test"]);
      yield* fs.writeFileString(path.join(other, "README.md"), "remote-change\n");
      yield* git(other, ["add", "README.md"]);
      yield* git(other, ["commit", "-m", "remote"]);
      yield* git(other, ["push"]);

      yield* fs.writeFileString(path.join(repo, "README.md"), "local-change\n");
      yield* git(repo, ["add", "README.md"]);
      yield* git(repo, ["commit", "-m", "local"]);
      const diverged = yield* GitSync.pushBotRepoIfAhead(repo);
      expect(diverged.status).toBe("error");
      expect(diverged.error).toContain("non-fast-forward");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
);

it.live("captures queued non-held bot runs and omits sensitive prompts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const bot = yield* open(dir, a.environmentId, () => Effect.die("unused"));
    const sink = Context.get(bot.context, EventSink.EventSinkV2);
    const threadId = botThreadId(a.environmentId);
    const now = DateTime.makeUnsafe(10_000);
    const queuedRun = makeRun(threadId, RunId.make("run-q1"), now, {
      ordinal: 1,
      status: "queued",
      userMessageId: MessageId.make("msg-q1"),
    });
    const secretRun = makeRun(threadId, RunId.make("run-q2"), now, {
      ordinal: 2,
      status: "queued",
      userMessageId: MessageId.make("msg-q2"),
    });
    yield* sink.write({
      events: [
        runEvent("ev-r1", "run.created", queuedRun),
        {
          id: EventId.make("ev-m1"),
          type: "message.updated",
          threadId,
          runId: queuedRun.id,
          occurredAt: now,
          payload: {
            id: MessageId.make("msg-q1"),
            threadId,
            runId: queuedRun.id,
            nodeId: null,
            role: "user",
            text: "Continue deployment checklist",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
          },
        },
        runEvent("ev-r2", "run.created", secretRun),
        {
          id: EventId.make("ev-m2"),
          type: "message.updated",
          threadId,
          runId: secretRun.id,
          occurredAt: now,
          payload: {
            id: MessageId.make("msg-q2"),
            threadId,
            runId: secretRun.id,
            nodeId: null,
            role: "user",
            text: "Use api_key=supersecret123",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    const { pendingRuns } = yield* ScheduledSync.readBotPendingRuns(a.environmentId).pipe(
      Effect.provide(bot.context),
    );
    expect(pendingRuns).toHaveLength(1);
    expect(pendingRuns[0]!.text).toBe("Continue deployment checklist");
    expect(Option.isSome(Option.some(pendingRuns[0]!.key))).toBe(true);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it("resolves leadership by monotonic epoch and prevents false promotion after standby sleep", () => {
  const higherEpoch = Failover.decideLeadership(
    { id: a.environmentId, epoch: 1, role: "primary", preferredPrimaryId: a.environmentId },
    { id: b.environmentId, epoch: 2, role: "primary", preferredPrimaryId: a.environmentId },
  );
  expect(higherEpoch).toEqual({
    winner: "remote",
    epoch: 2,
    primaryEnvironmentId: b.environmentId,
    diverged: true,
  });

  const equalTieBreak = Failover.decideLeadership(
    { id: a.environmentId, epoch: 3, role: "primary", preferredPrimaryId: a.environmentId },
    { id: b.environmentId, epoch: 3, role: "primary", preferredPrimaryId: a.environmentId },
  );
  expect(equalTieBreak).toEqual({
    winner: "local",
    epoch: 3,
    primaryEnvironmentId: a.environmentId,
    diverged: true,
  });

  // Standby waking from a 2-hour sleep must not immediately promote on stale lastPeerContactAt.
  expect(Failover.detectWakeJump(1_000, 7_201_000, 15_000)).toBe(true);
  expect(
    Failover.shouldAutoPromote({
      autoFailover: true,
      role: "standby",
      nowMs: 7_201_000,
      lastPeerContactMs: 1_000,
      silenceFloorMs: 1_000,
      failoverTimeoutMs: 120_000,
      hasOutboundLink: true,
      consecutiveProbeFailures: 5,
      wakeJump: true,
    }),
  ).toBe(false);

  // Requires at least 2 consecutive probe failures when outbound link exists.
  expect(
    Failover.shouldAutoPromote({
      autoFailover: true,
      role: "standby",
      nowMs: 200_000,
      lastPeerContactMs: 10_000,
      silenceFloorMs: 10_000,
      failoverTimeoutMs: 120_000,
      hasOutboundLink: true,
      consecutiveProbeFailures: 1,
      wakeJump: false,
    }),
  ).toBe(false);

  expect(
    Failover.shouldAutoPromote({
      autoFailover: true,
      role: "standby",
      nowMs: 200_000,
      lastPeerContactMs: 10_000,
      silenceFloorMs: 10_000,
      failoverTimeoutMs: 120_000,
      hasOutboundLink: true,
      consecutiveProbeFailures: 2,
      wakeJump: false,
    }),
  ).toBe(true);
});

it.live(
  "pairs bidirectionally, fails over on primary outage, prevents split-brain on return, and hands back cleanly",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dirA = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const dirB = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const scratchA = ProjectId.make("scratch-ha-a");
      const scratchB = ProjectId.make("scratch-ha-b");
      const botTaskId = ScheduledTaskId.make("scheduled-task:ha-routine");

      const schedulesA = makeInMemoryScheduledTasks([
        {
          id: botTaskId,
          title: "Bot heartbeat check",
          prompt: "Check bot tasks",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
          projectId: scratchA,
          threadId: botThreadId(a.environmentId),
          threadMode: "continue",
          sendMode: "queue",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2026-12-20T01:00:00.000Z",
          updatedAt: "2026-12-20T01:00:00.000Z",
          nextRunAt: "2026-12-21T01:00:00.000Z",
          lastRunAt: null,
          lastRunStatus: "never",
          lastRunError: null,
          runCount: 0,
        },
      ]);
      const schedulesB = makeInMemoryScheduledTasks();
      const dispatchedOnB: Array<{ readonly commandId: string; readonly text: string }> = [];
      const mockThreadsB = Layer.succeed(ThreadManagement.ThreadManagementService, {
        sendToThread: (input: { readonly commandId: string; readonly text: string }) =>
          Effect.sync(() => {
            dispatchedOnB.push({ commandId: input.commandId, text: input.text });
            return { runId: RunId.make("dispatched-1"), delivery: "queued" as const };
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]);

      const noopNegotiate: Negotiate = () =>
        Effect.succeed({ accept: true, summary: "merged", question: "" });

      const hostA = yield* open(dirA, a.environmentId, noopNegotiate, true);
      const hostB = yield* open(dirB, b.environmentId, noopNegotiate, false);

      // Simulate A going down by toggling reachability on A's peer route.
      let hostADown = false;

      const linksLayerA = layerLinkingEnvironment(a);
      const linksLayerB = layerLinkingEnvironment(b);
      const linksCtxA = yield* Layer.build(linksLayerA);
      const linksCtxB = yield* Layer.build(linksLayerB);
      const linksA = Context.get(linksCtxA, PeerLinks.PeerLinks);
      const linksB = Context.get(linksCtxB, PeerLinks.PeerLinks);

      let serviceA = yield* BotSync.make({
        stateDir: hostA.stateDir,
        botFolder: Effect.succeedSome(hostA.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostA.context),
            Layer.succeedContext(linksCtxA),
            schedulesA.layer,
            makeScratchFoldersLayer(scratchA, hostA.root),
            FetchHttpClient.layer,
          ),
        ),
      );

      const realClock = yield* Clock.Clock;
      let clockOffsetBMs = 0;
      const offsetClockB: Clock.Clock = {
        currentTimeMillisUnsafe: () => realClock.currentTimeMillisUnsafe() + clockOffsetBMs,
        currentTimeMillis: Effect.sync(() => realClock.currentTimeMillisUnsafe() + clockOffsetBMs),
        currentTimeNanosUnsafe: () =>
          realClock.currentTimeNanosUnsafe() + BigInt(clockOffsetBMs) * 1_000_000n,
        currentTimeNanos: Effect.sync(
          () => realClock.currentTimeNanosUnsafe() + BigInt(clockOffsetBMs) * 1_000_000n,
        ),
        monotonicTimeNanosUnsafe: () =>
          realClock.monotonicTimeNanosUnsafe() + BigInt(clockOffsetBMs) * 1_000_000n,
        monotonicTimeNanos: Effect.sync(
          () => realClock.monotonicTimeNanosUnsafe() + BigInt(clockOffsetBMs) * 1_000_000n,
        ),
        sleep: (duration) => realClock.sleep(duration),
      };

      const serviceB = yield* BotSync.make({
        stateDir: hostB.stateDir,
        botFolder: Effect.succeedSome(hostB.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostB.context),
            Layer.succeedContext(linksCtxB),
            schedulesB.layer,
            makeScratchFoldersLayer(scratchB, hostB.root),
            mockThreadsB,
            FetchHttpClient.layer,
          ),
        ),
        Effect.provideService(Clock.Clock, offsetClockB),
      );

      const dynamicBotSyncA = Layer.succeed(
        BotSync.BotSync,
        BotSync.BotSync.of({
          accept: (caller, request) =>
            hostADown
              ? Effect.fail(new BotSync.Refused({ cause: 503 }))
              : serviceA.accept(caller, request),
          getStatus: () => serviceA.getStatus(),
          getPeerWork: () => serviceA.getPeerWork(),
          listCandidates: () => serviceA.listCandidates(),
          pair: (input) => serviceA.pair(input),
          unpair: () => serviceA.unpair(),
          failover: (input) => serviceA.failover(input),
          syncNow: () => serviceA.syncNow(),
          runMonitorTick: () => serviceA.runMonitorTick(),
        }),
      );

      const serverCtxA = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerA = yield* servePeer(
        a,
        Layer.empty,
        BotSync.route.pipe(Layer.provide(dynamicBotSyncA)),
      ).pipe(Effect.provide(serverCtxA));

      const serverCtxB = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerB = yield* servePeer(
        b,
        Layer.empty,
        BotSync.route.pipe(Layer.provide(Layer.succeed(BotSync.BotSync, serviceB))),
      ).pipe(Effect.provide(serverCtxB));

      // Link both machines mutually with full-access.
      yield* linkTo(linksA, peerB, "full-access");
      yield* linkTo(linksB, peerA, "full-access");

      // Verify client HTTP control routes enforce auth and report eligible pairing candidates.
      const httpClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
      const unauthRes = yield* HttpClient.withScope(httpClient).execute(
        HttpClientRequest.get(`${peerA.url}${BOT_SYNC_STATUS_ROUTE}`),
      );
      expect(unauthRes.status).toBe(401);
      const clientSessionA = yield* peerA.auth.issueSession();
      const candRes = yield* HttpClient.withScope(httpClient).execute(
        HttpClientRequest.get(`${peerA.url}${BOT_SYNC_CANDIDATES_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${clientSessionA.token}` }),
        ),
      );
      expect(candRes.status).toBe(200);
      const candJson = (yield* candRes.json) as {
        candidates: Array<{ environmentId: string; eligible: boolean }>;
      };
      expect(candJson.candidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ environmentId: b.environmentId, eligible: true }),
        ]),
      );

      // Seed A with WAL SQLite, task file, message, and an unstarted queued run.
      yield* hostA.say(0, "primary work before outage");
      yield* fs.writeFileString(
        hostA.file("TODO.json"),
        JSON.stringify([{ id: "todo-1", status: "open" }]),
      );
      yield* fs.makeDirectory(hostA.file("workspace"), { recursive: true });
      const dbA = new NodeSqlite.DatabaseSync(hostA.file(BOT_SQLITE_PATH));
      dbA.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE todos(id TEXT PRIMARY KEY, text TEXT); INSERT INTO todos VALUES ('todo-1', 'from primary');",
      );
      dbA.close();

      const sinkA = Context.get(hostA.context, EventSink.EventSinkV2);
      const qTime = DateTime.makeUnsafe(5_000);
      const qRun = makeRun(botThreadId(a.environmentId), RunId.make("local:pending-1"), qTime, {
        ordinal: 2,
        status: "queued",
        userMessageId: MessageId.make("msg-pending-1"),
      });
      yield* sinkA.write({
        events: [
          runEvent("ev-pq1", "run.created", qRun),
          {
            id: EventId.make("ev-pm1"),
            type: "message.updated",
            threadId: botThreadId(a.environmentId),
            runId: qRun.id,
            occurredAt: qTime,
            payload: {
              id: MessageId.make("msg-pending-1"),
              threadId: botThreadId(a.environmentId),
              runId: qRun.id,
              nodeId: null,
              role: "user",
              text: "Finish queued report after failover",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: qTime,
              updatedAt: qTime,
            },
          },
        ],
      });

      // 1. One-click pairing from A sets up bidirectional HA on both hosts without manual JSONC.
      const statusA1 = yield* serviceA.pair({
        peerEnvironmentId: b.environmentId,
        preferredPrimaryId: a.environmentId,
        failoverTimeoutSeconds: 5,
        heartbeatIntervalSeconds: 2,
      });
      expect(statusA1.enabled).toBe(true);
      expect(statusA1.role).toBe("primary");
      expect(statusA1.epoch).toBe(1);
      expect(statusA1.primaryEnvironmentId).toBe(a.environmentId);

      // Run one heartbeat/sync cycle on both sides so B mirrors the queued run and primes its clock.
      yield* serviceA.runMonitorTick();
      yield* serviceB.runMonitorTick().pipe(Effect.provideService(Clock.Clock, offsetClockB));
      const statusB1 = yield* serviceB.getStatus();
      expect(statusB1.enabled).toBe(true);
      expect(statusB1.role).toBe("standby");
      expect(statusB1.epoch).toBe(1);
      expect(statusB1.pendingRunCount).toBe(1);
      expect(schedulesA.tasks.get(botTaskId)?.enabled).toBe(true);
      expect(schedulesB.tasks.get(botTaskId)?.enabled).toBe(false);

      // Verify authenticated status endpoint reflects paired primary state.
      const statusHttpRes = yield* HttpClient.withScope(httpClient).execute(
        HttpClientRequest.get(`${peerA.url}${BOT_SYNC_STATUS_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${clientSessionA.token}` }),
        ),
      );
      expect(statusHttpRes.status).toBe(200);
      const statusHttpJson = (yield* statusHttpRes.json) as {
        enabled: boolean;
        role: string;
        epoch: number;
      };
      expect(statusHttpJson).toMatchObject({ enabled: true, role: "primary", epoch: 1 });

      // 2. Primary A dies -> 1st failed probe stays standby; 2nd failed probe past 5s timeout auto-promotes B!
      hostADown = true;
      // Non-forced manual promotion refuses while peer is unreachable (forces explicit confirm).
      expect(yield* Effect.flip(serviceB.failover({ action: "promote-local" }))).toBeInstanceOf(
        BotSync.Refused,
      );

      clockOffsetBMs += 3_000;
      yield* serviceB.runMonitorTick().pipe(Effect.provideService(Clock.Clock, offsetClockB));
      expect((yield* serviceB.getStatus()).role).toBe("standby");

      clockOffsetBMs += 3_000;
      yield* serviceB.runMonitorTick().pipe(Effect.provideService(Clock.Clock, offsetClockB));
      const statusB2 = yield* serviceB.getStatus();
      expect(statusB2.role).toBe("primary");
      expect(statusB2.epoch).toBe(2);
      expect(statusB2.primaryEnvironmentId).toBe(b.environmentId);
      expect(statusB2.takeoverAt).not.toBeNull();
      // Standby's scheduled task is now enabled and the mirrored queued run was dispatched once!
      expect(schedulesB.tasks.get(botTaskId)?.enabled).toBe(true);
      expect(dispatchedOnB).toHaveLength(1);
      expect(dispatchedOnB[0]!.text).toBe("Finish queued report after failover");

      // Both B (new primary) and isolated A write to WAL SQLite while partitioned (split-brain divergence).
      yield* hostB.say(1, "standby took over work");
      const dbB = new NodeSqlite.DatabaseSync(hostB.file(BOT_SQLITE_PATH));
      dbB.exec("INSERT INTO todos VALUES ('todo-2', 'added on failover primary');");
      dbB.close();

      const dbADiverged = new NodeSqlite.DatabaseSync(hostA.file(BOT_SQLITE_PATH));
      dbADiverged.exec("INSERT INTO todos VALUES ('todo-stale', 'offline write on old primary');");
      dbADiverged.close();

      // 3. Old primary A reboots from its stale epoch=1 primary state with scheduled task STILL enabled!
      hostADown = false;
      expect(schedulesA.tasks.get(botTaskId)?.enabled).toBe(true);
      serviceA = yield* BotSync.make({
        stateDir: hostA.stateDir,
        botFolder: Effect.succeedSome(hostA.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostA.context),
            Layer.succeedContext(linksCtxA),
            schedulesA.layer,
            makeScratchFoldersLayer(scratchA, hostA.root),
            FetchHttpClient.layer,
          ),
        ),
      );

      // First tick on returning A executes startup fencing -> sees B at epoch 2 -> A yields immediately!
      yield* serviceA.runMonitorTick();
      const statusA2 = yield* serviceA.getStatus();
      expect(statusA2.role).toBe("standby");
      expect(statusA2.epoch).toBe(2);
      expect(statusA2.primaryEnvironmentId).toBe(b.environmentId);
      // Split-brain prevented: A's scheduled task was paused automatically!
      expect(schedulesA.tasks.get(botTaskId)?.enabled).toBe(false);
      expect(schedulesB.tasks.get(botTaskId)?.enabled).toBe(true);

      // Sync from B (primary, epoch 2) reconciles B's winner SQLite into A and backs up A's diverged DB!
      yield* serviceB.syncNow();
      expect(yield* hostA.texts).toContain("standby took over work");
      const dbAAfter = new NodeSqlite.DatabaseSync(hostA.file(BOT_SQLITE_PATH), { readOnly: true });
      try {
        expect(dbAAfter.prepare("SELECT id FROM todos ORDER BY id").all()).toEqual([
          { id: "todo-1" },
          { id: "todo-2" },
        ]);
      } finally {
        dbAAfter.close();
      }
      const backupsA = yield* fs.readDirectory(path.join(hostA.stateDir, "bot-backups"));
      expect(
        backupsA.some((name) => name.startsWith("diverged-") && name.endsWith(".sqlite")),
      ).toBe(true);

      // 4. Graceful failback handover from B back to A (epoch 3, zero schedule overlap).
      const statusB3 = yield* serviceB.failover({ action: "handover-to-peer" });
      expect(statusB3.role).toBe("standby");
      expect(statusB3.epoch).toBe(3);
      expect(statusB3.primaryEnvironmentId).toBe(a.environmentId);
      expect(schedulesB.tasks.get(botTaskId)?.enabled).toBe(false);

      const statusA3 = yield* serviceA.getStatus();
      expect(statusA3.role).toBe("primary");
      expect(statusA3.epoch).toBe(3);
      expect(statusA3.primaryEnvironmentId).toBe(a.environmentId);
      expect(schedulesA.tasks.get(botTaskId)?.enabled).toBe(true);

      // Idempotency: queued run was never dispatched a second time.
      expect(dispatchedOnB).toHaveLength(1);

      // 5. Unpair removes policies on both hosts without touching bot data.
      const unpairedA = yield* serviceA.unpair();
      expect(unpairedA.enabled).toBe(false);
      const unpairedB = yield* serviceB.getStatus();
      expect(unpairedB.enabled).toBe(false);
      expect(yield* fs.exists(hostA.file(BOT_SQLITE_PATH))).toBe(true);
      expect(yield* fs.exists(hostB.file(BOT_SQLITE_PATH))).toBe(true);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "keeps legacy outbound-to-inbound policies without preferredPrimary in safe sync-only mode without inverting leadership or pausing schedules",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dirA = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const dirB = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const scratchA = ProjectId.make("scratch-legacy-a");
      const scratchB = ProjectId.make("scratch-legacy-b");
      const botTaskId = ScheduledTaskId.make("scheduled-task:legacy-primary");
      const noopNegotiate: Negotiate = () =>
        Effect.succeed({ accept: true, summary: "merged", question: "" });

      // A is the real active host (inbound only in legacy policy); B initiates outbound sync.
      const schedulesA = makeInMemoryScheduledTasks([
        {
          id: botTaskId,
          title: "Primary live schedule",
          prompt: "Run routine",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
          projectId: scratchA,
          threadId: botThreadId(a.environmentId),
          threadMode: "continue",
          sendMode: "queue",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2026-12-20T01:00:00.000Z",
          updatedAt: "2026-12-20T01:00:00.000Z",
          nextRunAt: "2026-12-21T01:00:00.000Z",
          lastRunAt: null,
          lastRunStatus: "never",
          lastRunError: null,
          runCount: 0,
        },
      ]);
      const schedulesB = makeInMemoryScheduledTasks();
      const hostA = yield* open(dirA, a.environmentId, noopNegotiate, true);
      const hostB = yield* open(dirB, b.environmentId, noopNegotiate, false);
      const linksCtxA = yield* Layer.build(layerLinkingEnvironment(a));
      const linksCtxB = yield* Layer.build(layerLinkingEnvironment(b));
      const linksB = Context.get(linksCtxB, PeerLinks.PeerLinks);

      const serviceA = yield* BotSync.make({
        stateDir: hostA.stateDir,
        botFolder: Effect.succeedSome(hostA.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(linksCtxA),
            Layer.succeedContext(hostA.context),
            schedulesA.layer,
            makeScratchFoldersLayer(scratchA, hostA.root),
            FetchHttpClient.layer,
          ),
        ),
      );
      const serviceB = yield* BotSync.make({
        stateDir: hostB.stateDir,
        botFolder: Effect.succeedSome(hostB.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(linksCtxB),
            Layer.succeedContext(hostB.context),
            schedulesB.layer,
            makeScratchFoldersLayer(scratchB, hostB.root),
            FetchHttpClient.layer,
          ),
        ),
      );

      const serverCtxA = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerA = yield* servePeer(
        a,
        Layer.empty,
        BotSync.route.pipe(Layer.provide(Layer.succeed(BotSync.BotSync, serviceA))),
      ).pipe(Effect.provide(serverCtxA));
      yield* linkTo(linksB, peerA, "full-access");
      const sessionOnA = (yield* peerA.linkedSessions)[0]!.sessionId;

      // Write legacy policies WITHOUT preferredPrimary: B outbound -> A inbound.
      yield* fs.writeFileString(
        path.join(hostB.stateDir, "bot-sync.jsonc"),
        encodePolicy({ folder: hostB.root, outbound: [a.environmentId], inbound: [] }),
      );
      yield* fs.writeFileString(
        path.join(hostA.stateDir, "bot-sync.jsonc"),
        encodePolicy({
          folder: hostA.root,
          outbound: [],
          inbound: [{ environmentId: b.environmentId, sessionId: sessionOnA }],
        }),
      );

      // Seed A with live SQLite data and B with an older local SQLite copy.
      yield* fs.makeDirectory(hostA.file("workspace"), { recursive: true });
      yield* fs.makeDirectory(hostB.file("workspace"), { recursive: true });
      const dbA = new NodeSqlite.DatabaseSync(hostA.file(BOT_SQLITE_PATH));
      dbA.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE todos(id TEXT PRIMARY KEY, text TEXT); INSERT INTO todos VALUES ('live-a', 'keep me');",
      );
      dbA.close();
      const dbB = new NodeSqlite.DatabaseSync(hostB.file(BOT_SQLITE_PATH));
      dbB.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE todos(id TEXT PRIMARY KEY, text TEXT); INSERT INTO todos VALUES ('stale-b', 'old copy');",
      );
      dbB.close();

      yield* serviceA.runMonitorTick();
      yield* serviceB.runMonitorTick();

      const statusA = yield* serviceA.getStatus();
      const statusB = yield* serviceB.getStatus();
      expect(statusA.enabled).toBe(true);
      expect(statusA.role).toBeNull();
      expect(statusA.autoFailover).toBe(false);
      expect(statusB.enabled).toBe(true);
      expect(statusB.role).toBeNull();
      expect(statusB.autoFailover).toBe(false);

      // A's live schedule stays enabled; B mirrors it paused so it never double-fires.
      expect(schedulesA.tasks.get(botTaskId)?.enabled).toBe(true);
      expect(schedulesB.tasks.get(botTaskId)?.enabled).toBe(false);

      // A's live SQLite was NOT overwritten by B's stale copy; B pulled A's snapshot cleanly.
      const dbAAfter = new NodeSqlite.DatabaseSync(hostA.file(BOT_SQLITE_PATH), { readOnly: true });
      const dbBAfter = new NodeSqlite.DatabaseSync(hostB.file(BOT_SQLITE_PATH), { readOnly: true });
      try {
        expect(dbAAfter.prepare("SELECT id FROM todos").all()).toEqual([{ id: "live-a" }]);
        expect(dbBAfter.prepare("SELECT id FROM todos").all()).toEqual([{ id: "live-a" }]);
      } finally {
        dbAAfter.close();
        dbBAfter.close();
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "syncs lightweight coding and finished-turn token metadata bidirectionally, skips unchanged hashes, scrubs sensitive titles, and cleans up on unpair",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dirA = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const dirB = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const scratchA = ProjectId.make("scratch-work-a");
      const scratchB = ProjectId.make("scratch-work-b");
      const noopNegotiate: Negotiate = () =>
        Effect.succeed({ accept: true, summary: "merged", question: "" });

      const hostA = yield* open(dirA, a.environmentId, noopNegotiate, true);
      const hostB = yield* open(dirB, b.environmentId, noopNegotiate, false);
      const sqlA = Context.get(hostA.context, SqlClient.SqlClient);
      const sqlB = Context.get(hostB.context, SqlClient.SqlClient);
      const sinkA = Context.get(hostA.context, EventSink.EventSinkV2);
      const sinkB = Context.get(hostB.context, EventSink.EventSinkV2);

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const finishedHourIso = DateTime.formatIso(DateTime.subtract(now, { hours: 1 }));

      // Give bot A a thread group, a launched thread, a sensitive-titled launched thread,
      // a delegated child thread, one finished turn, and one still-running turn.
      const botAThreadId = botThreadId(a.environmentId);
      const launchedAThreadId = ThreadId.make("thread:launched-a");
      const secretAThreadId = ThreadId.make("thread:secret-a");
      const childAThreadId = ThreadId.make("thread:child-a");
      yield* sqlA`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.group', json(${encodePolicy({ id: "group-a", name: "Bot A" })}))
        WHERE thread_id = ${botAThreadId}`;

      const launchedShell = {
        ...idleThreadProjection(liveThreadShell(launchedAThreadId, { activeRunId: null })).thread,
        title: "Implement peer work sync",
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
        group: { id: "group-a", name: "Bot A" },
        updatedAt: now,
      };
      const secretShell = {
        ...idleThreadProjection(liveThreadShell(secretAThreadId, { activeRunId: null })).thread,
        title: "Rotate key sk-ant-api03-supersecretvalue1234567890",
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
        group: { id: "group-a", name: "Bot A" },
        updatedAt: now,
      };
      const childShell = {
        ...idleThreadProjection(liveThreadShell(childAThreadId, { activeRunId: null })).thread,
        title: "Write metadata tests",
        updatedAt: now,
      };
      yield* sinkA.write({
        events: [
          {
            id: EventId.make("evt:launched-a"),
            type: "thread.created",
            threadId: launchedAThreadId,
            occurredAt: now,
            payload: launchedShell,
          },
          {
            id: EventId.make("evt:secret-a"),
            type: "thread.created",
            threadId: secretAThreadId,
            occurredAt: now,
            payload: secretShell,
          },
          {
            id: EventId.make("evt:child-a"),
            type: "thread.created",
            threadId: childAThreadId,
            occurredAt: now,
            payload: childShell,
          },
        ],
      });
      yield* sqlA`INSERT INTO orchestration_v2_projection_subagents ${sqlA.insert({
        subagent_id: "sub-a-1",
        thread_id: botAThreadId,
        run_id: null,
        parent_node_id: `node:${botAThreadId}`,
        provider: "claudeAgent",
        provider_thread_id: null,
        child_thread_id: childAThreadId,
        origin: "app_owned",
        status: "completed",
        started_at: finishedHourIso,
        completed_at: finishedHourIso,
        updated_at: finishedHourIso,
        payload_json: encodePolicy({ title: "Write metadata tests", model: "claude-opus-4-6" }),
      })}`;
      yield* sqlA`INSERT INTO orchestration_v2_projection_provider_turns ${sqlA.insert({
        provider_turn_id: "turn-a-finished",
        thread_id: childAThreadId,
        provider_thread_id: "provider-a-1",
        node_id: `node:${childAThreadId}`,
        run_attempt_id: null,
        ordinal: 1,
        status: "completed",
        started_at: finishedHourIso,
        completed_at: finishedHourIso,
        payload_json: encodePolicy({
          model: "claude-opus-4-6",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 1200,
            cachedInputTokens: 400,
            cacheCreationTokens: 100,
            outputTokens: 300,
            reasoningTokens: 50,
          },
        }),
      })}`;
      yield* sqlA`INSERT INTO orchestration_v2_projection_provider_turns ${sqlA.insert({
        provider_turn_id: "turn-a-running",
        thread_id: botAThreadId,
        provider_thread_id: "provider-a-2",
        node_id: `node:${botAThreadId}`,
        run_attempt_id: null,
        ordinal: 2,
        status: "running",
        started_at: nowIso,
        completed_at: null,
        payload_json: encodePolicy({
          model: "claude-opus-4-6",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 99999,
            outputTokens: 99999,
          },
        }),
      })}`;

      // Give bot B one launched thread and one finished main turn.
      const botBThreadId = botThreadId(b.environmentId);
      const launchedBThreadId = ThreadId.make("thread:launched-b");
      yield* sqlB`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.group', json(${encodePolicy({ id: "group-b", name: "Bot B" })}))
        WHERE thread_id = ${botBThreadId}`;
      yield* sinkB.write({
        events: [
          {
            id: EventId.make("evt:launched-b"),
            type: "thread.created",
            threadId: launchedBThreadId,
            occurredAt: now,
            payload: {
              ...idleThreadProjection(liveThreadShell(launchedBThreadId, { activeRunId: null }))
                .thread,
              title: "Standby coding session",
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
              group: { id: "group-b", name: "Bot B" },
              updatedAt: now,
            },
          },
        ],
      });
      yield* sqlB`INSERT INTO orchestration_v2_projection_provider_turns ${sqlB.insert({
        provider_turn_id: "turn-b-finished",
        thread_id: botBThreadId,
        provider_thread_id: "provider-b-1",
        node_id: `node:${botBThreadId}`,
        run_attempt_id: null,
        ordinal: 1,
        status: "completed",
        started_at: finishedHourIso,
        completed_at: finishedHourIso,
        payload_json: encodePolicy({
          model: "gpt-5.4",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 500,
            outputTokens: 120,
          },
        }),
      })}`;

      const linksCtxA = yield* Layer.build(layerLinkingEnvironment(a));
      const linksCtxB = yield* Layer.build(layerLinkingEnvironment(b));
      const linksB = Context.get(linksCtxB, PeerLinks.PeerLinks);
      const schedulesA = makeInMemoryScheduledTasks();
      const schedulesB = makeInMemoryScheduledTasks();

      const serviceA = yield* BotSync.make({
        stateDir: hostA.stateDir,
        botFolder: Effect.succeedSome(hostA.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(linksCtxA),
            Layer.succeedContext(hostA.context),
            schedulesA.layer,
            makeScratchFoldersLayer(scratchA, hostA.root),
            FetchHttpClient.layer,
          ),
        ),
      );
      const serviceB = yield* BotSync.make({
        stateDir: hostB.stateDir,
        botFolder: Effect.succeedSome(hostB.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(linksCtxB),
            Layer.succeedContext(hostB.context),
            schedulesB.layer,
            makeScratchFoldersLayer(scratchB, hostB.root),
            FetchHttpClient.layer,
          ),
        ),
      );

      const serverCtxA = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerA = yield* servePeer(
        a,
        Layer.empty,
        BotSync.route.pipe(Layer.provide(Layer.succeed(BotSync.BotSync, serviceA))),
      ).pipe(Effect.provide(serverCtxA));
      yield* linkTo(linksB, peerA, "full-access");
      const sessionOnA = (yield* peerA.linkedSessions)[0]!.sessionId;

      yield* fs.writeFileString(
        path.join(hostB.stateDir, "bot-sync.jsonc"),
        encodePolicy({
          folder: hostB.root,
          outbound: [a.environmentId],
          inbound: [],
          preferredPrimary: a.environmentId,
        }),
      );
      yield* fs.writeFileString(
        path.join(hostA.stateDir, "bot-sync.jsonc"),
        encodePolicy({
          folder: hostA.root,
          outbound: [],
          inbound: [{ environmentId: b.environmentId, sessionId: sessionOnA }],
          preferredPrimary: a.environmentId,
        }),
      );

      yield* serviceB.syncNow();

      const workOnB = yield* serviceB.getPeerWork();
      expect(workOnB.snapshots).toHaveLength(1);
      const snapshotOfA = workOnB.snapshots[0]!;
      expect(snapshotOfA.sourceEnvironmentId).toBe(a.environmentId);
      expect(snapshotOfA.sourceMachineLabel).toBe("Laptop");
      expect(snapshotOfA.agents.map((agent) => agent.title).sort()).toEqual([
        "Implement peer work sync",
        "Thread",
        "Write metadata tests",
      ]);
      // Running turn (99999 tokens) is excluded; finished child turn is included.
      expect(snapshotOfA.tokenBuckets).toHaveLength(1);
      expect(snapshotOfA.tokenBuckets[0]?.itemKey).toBe(`delegation:${childAThreadId}`);
      expect(snapshotOfA.tokenBuckets[0]?.totals.uncachedInputTokens).toBe(700);
      expect(snapshotOfA.tokenBuckets[0]?.totals.outputTokens).toBe(300);

      // Bidirectional: A also received B's snapshot on the same sync pass.
      const workOnA = yield* serviceA.getPeerWork();
      expect(workOnA.snapshots).toHaveLength(1);
      expect(workOnA.snapshots[0]?.sourceEnvironmentId).toBe(b.environmentId);
      expect(workOnA.snapshots[0]?.sourceMachineLabel).toBe("Desktop");
      expect(workOnA.snapshots[0]?.agents.map((agent) => agent.title)).toEqual([
        "Standby coding session",
      ]);
      expect(workOnA.snapshots[0]?.tokenBuckets[0]?.totals.uncachedInputTokens).toBe(500);

      // Serialized snapshot stays compact (well under 512 KB cap).
      const serializedBytes = Buffer.byteLength(JSON.stringify(snapshotOfA));
      expect(serializedBytes).toBeGreaterThan(200);
      expect(serializedBytes).toBeLessThan(16 * 1024);

      // HTTP endpoint requires auth and exposes the stored snapshots cleanly.
      const httpClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
      const unauthRes = yield* HttpClient.withScope(httpClient).execute(
        HttpClientRequest.get(`${peerA.url}${BOT_SYNC_PEER_WORK_ROUTE}`),
      );
      expect(unauthRes.status).toBe(401);
      const clientSessionA = yield* peerA.auth.issueSession();
      const httpResponse = yield* HttpClient.withScope(httpClient).execute(
        HttpClientRequest.get(`${peerA.url}${BOT_SYNC_PEER_WORK_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${clientSessionA.token}` }),
        ),
      );
      expect(httpResponse.status).toBe(200);
      const decodedHttp = yield* decodePeerWorkResponse(yield* httpResponse.json);
      expect(decodedHttp.snapshots).toHaveLength(1);
      expect(decodedHttp.snapshots[0]?.sourceEnvironmentId).toBe(b.environmentId);

      // Unchanged sync keeps the exact same contentHash and skips resending `workSnapshot`.
      const hashBefore = snapshotOfA.contentHash;
      const capturedBefore = snapshotOfA.capturedAt;
      yield* serviceB.syncNow();
      const workOnBAfter = yield* serviceB.getPeerWork();
      expect(workOnBAfter.snapshots[0]?.contentHash).toBe(hashBefore);
      expect(workOnBAfter.snapshots[0]?.capturedAt).toBe(capturedBefore);

      // Unpairing clears cached peer snapshots on the local host.
      yield* serviceB.unpair();
      expect((yield* serviceB.getPeerWork()).snapshots).toEqual([]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "listCandidates filters out peers without failover status endpoint and orders the already-syncing peer first",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dirA = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const dirB = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const scratchA = ProjectId.make("scratch-cand-a");
      const scratchB = ProjectId.make("scratch-cand-b");
      const noopNegotiate: Negotiate = () =>
        Effect.succeed({ accept: true, summary: "merged", question: "" });

      const hostA = yield* open(dirA, a.environmentId, noopNegotiate, true);
      const hostB = yield* open(dirB, b.environmentId, noopNegotiate, false);
      const legacyDescriptor = descriptorOf("env-legacy", "AAA-Legacy");
      const linksCtxA = yield* Layer.build(layerLinkingEnvironment(a));
      const linksCtxB = yield* Layer.build(layerLinkingEnvironment(b));
      const linksA = Context.get(linksCtxA, PeerLinks.PeerLinks);

      const serviceA = yield* BotSync.make({
        stateDir: hostA.stateDir,
        botFolder: Effect.succeedSome(hostA.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostA.context),
            Layer.succeedContext(linksCtxA),
            makeInMemoryScheduledTasks().layer,
            makeScratchFoldersLayer(scratchA, hostA.root),
            FetchHttpClient.layer,
          ),
        ),
      );

      const serviceB = yield* BotSync.make({
        stateDir: hostB.stateDir,
        botFolder: Effect.succeedSome(hostB.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostB.context),
            Layer.succeedContext(linksCtxB),
            makeInMemoryScheduledTasks().layer,
            makeScratchFoldersLayer(scratchB, hostB.root),
            FetchHttpClient.layer,
          ),
        ),
      );

      // Legacy peer serves only core descriptor/auth routes, not BotSync failover routes.
      const serverCtxLegacy = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerLegacy = yield* servePeer(legacyDescriptor, Layer.empty, Layer.empty).pipe(
        Effect.provide(serverCtxLegacy),
      );

      const serverCtxB = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerB = yield* servePeer(
        b,
        Layer.empty,
        BotSync.route.pipe(Layer.provide(Layer.succeed(BotSync.BotSync, serviceB))),
      ).pipe(Effect.provide(serverCtxB));

      const peerCDescriptor = descriptorOf("env-c", "AAA-Fresh-Eligible");
      const dirC = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const hostC = yield* open(dirC, peerCDescriptor.environmentId, noopNegotiate, false);
      const linksCtxC = yield* Layer.build(layerLinkingEnvironment(peerCDescriptor));
      const serviceC = yield* BotSync.make({
        stateDir: hostC.stateDir,
        botFolder: Effect.succeedSome(hostC.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostC.context),
            Layer.succeedContext(linksCtxC),
            makeInMemoryScheduledTasks().layer,
            makeScratchFoldersLayer(ProjectId.make("scratch-cand-c"), hostC.root),
            FetchHttpClient.layer,
          ),
        ),
      );
      const serverCtxC = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerC = yield* servePeer(
        peerCDescriptor,
        Layer.empty,
        BotSync.route.pipe(Layer.provide(Layer.succeed(BotSync.BotSync, serviceC))),
      ).pipe(Effect.provide(serverCtxC));

      yield* linkTo(linksA, peerLegacy, "full-access");
      yield* linkTo(linksA, peerC, "full-access");
      yield* linkTo(linksA, peerB, "full-access");

      // Legacy file sync policy already points at peerB (alphabetically after AAA-Fresh-Eligible).
      yield* fs.writeFileString(
        path.join(hostA.stateDir, "bot-sync.jsonc"),
        encodePolicy({
          folder: hostA.root,
          outbound: [],
          inbound: [{ environmentId: b.environmentId, sessionId: "existing-session" }],
        }),
      );

      const { candidates } = yield* serviceA.listCandidates();
      expect(candidates.map((candidate) => candidate.environmentId)).toEqual([
        b.environmentId,
        peerCDescriptor.environmentId,
        legacyDescriptor.environmentId,
      ]);
      expect(candidates[0]?.eligible).toBe(true);
      expect(candidates[1]?.eligible).toBe(true);
      expect(candidates[2]?.eligible).toBe(false);
      expect(candidates[2]?.ineligibleReason).toBe(
        "Peer needs a newer T3 Code version for automatic failover",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "skips bot thread creation when a non-deleted bot thread already exists across both push and reverse scheduled task sync",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dirA = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const dirB = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const scratchA = ProjectId.make("scratch-precreated-a");
      const scratchB = ProjectId.make("scratch-precreated-b");
      const noopNegotiate: Negotiate = () =>
        Effect.succeed({ accept: true, summary: "merged", question: "" });

      const hostA = yield* open(dirA, a.environmentId, noopNegotiate, true);
      const hostB = yield* open(dirB, b.environmentId, noopNegotiate, false);
      const storeA = Context.get(hostA.context, ProjectionStore.ProjectionStoreV2);
      const storeB = Context.get(hostB.context, ProjectionStore.ProjectionStoreV2);

      // Simulate pre-existing rejection receipts from an earlier bot-sync:create:<id> attempt
      // against bot threads created by a normal thread.create command.
      const makeStrictThreadsLayer = (
        envId: EnvironmentId,
        store: ProjectionStore.ProjectionStoreV2["Service"],
      ) => {
        const dispatches: Array<string> = [];
        const rejectedCommandId = CommandId.make(`bot-sync:create:${envId}`);
        const layer = Layer.succeed(ThreadManagement.ThreadManagementService, {
          dispatch: (command: {
            readonly type: string;
            readonly commandId: CommandId;
            readonly threadId?: ThreadId;
          }) =>
            Effect.gen(function* () {
              dispatches.push(`${command.type}:${command.commandId}`);
              if (command.commandId === rejectedCommandId) {
                return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  detail: `Thread ${botThreadId(envId)} already exists. Use a new thread id.`,
                });
              }
              if (command.type === "thread.create" && command.threadId) {
                if ((yield* store.getThreadShell(command.threadId)) !== null) {
                  return yield* new Orchestrator.OrchestratorThreadAlreadyExistsError({
                    commandId: command.commandId,
                    threadId: command.threadId,
                  });
                }
              }
              return { sequence: 1 };
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]);
        return { dispatches, layer };
      };

      const threadsA = makeStrictThreadsLayer(a.environmentId, storeA);
      const threadsB = makeStrictThreadsLayer(b.environmentId, storeB);
      const taskPushId = ScheduledTaskId.make("scheduled-task:from-a-push");
      const taskPullId = ScheduledTaskId.make("scheduled-task:from-a-pull");
      const taskReverseId = ScheduledTaskId.make("scheduled-task:from-b-reverse");

      const makeBotTask = (
        id: ScheduledTaskId,
        envId: EnvironmentId,
        projectId: ProjectId,
        title: string,
      ): ScheduledTask => ({
        id,
        title,
        prompt: `Run ${title}`,
        enabled: true,
        schedule: { type: "interval", everyMs: 300_000 },
        projectId,
        threadId: botThreadId(envId),
        threadMode: "continue",
        sendMode: "queue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        createdAt: "2026-12-20T01:00:00.000Z",
        updatedAt: "2026-12-20T01:00:00.000Z",
        nextRunAt: "2026-12-21T01:00:00.000Z",
        lastRunAt: null,
        lastRunStatus: "never",
        lastRunError: null,
        runCount: 0,
      });

      const schedulesA = makeInMemoryScheduledTasks([
        makeBotTask(taskPushId, a.environmentId, scratchA, "Primary routine"),
      ]);
      const schedulesB = makeInMemoryScheduledTasks();
      const linksCtxA = yield* Layer.build(layerLinkingEnvironment(a));
      const linksCtxB = yield* Layer.build(layerLinkingEnvironment(b));
      const linksA = Context.get(linksCtxA, PeerLinks.PeerLinks);
      const linksB = Context.get(linksCtxB, PeerLinks.PeerLinks);

      // Omit ensureThread so both peers execute the production ensureBotThread path.
      const serviceA = yield* BotSync.make({
        stateDir: hostA.stateDir,
        botFolder: Effect.succeedSome(hostA.root),
        negotiate: noopNegotiate,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostA.context),
            Layer.succeedContext(linksCtxA),
            schedulesA.layer,
            makeScratchFoldersLayer(scratchA, hostA.root),
            threadsA.layer,
            FetchHttpClient.layer,
          ),
        ),
      );

      const serviceB = yield* BotSync.make({
        stateDir: hostB.stateDir,
        botFolder: Effect.succeedSome(hostB.root),
        negotiate: noopNegotiate,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostB.context),
            Layer.succeedContext(linksCtxB),
            schedulesB.layer,
            makeScratchFoldersLayer(scratchB, hostB.root),
            threadsB.layer,
            FetchHttpClient.layer,
          ),
        ),
      );

      const serverCtxA = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerA = yield* servePeer(
        a,
        Layer.empty,
        BotSync.route.pipe(Layer.provide(Layer.succeed(BotSync.BotSync, serviceA))),
      ).pipe(Effect.provide(serverCtxA));

      const serverCtxB = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerB = yield* servePeer(
        b,
        Layer.empty,
        BotSync.route.pipe(Layer.provide(Layer.succeed(BotSync.BotSync, serviceB))),
      ).pipe(Effect.provide(serverCtxB));

      yield* linkTo(linksA, peerB, "full-access");
      yield* linkTo(linksB, peerA, "full-access");

      // Direction 1 (push apply A -> B): A pairs and pushes taskPushId to pre-created bot on B.
      const pairedA = yield* serviceA.pair({
        peerEnvironmentId: b.environmentId,
        preferredPrimaryId: a.environmentId,
      });
      expect(pairedA.lastSyncError).toBeNull();
      expect(pairedA.lastSyncAt).not.toBeNull();
      expect(schedulesB.tasks.get(taskPushId)?.title).toBe("Primary routine");
      expect(schedulesB.tasks.get(taskPushId)?.enabled).toBe(false);
      expect(threadsB.dispatches).toEqual([]);

      // Direction 2 (standby pull B <- A): B pulls taskPullId locally via applyBotScheduledTasks.
      schedulesA.tasks.set(
        taskPullId,
        makeBotTask(taskPullId, a.environmentId, scratchA, "Pulled routine"),
      );
      const pulledB = yield* serviceB.syncNow();
      expect(pulledB.lastSyncError).toBeNull();
      expect(schedulesB.tasks.get(taskPullId)?.title).toBe("Pulled routine");
      expect(schedulesB.tasks.get(taskPullId)?.enabled).toBe(false);
      expect(threadsB.dispatches).toEqual([]);

      // Direction 3 (reverse push apply B -> A after handover): B pushes taskReverseId to pre-created bot on A.
      yield* serviceA.failover({ action: "handover-to-peer" });
      schedulesB.tasks.set(
        taskReverseId,
        makeBotTask(taskReverseId, b.environmentId, scratchB, "Reverse routine"),
      );
      const reverseB = yield* serviceB.syncNow();
      expect(reverseB.lastSyncError).toBeNull();
      expect(schedulesA.tasks.get(taskReverseId)?.title).toBe("Reverse routine");
      expect(schedulesA.tasks.get(taskReverseId)?.enabled).toBe(false);
      expect(threadsA.dispatches).toEqual([]);
      expect(threadsB.dispatches).toEqual([]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "peer bot-sync route returns 401/403 only for auth failures and 500 with a reason for internal errors",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dirA = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const dirB = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const scratchA = ProjectId.make("scratch-status-a");
      const scratchB = ProjectId.make("scratch-status-b");
      const noopNegotiate: Negotiate = () =>
        Effect.succeed({ accept: true, summary: "merged", question: "" });

      const hostA = yield* open(dirA, a.environmentId, noopNegotiate, true);
      const hostB = yield* open(dirB, b.environmentId, noopNegotiate, false);
      const taskId = ScheduledTaskId.make("scheduled-task:internal-error-check");
      const schedulesA = makeInMemoryScheduledTasks([
        {
          id: taskId,
          title: "Trigger ensureThread",
          prompt: "Run routine",
          enabled: true,
          schedule: { type: "interval", everyMs: 300_000 },
          projectId: scratchA,
          threadId: botThreadId(a.environmentId),
          threadMode: "continue",
          sendMode: "queue",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2026-12-20T01:00:00.000Z",
          updatedAt: "2026-12-20T01:00:00.000Z",
          nextRunAt: "2026-12-21T01:00:00.000Z",
          lastRunAt: null,
          lastRunStatus: "never",
          lastRunError: null,
          runCount: 0,
        },
      ]);
      const schedulesB = makeInMemoryScheduledTasks();
      const linksCtxA = yield* Layer.build(layerLinkingEnvironment(a));
      const linksCtxB = yield* Layer.build(layerLinkingEnvironment(b));
      const linksA = Context.get(linksCtxA, PeerLinks.PeerLinks);

      const serviceA = yield* BotSync.make({
        stateDir: hostA.stateDir,
        botFolder: Effect.succeedSome(hostA.root),
        negotiate: noopNegotiate,
        ensureThread: Effect.void,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostA.context),
            Layer.succeedContext(linksCtxA),
            schedulesA.layer,
            makeScratchFoldersLayer(scratchA, hostA.root),
            FetchHttpClient.layer,
          ),
        ),
      );

      // Force an internal failure inside ensureThread to verify the route reports 500 + reason, not 403.
      const failingEnsureThread = Effect.fail(
        new BotSync.Refused({
          cause: new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
            commandId: CommandId.make(`bot-sync:create:${b.environmentId}`),
            commandType: "thread.create",
            detail: "Thread already exists",
          }),
        }),
      );
      const serviceB = yield* BotSync.make({
        stateDir: hostB.stateDir,
        botFolder: Effect.succeedSome(hostB.root),
        negotiate: noopNegotiate,
        ensureThread: failingEnsureThread,
        autoStartMonitor: false,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(hostB.context),
            Layer.succeedContext(linksCtxB),
            schedulesB.layer,
            makeScratchFoldersLayer(scratchB, hostB.root),
            FetchHttpClient.layer,
          ),
        ),
      );

      const serverCtxB = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const peerB = yield* servePeer(
        b,
        Layer.empty,
        BotSync.route.pipe(Layer.provide(Layer.succeed(BotSync.BotSync, serviceB))),
      ).pipe(Effect.provide(serverCtxB));

      yield* linkTo(linksA, peerB, "full-access");
      const resolvedB = yield* linksA.resolve(b.environmentId);
      const sessionOnB = (yield* peerB.linkedSessions)[0]!.sessionId;
      const httpClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));

      const applyPayload = JSON.stringify({
        type: "apply",
        from: a.environmentId,
        to: b.environmentId,
        folderId: hostB.replica.folderId,
        messages: [],
        changes: [],
        scheduledTasks: [
          {
            id: taskId,
            title: "Trigger ensureThread",
            prompt: "Run routine",
            desiredEnabled: true,
            schedule: { type: "interval", everyMs: 300_000 },
            threadMode: "continue",
            sendMode: "queue",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
            updatedAt: "2026-12-20T01:00:00.000Z",
            lastRunAt: null,
            nextRunAt: "2026-12-21T01:00:00.000Z",
            runCount: 0,
            deletedAt: null,
          },
        ],
      });

      // Missing bearer token -> 401
      const noAuthRes = yield* HttpClient.withScope(httpClient).execute(
        HttpClientRequest.post(`${peerB.url}${BOT_SYNC_ROUTE}`).pipe(
          HttpClientRequest.bodyText(applyPayload, "application/json"),
        ),
      );
      expect(noAuthRes.status).toBe(401);
      expect(yield* noAuthRes.json).toEqual({ error: "unauthorized" });

      // Browser Origin header -> 403
      const originRes = yield* HttpClient.withScope(httpClient).execute(
        HttpClientRequest.post(`${peerB.url}${BOT_SYNC_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${resolvedB.token}`,
            origin: "https://evil.example",
          }),
          HttpClientRequest.bodyText(applyPayload, "application/json"),
        ),
      );
      expect(originRes.status).toBe(403);
      expect(yield* originRes.json).toEqual({ error: "origin not allowed" });

      // Authenticated peer link not approved in bot-sync.jsonc -> 403
      const unapprovedRes = yield* HttpClient.withScope(httpClient).execute(
        HttpClientRequest.post(`${peerB.url}${BOT_SYNC_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${resolvedB.token}` }),
          HttpClientRequest.bodyText(applyPayload, "application/json"),
        ),
      );
      expect(unapprovedRes.status).toBe(403);
      expect(yield* unapprovedRes.json).toEqual({ error: "peer session not approved" });

      // Approve the peer link on both sides; internal apply error must return 500 + reason, not 403.
      yield* fs.writeFileString(
        path.join(hostB.stateDir, "bot-sync.jsonc"),
        encodePolicy({
          folder: hostB.root,
          outbound: [],
          inbound: [{ environmentId: a.environmentId, sessionId: sessionOnB }],
          preferredPrimary: a.environmentId,
        }),
      );
      yield* fs.writeFileString(
        path.join(hostA.stateDir, "bot-sync.jsonc"),
        encodePolicy({
          folder: hostA.root,
          outbound: [b.environmentId],
          inbound: [],
          preferredPrimary: a.environmentId,
        }),
      );

      const internalErrRes = yield* HttpClient.withScope(httpClient).execute(
        HttpClientRequest.post(`${peerB.url}${BOT_SYNC_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${resolvedB.token}` }),
          HttpClientRequest.bodyText(applyPayload, "application/json"),
        ),
      );
      expect(internalErrRes.status).toBe(500);
      expect(yield* internalErrRes.json).toEqual({
        error: "OrchestratorCommandPreviouslyRejectedError",
      });

      // Sender surfaces HTTP 500 + reason in lastSyncError rather than a misleading HTTP 403.
      const statusAfterSync = yield* serviceA.syncNow();
      expect(statusAfterSync.lastSyncError).toBe(
        "HTTP 500: OrchestratorCommandPreviouslyRejectedError",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
