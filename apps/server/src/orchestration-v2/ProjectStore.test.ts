import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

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
          const ambiguousWindowsExit = yield* Effect.exit(
            projects.findActiveByWorkspaceRoot("C:\\WORK\\REPO"),
          );
          assert.isTrue(Exit.isFailure(ambiguousWindowsExit));
          assert.strictEqual(
            Option.getOrNull(
              yield* projects.findActiveByWorkspaceRoot("C:\\WORK\\REPO", {
                onAmbiguous: "first",
              }),
            )?.projectId ?? null,
            "case-drive",
          );
          assert.isTrue(
            Option.isNone(
              yield* projects.findActiveByWorkspaceRoot("C:\\WORK\\REPO", {
                onAmbiguous: "none",
              }),
            ),
          );
        }),
    );

    it.effect("handles onAmbiguous modes when projects share a workspace root", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const at = "2026-03-24T00:00:00.000Z";
        const create = (id: string, workspaceRoot: string, sequence: number) =>
          projects.apply({
            sequence,
            eventId: EventId.make(`event-ambiguous-${id}`),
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

        yield* create("unique-project", "/tmp/project-unique-root", 1);
        const unique = yield* projects.findActiveByWorkspaceRoot("/tmp/project-unique-root");
        assert.strictEqual(Option.getOrNull(unique)?.projectId ?? null, "unique-project");

        yield* create("shared-first", "/tmp/project-shared-root", 2);
        yield* create("shared-second", "/tmp/project-shared-root", 3);

        const defaultExit = yield* Effect.exit(
          projects.findActiveByWorkspaceRoot("/tmp/project-shared-root"),
        );
        assert.isTrue(Exit.isFailure(defaultExit));

        const firstMatch = yield* projects.findActiveByWorkspaceRoot("/tmp/project-shared-root", {
          onAmbiguous: "first",
        });
        assert.strictEqual(Option.getOrNull(firstMatch)?.projectId ?? null, "shared-first");

        const onAmbiguousNoneExit = yield* Effect.exit(
          projects.findActiveByWorkspaceRoot("/tmp/project-shared-root", { onAmbiguous: "none" }),
        );
        assert.isTrue(Exit.isSuccess(onAmbiguousNoneExit));
        if (Exit.isSuccess(onAmbiguousNoneExit)) {
          assert.isTrue(Option.isNone(onAmbiguousNoneExit.value));
        }
      }),
    );
  },
);
