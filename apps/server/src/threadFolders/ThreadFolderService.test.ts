import { assert, it } from "@effect/vitest";
import {
  EventId,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ThreadFolder,
  ThreadFolderId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as TestClock from "effect/testing/TestClock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { liveThreadShell, idleThreadProjection } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadFolderAutoFileReactor from "./ThreadFolderAutoFileReactor.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ThreadFolderService from "./ThreadFolderService.ts";
import { ensureThreadFolderSchema } from "./threadFolderSchema.ts";

const live = ThreadId.make("thread:live");
const other = ThreadId.make("thread:other");
const archived = ThreadId.make("thread:archived");
const subagent = ThreadId.make("thread:subagent");
const deleted = ThreadId.make("thread:deleted");
const reviews = ThreadFolderId.make("folder:reviews");
const fixes = ThreadFolderId.make("folder:fixes");
const web = ThreadFolderId.make("folder:web");
const decodeFolder = Schema.decodeEffect(ThreadFolder);

// Shells take their title and settled flag from the seeded row, so a test can change them with SQL.
const projectionLayer = Layer.unwrap(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const titled = (shell: OrchestrationV2ThreadShell) =>
      sql<{ readonly title: string; readonly payload_json: string }>`
        SELECT title, payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${shell.id}
      `.pipe(
        Effect.orDie,
        Effect.map((rows) => ({
          ...onBranch(shell),
          title: rows[0]?.title ?? shell.title,
          settledOverride: rows[0]?.payload_json === "settled" ? ("settled" as const) : null,
        })),
      );
    return Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getShellSnapshot: () =>
        sql<{ readonly thread_id: ThreadId }>`
          SELECT thread_id FROM orchestration_v2_projection_threads WHERE project_id = 'project:bulk'
        `.pipe(
          Effect.orDie,
          Effect.flatMap((bulk) =>
            Effect.forEach(
              [
                liveThreadShell(live),
                liveThreadShell(other),
                {
                  ...liveThreadShell(subagent),
                  lineage: {
                    rootThreadId: live,
                    parentThreadId: live,
                    relationshipToParent: "subagent" as const,
                  },
                },
                ...bulk.map((row) => liveThreadShell(row.thread_id)),
              ],
              titled,
            ),
          ),
          Effect.map((threads) => ({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads,
            archivedThreads: [],
          })),
        ),
      getThreadShell: (threadId) =>
        Effect.succeed<OrchestrationV2ThreadShell | null>(
          threadId === deleted
            ? { ...liveThreadShell(threadId), deletedAt: liveThreadShell(threadId).createdAt }
            : threadId === archived
              ? { ...liveThreadShell(threadId), archivedAt: liveThreadShell(threadId).createdAt }
              : threadId === subagent
                ? {
                    ...liveThreadShell(threadId),
                    lineage: {
                      rootThreadId: live,
                      parentThreadId: live,
                      relationshipToParent: "subagent",
                    },
                  }
                : threadId === live || threadId === other
                  ? liveThreadShell(threadId)
                  : null,
        ).pipe(Effect.flatMap((shell) => (shell === null ? Effect.succeed(null) : titled(shell)))),
    });
  }),
);

const project = liveThreadShell(live).projectId;
const onBranch = (shell: OrchestrationV2ThreadShell) =>
  shell.id === live || shell.id === other ? { ...shell, branch: "feature/login" } : shell;
// Echoes the samples it was given so tests can assert on them.
const suggestionLayer = Layer.mergeAll(
  Layer.mock(ProjectStore.ProjectStoreV2)({
    listShells: () => Effect.succeed([{ id: project, title: "Web" } as OrchestrationProjectShell]),
  }),
  ServerSettings.layerTest(),
  Layer.mock(ServerConfig.ServerConfig)({ cwd: "/srv" } as never),
  Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return Layer.mock(TextGeneration.TextGeneration)({
        // A folder named "Racing" is renamed while the model runs.
        classifyThreadFolder: (input) =>
          (input.folderName === "Racing"
            ? sql`UPDATE thread_folders SET name = 'Renamed'`.pipe(Effect.orDie)
            : input.folderName === "Switching"
              ? sql`
                  UPDATE thread_folders
                  SET rule_json = '{"branches":["*"]}', rule_set_at = '2027-01-01T00:00:00.000Z'
                `.pipe(Effect.orDie)
              : Effect.void
          ).pipe(
            Effect.as({
              // "Web" names the threads' project, so they must be filed without the model.
              threadIds:
                input.folderName === "Web"
                  ? []
                  : [
                      ...input.threads.map((thread) => thread.id),
                      ...input.examples.map((title) => `example:${title}`),
                      "thread:invalid",
                    ],
            }),
          ),
      });
    }),
  ),
);

const layer = ThreadFolderService.layer.pipe(
  Layer.provide(Layer.mergeAll(projectionLayer, suggestionLayer, NodeServices.layer)),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const seedThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [threadId, deletedAt] of [
    [live, null],
    [other, null],
    [archived, null],
    [subagent, null],
    [deleted, "2026-01-02T00:00:00.000Z"],
  ] as const) {
    yield* sql`
      INSERT OR IGNORE INTO orchestration_v2_projection_threads ${sql.insert({
        thread_id: threadId,
        project_id: "project:test",
        title: threadId,
        default_provider: "codex",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        deleted_at: deletedAt,
        payload_json: "{}",
      })}
    `;
  }
});

it.layer(layer)("ThreadFolderService", (it) => {
  it.effect("files threads, moves them between folders, and unfiles them on delete", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const folders = yield* ThreadFolderService.ThreadFolderService;
      yield* folders.mutate({
        type: "folder.create",
        folderId: reviews,
        name: "Reviews",
        icon: { kind: "lucide", name: "eye", color: "violet" },
        threadIds: [live, other],
      });
      yield* folders.mutate({ type: "folder.create", folderId: fixes, name: "Fixes" });
      yield* folders.mutate({ type: "folder.reorder", folderId: reviews, beforeFolderId: fixes });
      yield* folders.mutate({
        type: "folder.move",
        threadIds: [other],
        folderId: fixes,
      });
      const moved = yield* folders.mutate({
        type: "folder.create",
        folderId: reviews,
        name: "Reviews",
        threadIds: [live, other, deleted],
      });
      assert.deepStrictEqual(
        moved.folders.map((folder) => [folder.id, folder.threadIds]),
        [
          [reviews, [live]],
          [fixes, [other]],
        ],
      );
      assert.deepStrictEqual(moved.folders[0]?.icon, {
        kind: "lucide",
        name: "eye",
        color: "violet",
      });

      const renamed = yield* folders.mutate({
        type: "folder.update",
        folderId: fixes,
        name: "Bug fixes",
        icon: null,
      });
      assert.deepStrictEqual(
        renamed.folders.map((folder) => [folder.name, folder.icon]),
        [
          ["Reviews", { kind: "lucide", name: "eye", color: "violet" }],
          ["Bug fixes", null],
        ],
      );

      const pinned = yield* folders.mutate({
        type: "folder.update",
        folderId: fixes,
        pinned: true,
      });
      const pinnedAt = pinned.folders.find((folder) => folder.id === fixes)?.pinnedAt;
      assert.isString(pinnedAt);
      // Pinning again keeps the first pin time; unpinning clears it.
      const repinned = yield* folders.mutate({
        type: "folder.update",
        folderId: fixes,
        pinned: true,
      });
      assert.strictEqual(
        repinned.folders.find((folder) => folder.id === fixes)?.pinnedAt,
        pinnedAt,
      );
      const unpinned = yield* folders.mutate({
        type: "folder.update",
        folderId: fixes,
        pinned: false,
      });
      assert.isNull(unpinned.folders.find((folder) => folder.id === fixes)?.pinnedAt);

      const unfiled = yield* folders.mutate({
        type: "folder.move",
        threadIds: [live],
        folderId: null,
      });
      assert.deepStrictEqual(unfiled.folders[0]?.threadIds, []);

      const afterDelete = yield* folders.mutate({ type: "folder.delete", folderId: fixes });
      assert.deepStrictEqual(
        afterDelete.folders.map((folder) => folder.id),
        [reviews],
      );
      const refiled = yield* folders.mutate({
        type: "folder.move",
        threadIds: [other],
        folderId: reviews,
      });
      assert.deepStrictEqual(refiled.folders[0]?.threadIds, [other]);
    }),
  );

  it.effect("rejects missing folders and deleted or unknown threads without partial writes", () =>
    Effect.gen(function* () {
      const folders = yield* ThreadFolderService.ThreadFolderService;
      const before = yield* folders.list();
      const missingFolder = yield* folders
        .mutate({ type: "folder.move", threadIds: [live], folderId: ThreadFolderId.make("gone") })
        .pipe(Effect.flip);
      assert.match(missingFolder.message, /does not exist/);
      const deletedThread = yield* folders
        .mutate({
          type: "folder.create",
          folderId: ThreadFolderId.make("folder:partial"),
          name: "Partial",
          threadIds: [live, deleted],
        })
        .pipe(Effect.flip);
      assert.match(deletedThread.message, /does not exist/);
      const unknownUpdate = yield* folders
        .mutate({ type: "folder.update", folderId: ThreadFolderId.make("gone"), name: "x" })
        .pipe(Effect.flip);
      assert.match(unknownUpdate.message, /does not exist/);
      assert.deepStrictEqual(yield* folders.list(), before);
    }),
  );

  it.effect("re-emits the folder list to subscribers after each change", () =>
    Effect.gen(function* () {
      const folders = yield* ThreadFolderService.ThreadFolderService;
      const subscribed = yield* Deferred.make<void>();
      const fiber = yield* folders.subscribeList().pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      yield* folders.mutate({
        type: "folder.create",
        folderId: ThreadFolderId.make("folder:stream"),
        name: "Stream",
      });
      const emitted = Array.from(yield* Fiber.join(fiber));
      assert.isTrue(emitted[1]?.folders.some((folder) => folder.id === "folder:stream") ?? false);
    }),
  );
});

it.effect("orders folders and validates, defaults, and clears rules", () =>
  Effect.gen(function* () {
    const folders = yield* ThreadFolderService.ThreadFolderService;
    yield* folders.mutate({
      type: "folder.create",
      folderId: reviews,
      name: "Reviews",
      rule: { branches: ["main"] },
    });
    const created = yield* folders.mutate({
      type: "folder.create",
      folderId: fixes,
      name: "Fixes",
    });
    assert.deepStrictEqual(
      created.folders.map((f) => f.id),
      [fixes, reviews],
    );
    assert.isFalse(created.folders[1]!.autoFile);
    assert.isNotNull(created.folders[1]!.ruleSetAt);
    const reordered = yield* folders.mutate({
      type: "folder.reorder",
      folderId: reviews,
      beforeFolderId: fixes,
    });
    assert.deepStrictEqual(
      reordered.folders.map((f) => f.id),
      [reviews, fixes],
    );
    const repeated = yield* folders.mutate({
      type: "folder.reorder",
      folderId: reviews,
      beforeFolderId: fixes,
    });
    assert.deepStrictEqual(repeated, reordered);
    const ended = yield* folders.mutate({
      type: "folder.reorder",
      folderId: reviews,
      beforeFolderId: null,
    });
    assert.deepStrictEqual(
      ended.folders.map((f) => f.id),
      [fixes, reviews],
    );
    for (const mutation of [
      {
        type: "folder.create",
        folderId: ThreadFolderId.make("invalid-rule"),
        name: "Invalid",
        rule: {},
      },
      {
        type: "folder.create",
        folderId: ThreadFolderId.make("invalid-auto"),
        name: "Invalid",
        autoFile: true,
      },
      { type: "folder.update", folderId: fixes, rule: {} },
      { type: "folder.update", folderId: fixes, autoFile: true },
      { type: "folder.reorder", folderId: fixes, beforeFolderId: ThreadFolderId.make("missing") },
    ] as const) {
      const error = yield* folders.mutate(mutation).pipe(Effect.flip);
      assert.isUndefined(error.cause);
    }
    yield* folders.mutate({ type: "folder.update", folderId: reviews, autoFile: false });
    assert.isFalse((yield* folders.list()).folders[1]!.autoFile);
    yield* folders.mutate({ type: "folder.update", folderId: reviews, autoFile: true });
    assert.isTrue((yield* folders.list()).folders[1]!.autoFile);
    const cleared = yield* folders.mutate({ type: "folder.update", folderId: reviews, rule: null });
    assert.deepStrictEqual(
      [cleared.folders[1]!.rule, cleared.folders[1]!.autoFile, cleared.folders[1]!.ruleSetAt],
      [null, false, null],
    );
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE thread_folders SET rule_json = 'invalid' WHERE folder_id = ${reviews}`;
    assert.isNull((yield* folders.list()).folders[1]!.rule);
  }).pipe(Effect.provide(layer)),
);

const autoFileEvents = ["thread.created", "thread.provider-switched"] as const;
it.effect.each(autoFileEvents)("auto-files on %s", (eventType) =>
  Effect.gen(function* () {
    yield* seedThreads;
    const folders = yield* ThreadFolderService.ThreadFolderService;
    yield* TestClock.setTime(DateTime.toEpochMillis(liveThreadShell(live).createdAt) - 1);
    yield* folders.mutate({
      type: "folder.create",
      folderId: reviews,
      name: "Reviews",
      rule: { titleKeywords: ["thread"] },
      autoFile: true,
    });
    yield* folders.mutate({
      type: "folder.create",
      folderId: fixes,
      name: "Fixes",
      rule: { titleKeywords: ["thread"] },
      autoFile: true,
    });
    assert.deepStrictEqual((yield* folders.list()).folders[0]!.rule, {
      titleKeywords: ["thread"],
    });
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const processed = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      yield* Queue.offer(events, {
        type: eventType,
        id: EventId.make("event:folder-created"),
        threadId: live,
        occurredAt: liveThreadShell(live).createdAt,
        payload: idleThreadProjection(liveThreadShell(live)).thread,
      });
      yield* Deferred.await(processed);
    }).pipe(
      Effect.provide(
        ThreadFolderAutoFileReactor.layer.pipe(
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events).pipe(
                Stream.take(1),
                Stream.ensuring(Deferred.succeed(processed, undefined)),
              ),
            }),
          ),
        ),
      ),
    );
    assert.deepStrictEqual(
      (yield* folders.list()).folders.map((f) => f.threadIds),
      [[live], []],
    );
    yield* folders.mutate({ type: "folder.move", threadIds: [live], folderId: null });
    yield* folders.autoFile(live);
    assert.deepStrictEqual(
      (yield* folders.list()).folders.map((f) => f.threadIds),
      [[], []],
    );
    yield* folders.autoFile(archived);
    yield* folders.autoFile(subagent);
    yield* folders.autoFile(deleted);
    yield* TestClock.setTime(DateTime.toEpochMillis(liveThreadShell(live).createdAt) + 1);
    yield* folders.mutate({
      type: "folder.update",
      folderId: fixes,
      rule: { titleKeywords: ["thread"] },
      autoFile: true,
    });
    yield* folders.mutate({ type: "folder.update", folderId: reviews, rule: null });
    yield* folders.autoFile(other);
    yield* folders.autoFile(deleted);
    assert.deepStrictEqual(
      (yield* folders.list()).folders.map((f) => f.threadIds),
      [[], []],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("applies a folder rule to existing unfiled threads", () =>
  Effect.gen(function* () {
    yield* seedThreads;
    const folders = yield* ThreadFolderService.ThreadFolderService;
    yield* folders.mutate({
      type: "folder.create",
      folderId: fixes,
      name: "Fixes",
      threadIds: [live],
    });
    yield* folders.mutate({
      type: "folder.create",
      folderId: reviews,
      name: "Reviews",
      rule: { titleKeywords: ["thread"] },
      autoFile: true,
    });
    const applied = yield* folders.mutate({ type: "folder.applyRule", folderId: reviews });
    assert.deepStrictEqual(
      applied.folders.map((f) => [f.id, f.threadIds]),
      [
        [reviews, [other]],
        [fixes, [live]],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "collects the branch a folder is named for, and adds related threads without a rule",
  () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const folders = yield* ThreadFolderService.ThreadFolderService;
      yield* folders.mutate({
        type: "folder.create",
        folderId: fixes,
        name: "Fixes",
        threadIds: [live],
      });
      assert.deepStrictEqual((yield* folders.list()).folders[0]!.icon, {
        kind: "lucide",
        name: "bug",
        color: "red",
      });
      assert.isNull((yield* folders.list()).folders[0]!.rule);
      yield* folders.mutate(
        { type: "folder.update", folderId: fixes, name: "Login" },
        { inferRules: false },
      );
      yield* folders.mutate({
        type: "folder.update",
        folderId: fixes,
        name: "Login",
        autoFile: false,
      });
      assert.isNull((yield* folders.list()).folders[0]!.rule);
      yield* folders.mutate({ type: "folder.update", folderId: fixes, name: "Login" });
      const named = (yield* folders.list()).folders[0]!;
      assert.deepStrictEqual(
        [named.rule, named.autoFile, named.icon],
        [{ branches: ["feature/login"] }, true, { kind: "lucide", name: "folder", color: "gray" }],
      );
      yield* folders.mutate({ type: "folder.update", folderId: fixes, autoFile: false });
      const added = yield* folders.mutate({ type: "folder.applyRule", folderId: fixes });
      assert.deepStrictEqual(added.folders[0]!.threadIds, [live, other]);
      assert.isFalse(added.folders[0]!.autoFile);
      yield* folders.mutate({ type: "folder.create", folderId: reviews, name: "Reviews" });
      yield* folders.mutate({ type: "folder.move", threadIds: [other], folderId: reviews });
      assert.isNull((yield* folders.list()).folders[0]!.rule);
      yield* folders.mutate({ type: "folder.move", threadIds: [live], folderId: null });
      const smart = yield* folders.mutate({ type: "folder.applyRule", folderId: reviews });
      assert.deepStrictEqual(smart.folders[0]!.threadIds, [other, live]);
      yield* folders.mutate({ type: "folder.move", threadIds: [live, other], folderId: null });
      yield* folders.mutate({ type: "folder.create", folderId: web, name: "Web" });
      const byName = yield* folders.mutate({ type: "folder.applyRule", folderId: web });
      assert.deepStrictEqual(byName.folders[0]!.threadIds, [live, other]);
    }).pipe(Effect.provide(layer)),
);

it.effect("re-files an auto-filed thread when it stops matching, never a hand-moved one", () =>
  Effect.gen(function* () {
    yield* seedThreads;
    const sql = yield* SqlClient.SqlClient;
    const folders = yield* ThreadFolderService.ThreadFolderService;
    const rename = (threadId: ThreadId, title: string) =>
      sql`UPDATE orchestration_v2_projection_threads SET title = ${title} WHERE thread_id = ${threadId}`;
    const members = Effect.map(folders.list(), (result) => result.folders.map((f) => f.threadIds));
    yield* TestClock.setTime(DateTime.toEpochMillis(liveThreadShell(live).createdAt) - 1);
    yield* folders.mutate({
      type: "folder.create",
      folderId: reviews,
      name: "Reviews",
      rule: { titleKeywords: ["review"] },
      autoFile: true,
    });
    yield* folders.mutate({
      type: "folder.create",
      folderId: fixes,
      name: "Fixes",
      rule: { titleKeywords: ["fix"] },
      autoFile: true,
    });
    yield* rename(live, "Preview the review");
    yield* rename(other, "Review docs");
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = 'settled' WHERE thread_id = ${live}`;
    yield* folders.autoFile(live);
    assert.deepStrictEqual(yield* members, [[], []]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${live}`;
    yield* folders.autoFile(live);
    yield* folders.mutate({ type: "folder.move", threadIds: [other], folderId: reviews });
    assert.deepStrictEqual(yield* members, [[], [live, other]]);
    yield* rename(live, "Fix the preview");
    yield* rename(other, "Docs");
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = 'settled' WHERE thread_id = ${live}`;
    yield* folders.autoFile(live);
    assert.deepStrictEqual(yield* members, [[], [live, other]]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${live}`;
    yield* folders.autoFile(live);
    yield* folders.autoFile(other);
    assert.deepStrictEqual(yield* members, [[live], [other]]);
    yield* rename(live, "Docs");
    yield* folders.autoFile(live);
    assert.deepStrictEqual(yield* members, [[], [other]]);
    const docs = ThreadFolderId.make("folder:docs");
    yield* TestClock.setTime(DateTime.toEpochMillis(liveThreadShell(live).createdAt) + 1);
    yield* folders.mutate({
      type: "folder.create",
      folderId: docs,
      name: "Docs",
      rule: { titleKeywords: ["docs"] },
      autoFile: true,
    });
    yield* folders.mutate({ type: "folder.applyRule", folderId: docs });
    assert.deepStrictEqual(yield* members, [[live], [], [other]]);
    yield* rename(live, "Misc");
    yield* folders.autoFile(live);
    assert.deepStrictEqual(yield* members, [[], [], [other]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("files validated title picks and batches only eligible smart threads", () =>
  Effect.gen(function* () {
    yield* seedThreads;
    const folders = yield* ThreadFolderService.ThreadFolderService;
    yield* TestClock.setTime(DateTime.toEpochMillis(liveThreadShell(live).createdAt) - 1);
    yield* folders.mutate({
      type: "folder.create",
      folderId: reviews,
      name: "Reviews",
      rule: { smart: true },
      autoFile: true,
    });
    assert.deepStrictEqual(yield* folders.smartCandidates(live), [
      { id: reviews, name: "Reviews", examples: [] },
    ]);
    assert.deepStrictEqual(yield* folders.smartCandidates(subagent), []);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = 'settled' WHERE thread_id = ${live}`;
    yield* folders.applySmartPick(live, reviews);
    assert.deepStrictEqual((yield* folders.list()).folders[0]!.threadIds, []);
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${live}`;
    yield* folders.applySmartPick(live, "folder:invalid");
    assert.deepStrictEqual((yield* folders.list()).folders[0]!.threadIds, []);
    yield* folders.mutate({
      type: "folder.update",
      folderId: reviews,
      rule: { smart: true, titleKeywords: ["billing"] },
    });
    assert.deepStrictEqual(yield* folders.smartCandidates(live), []);
    yield* folders.applySmartPick(live, reviews);
    assert.deepStrictEqual((yield* folders.list()).folders[0]!.threadIds, []);
    yield* folders.mutate({ type: "folder.update", folderId: reviews, rule: { smart: true } });
    yield* folders.applySmartPick(live, reviews);
    assert.deepStrictEqual((yield* folders.list()).folders[0]!.threadIds, [live]);
    assert.deepStrictEqual(yield* folders.smartCandidates(live), []);
    yield* folders.autoFile(live);
    assert.deepStrictEqual((yield* folders.list()).folders[0]!.threadIds, [live]);
    yield* folders.mutate({ type: "folder.move", threadIds: [other], folderId: null });
    assert.deepStrictEqual(yield* folders.smartCandidates(other), []);
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = 'settled' WHERE thread_id = ${other}`;
    yield* folders.mutate({ type: "folder.applyRule", folderId: reviews });
    assert.deepStrictEqual((yield* folders.list()).folders[0]!.threadIds, [live]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${other}`;
    yield* folders.mutate({ type: "folder.applyRule", folderId: reviews });
    assert.deepStrictEqual((yield* folders.list()).folders[0]!.threadIds, [live, other]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET title = 'Review PR 12' WHERE thread_id = ${live}`;
    yield* folders.mutate({ type: "folder.move", threadIds: [live], folderId: reviews });
    yield* folders.mutate({ type: "folder.move", threadIds: [other], folderId: null });
    yield* sql`DELETE FROM thread_folder_explicit_moves WHERE thread_id = ${other}`;
    assert.deepStrictEqual(yield* folders.smartCandidates(other), [
      { id: reviews, name: "Reviews", examples: ["Review PR 12"] },
    ]);
    for (let index = 0; index < 100; index++) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: `thread:bulk-${index}`,
          project_id: "project:bulk",
          title: "Bulk",
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          payload_json: "{}",
        })}
      `;
    }
    yield* folders.mutate({ type: "folder.applyRule", folderId: reviews });
    assert.strictEqual((yield* folders.list()).folders[0]!.threadIds.length, 102);
    yield* folders.mutate({ type: "folder.update", folderId: reviews, name: "Racing" });
    yield* folders.mutate({ type: "folder.move", threadIds: [other], folderId: null });
    yield* sql`DELETE FROM thread_folder_explicit_moves WHERE thread_id = ${other}`;
    const stale = yield* folders
      .mutate({ type: "folder.applyRule", folderId: reviews })
      .pipe(Effect.flip);
    assert.match(stale.message, /changed while threads were sorted/);
    assert.notInclude((yield* folders.list()).folders[0]!.threadIds, other);
    yield* folders.mutate({ type: "folder.update", folderId: reviews, name: "Switching" });
    const switched = yield* folders
      .mutate({ type: "folder.applyRule", folderId: reviews })
      .pipe(Effect.flip);
    assert.match(switched.message, /changed while threads were sorted/);
    assert.notInclude((yield* folders.list()).folders[0]!.threadIds, other);
  }).pipe(Effect.provide(layer)),
);

it.effect("nests folders two levels deep at most and orders them among siblings", () =>
  Effect.gen(function* () {
    const folders = yield* ThreadFolderService.ThreadFolderService;
    const docs = ThreadFolderId.make("folder:docs");
    const third = ThreadFolderId.make("folder:third");
    const shape = Effect.map(folders.list(), (result) =>
      result.folders.map((folder) => [folder.id, folder.parentFolderId]),
    );
    yield* folders.mutate({ type: "folder.create", folderId: reviews, name: "Reviews" });
    yield* folders.mutate({ type: "folder.create", folderId: web, name: "Web" });
    yield* folders.mutate({
      type: "folder.create",
      folderId: fixes,
      name: "Fixes",
      parentFolderId: web,
    });
    assert.deepStrictEqual(yield* shape, [
      [fixes, web],
      [web, null],
      [reviews, null],
    ]);
    for (const [mutation, message] of [
      [
        { type: "folder.create", folderId: third, name: "Third", parentFolderId: fixes },
        /two levels/,
      ],
      [{ type: "folder.nest", folderId: reviews, parentFolderId: fixes }, /two levels/],
      [{ type: "folder.nest", folderId: web, parentFolderId: reviews }, /has subfolders/],
      [{ type: "folder.nest", folderId: reviews, parentFolderId: reviews }, /itself/],
      [
        { type: "folder.nest", folderId: reviews, parentFolderId: ThreadFolderId.make("gone") },
        /does not exist/,
      ],
    ] as const) {
      const error = yield* folders.mutate(mutation).pipe(Effect.flip);
      assert.match(error.message, message);
      assert.isUndefined(error.cause);
    }
    // A folder moved in lands last among its new siblings.
    yield* folders.mutate({ type: "folder.nest", folderId: reviews, parentFolderId: web });
    assert.deepStrictEqual(yield* shape, [
      [fixes, web],
      [reviews, web],
      [web, null],
    ]);
    const reordered = yield* folders.mutate({
      type: "folder.reorder",
      folderId: reviews,
      beforeFolderId: fixes,
    });
    assert.deepStrictEqual(
      reordered.folders.filter((folder) => folder.parentFolderId === web).map((f) => f.id),
      [reviews, fixes],
    );
    // Moved out, it sits right below the folder it left.
    yield* folders.mutate({ type: "folder.create", folderId: docs, name: "Docs" });
    yield* folders.mutate({ type: "folder.nest", folderId: reviews, parentFolderId: null });
    const topLevel = (yield* folders.list()).folders.filter(
      (folder) => folder.parentFolderId === null,
    );
    assert.deepStrictEqual(
      topLevel.map((folder) => folder.id),
      [docs, web, reviews],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("deleting a folder moves its subfolders to the top level with their threads", () =>
  Effect.gen(function* () {
    yield* seedThreads;
    const folders = yield* ThreadFolderService.ThreadFolderService;
    const docs = ThreadFolderId.make("folder:docs");
    const first = ThreadFolderId.make("folder:first");
    yield* folders.mutate({ type: "folder.create", folderId: docs, name: "Docs" });
    yield* folders.mutate({ type: "folder.create", folderId: web, name: "Web", threadIds: [live] });
    yield* folders.mutate({
      type: "folder.create",
      folderId: fixes,
      name: "Fixes",
      parentFolderId: web,
      threadIds: [other],
    });
    yield* folders.mutate({
      type: "folder.create",
      folderId: reviews,
      name: "Reviews",
      parentFolderId: web,
    });
    yield* folders.mutate({ type: "folder.create", folderId: first, name: "First" });
    // Stored order is now Reviews, Fixes, First, Web, Docs.
    yield* folders.mutate({ type: "folder.reorder", folderId: first, beforeFolderId: web });
    const deleted = yield* folders.mutate({ type: "folder.delete", folderId: web });
    // The subfolders take the deleted folder's place, in their order; its own thread leaves.
    assert.deepStrictEqual(
      deleted.folders.map((folder) => [folder.id, folder.parentFolderId, folder.threadIds]),
      [
        [first, null, []],
        [reviews, null, []],
        [fixes, null, [other]],
        [docs, null, []],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("auto-files into the matching subfolder and names smart subfolders by path", () =>
  Effect.gen(function* () {
    yield* seedThreads;
    const folders = yield* ThreadFolderService.ThreadFolderService;
    yield* TestClock.setTime(DateTime.toEpochMillis(liveThreadShell(live).createdAt) - 1);
    yield* folders.mutate({
      type: "folder.create",
      folderId: web,
      name: "Web",
      rule: { titleKeywords: ["thread"] },
      autoFile: true,
    });
    yield* folders.mutate({
      type: "folder.create",
      folderId: fixes,
      name: "Fixes",
      parentFolderId: web,
      rule: { titleKeywords: ["thread:live"] },
      autoFile: true,
    });
    // The parent comes first in folder order, yet the closer subfolder wins.
    yield* folders.mutate({ type: "folder.reorder", folderId: web, beforeFolderId: fixes });
    yield* folders.autoFile(live);
    yield* folders.autoFile(other);
    assert.deepStrictEqual(
      (yield* folders.list()).folders.map((folder) => [folder.id, folder.threadIds]),
      [
        [web, [other]],
        [fixes, [live]],
      ],
    );
    // Filed into the parent, it moves down once the subfolder's rule matches it too.
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE orchestration_v2_projection_threads SET title = ${"thread:live too"} WHERE thread_id = ${other}`;
    yield* folders.autoFile(other);
    assert.deepStrictEqual(
      (yield* folders.list()).folders.map((folder) => [folder.id, folder.threadIds]),
      [
        [web, []],
        [fixes, [live, other]],
      ],
    );
    yield* folders.mutate({
      type: "folder.create",
      folderId: reviews,
      name: "Reviews",
      parentFolderId: web,
      rule: { smart: true },
      autoFile: true,
    });
    yield* folders.mutate({ type: "folder.move", threadIds: [other], folderId: null });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM thread_folder_explicit_moves WHERE thread_id = ${other}`;
    assert.deepStrictEqual(yield* folders.smartCandidates(other), [
      { id: reviews, name: "Web / Reviews", examples: [] },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads folders saved before subfolders as top level", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE thread_folder_members`;
    yield* sql`DROP TABLE thread_folders`;
    yield* sql`
      CREATE TABLE thread_folders (
        folder_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sort_key INTEGER NOT NULL DEFAULT 0,
        rule_json TEXT,
        auto_file INTEGER NOT NULL DEFAULT 0,
        rule_set_at TEXT,
        pinned_at TEXT
      )
    `;
    yield* sql`
      INSERT INTO thread_folders (folder_id, name, created_at, updated_at)
      VALUES (${reviews}, 'Reviews', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `;
    yield* ensureThreadFolderSchema;
    const folders = yield* ThreadFolderService.ThreadFolderService;
    assert.deepStrictEqual(
      (yield* folders.list()).folders.map((folder) => [folder.id, folder.parentFolderId]),
      [[reviews, null]],
    );
    // A client reading an older server's list sees top-level folders too.
    const { parentFolderId: _parentFolderId, ...older } = (yield* folders.list()).folders[0]!;
    assert.isNull((yield* decodeFolder(older)).parentFolderId);
  }).pipe(Effect.provide(layer)),
);

it.effect("binds a folder to an existing directory and unbinds it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-folder-root-" });
    const file = path.join(directory, "notes.txt");
    yield* fileSystem.writeFileString(file, "not a directory");
    const folders = yield* ThreadFolderService.ThreadFolderService;
    const rootOf = (folderId: ThreadFolderId) =>
      folders
        .list()
        .pipe(
          Effect.map(
            (result) => result.folders.find((folder) => folder.id === folderId)?.workspaceRoot,
          ),
        );

    // A trailing separator is dropped, so the root matches the project's workspace root.
    yield* folders.mutate({
      type: "folder.create",
      folderId: web,
      name: "Web",
      workspaceRoot: `${directory}${path.sep}`,
    });
    assert.strictEqual(yield* rootOf(web), directory);
    yield* folders.mutate({ type: "folder.create", folderId: fixes, name: "Fixes" });
    assert.strictEqual(yield* rootOf(fixes), null);

    const relative = yield* folders
      .mutate({ type: "folder.update", folderId: fixes, workspaceRoot: "code/web" })
      .pipe(Effect.flip);
    assert.match(relative.message, /absolute path/);
    const missing = yield* folders
      .mutate({
        type: "folder.update",
        folderId: fixes,
        workspaceRoot: path.join(directory, "missing"),
      })
      .pipe(Effect.flip);
    assert.match(missing.message, /does not exist/);
    const notDirectory = yield* folders
      .mutate({ type: "folder.update", folderId: fixes, workspaceRoot: file })
      .pipe(Effect.flip);
    assert.match(notDirectory.message, /not a directory/);
    // A rejected directory leaves the folder as it was.
    assert.strictEqual(yield* rootOf(fixes), null);

    // Other edits keep the binding; null clears it.
    yield* folders.mutate({ type: "folder.update", folderId: web, name: "Website" });
    assert.strictEqual(yield* rootOf(web), directory);
    yield* folders.mutate({ type: "folder.update", folderId: web, workspaceRoot: null });
    assert.strictEqual(yield* rootOf(web), null);
  }).pipe(Effect.provide(Layer.merge(layer, NodeServices.layer))),
);
