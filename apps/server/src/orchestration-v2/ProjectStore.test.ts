import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";

it.layer(ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))(
  "ProjectStoreV2",
  (it) => {
    it.effect("keeps pin and archive times and tracked folders across later updates", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectId = ProjectId.make("project-organized");
        const at = "2026-03-24T00:00:00.000Z";
        const event = { aggregateKind: "project", aggregateId: projectId, occurredAt: at } as const;
        const meta = { commandId: null, causationEventId: null, correlationId: null, metadata: {} };
        const trackedFolders = [{ path: "/tmp/project-shared", name: "Shared" }];
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 1,
          eventId: EventId.make("event-organized-created"),
          type: "project.created",
          payload: {
            projectId,
            title: "Organized",
            workspaceRoot: "/tmp/project-organized",
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 2,
          eventId: EventId.make("event-organized-pinned"),
          type: "project.meta-updated",
          payload: { projectId, pinnedAt: at, archivedAt: at, trackedFolders, updatedAt: at },
        });
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 3,
          eventId: EventId.make("event-organized-renamed"),
          type: "project.meta-updated",
          payload: { projectId, title: "Renamed", updatedAt: at },
        });
        const project = Option.getOrNull(yield* projects.get(projectId));
        assert.strictEqual(project?.pinnedAt, at);
        assert.strictEqual(project?.archivedAt, at);
        assert.deepStrictEqual(project?.trackedFolders, trackedFolders);
      }),
    );

    it.effect("lists each provider session with its thread's project", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const project = (id: string, title: string) =>
          sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES (${id}, ${title}, ${`/work/${id}`}, '[]', '2026-08-01', '2026-08-01')`;
        const thread = (id: string, projectId: string) =>
          sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES (${id}, ${projectId}, ${id}, 'claudeAgent', 'full-access', 'default', '2026-08-01', '2026-08-01', '{}')`;
        const binding = (id: string, threadId: string, nativeId: string | null) =>
          sql`INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, provider, driver, status, updated_at, payload_json)
            VALUES (${id}, ${threadId}, 'claudeAgent', 'claudeAgent', 'idle', '2026-08-01', ${JSON.stringify(
              { nativeThreadRef: nativeId === null ? null : { driver: "claudeAgent", nativeId } },
            )})`;
        const attempt = (
          id: string,
          threadId: string,
          providerThreadId: string,
          nativeThreadId?: string,
        ) =>
          sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
            VALUES (${id}, ${threadId}, ${id}, 1, ${id}, 'claudeAgent', ${providerThreadId}, 'completed', ${JSON.stringify(
              { nativeThreadId },
            )})`;

        yield* project("p-app", "App");
        yield* project("p-other", "Other");
        yield* thread("t-main", "p-app");
        yield* thread("t-worktree", "p-app");
        yield* thread("t-other", "p-other");
        yield* binding("pt-main", "t-main", "bound");
        yield* binding("pt-worktree", "t-worktree", "worktree");
        yield* binding("pt-ambiguous-app", "t-main", "ambiguous");
        yield* binding("pt-ambiguous-other", "t-other", "ambiguous");
        yield* binding("pt-forgotten", "t-worktree", null);
        yield* attempt("a-old", "t-main", "pt-main", "before-recovery");
        yield* attempt("a-old-again", "t-main", "pt-main", "before-recovery");
        yield* attempt("a-current", "t-main", "pt-main", "bound");
        yield* attempt("a-forgotten", "t-worktree", "pt-forgotten", "forgotten");
        yield* attempt("a-no-native", "t-main", "pt-main");
        yield* sql`UPDATE projection_projects SET deleted_at = '2026-08-02' WHERE project_id = 'p-app'`;

        const rows = yield* projects.listProviderSessionProjects();
        assert.deepStrictEqual(
          rows.map((row) => `${row.nativeId} ${row.projectId} ${row.title}`).sort(),
          [
            "ambiguous p-app App",
            "ambiguous p-other Other",
            "before-recovery p-app App",
            "bound p-app App",
            "forgotten p-app App",
            "worktree p-app App",
          ],
        );
      }),
    );

    it.effect(
      "finds a Windows workspace root in any letter case, preferring the exact spelling",
      () =>
        Effect.gen(function* () {
          const projects = yield* ProjectStore.ProjectStoreV2;
          const at = "2026-03-24T00:00:00.000Z";
          const create = (id: string, workspaceRoot: string, sequence: number) =>
            projects.apply({
              sequence,
              eventId: EventId.make(`event-case-${id}`),
              aggregateKind: "project",
              aggregateId: ProjectId.make(id),
              occurredAt: at,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "project.created",
              payload: {
                projectId: ProjectId.make(id),
                title: id,
                workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: at,
                updatedAt: at,
              },
            });
          const owner = (workspaceRoot: string) =>
            projects
              .findActiveByWorkspaceRoot(workspaceRoot)
              .pipe(Effect.map((row) => Option.getOrNull(row)?.projectId ?? null));

          assert.strictEqual(yield* owner("C:\\Work\\Repo"), null);
          yield* create("case-drive", "C:\\Work\\Repo", 1);
          yield* create("case-unc", "\\\\server\\Share\\Repo", 2);
          yield* create("case-posix", "/tmp/Case-Repo", 3);
          assert.strictEqual(yield* owner("C:\\Work\\Repo"), "case-drive");
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive");
          assert.strictEqual(yield* owner("\\\\SERVER\\share\\repo"), "case-unc");
          assert.strictEqual(yield* owner("C:\\Work\\Other"), null);
          assert.strictEqual(yield* owner("/tmp/case-repo"), null);
          // Rows already stored in two spellings each keep their own exact match.
          yield* create("case-drive-lower", "c:\\work\\repo", 4);
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive-lower");
          assert.strictEqual(yield* owner("C:\\Work\\Repo"), "case-drive");
        }),
    );
  },
);
