import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { I18n } from "../../i18n/I18n.ts";
import { Toast } from "../../ui/index.ts";
import {
  ArchivedSettings,
  ArchivedSettingsMessage,
  CheckArchivedWorktree,
  FetchArchive,
  groupArchive,
  RunArchivedThreadAction,
  searchArchive,
} from "./ArchivedSettings.ts";

const props = { serverSummary: null, projects: [], environmentId: null };
const thread = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

describe("ArchivedSettings", () => {
  it.effect("a failed unarchive is an error toast, as in apps/web, not a page alert", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ArchivedSettings, props);
      s.resolve(
        FetchArchive,
        ArchivedSettingsMessage.SucceededFetchArchive({ archive: { projects: [], threads: [] } }),
      )
        .shared(I18n, { locale: "en" })
        .send(
          ArchivedSettingsMessage.FailedRunArchivedThreadAction({
            thread,
            action: "unarchive",
            message: "Thread not found",
          }),
        )
        .sent(
          Toast.Owner,
          Toast.add({
            id: "archived-thread-action-env-1:thread-1",
            variant: "error",
            title: "Failed to unarchive thread",
            description: "Thread not found",
          }),
        );
      assert.isNull(s.model.error);
    }),
  );

  it("a thread unarchived elsewhere leaves the open archive, as apps/web (#52275)", () => {
    const projectId = ProjectId.make("proj-1");
    const row = (id: string, title: string) => ({
      id: ThreadId.make(id),
      environmentId: thread.environmentId,
      projectId,
      title,
      archivedAt: "2026-11-20T10:00:00.000Z",
      createdAt: "2026-11-01T10:00:00.000Z",
    });
    const archive = {
      projects: [
        {
          id: projectId,
          environmentId: thread.environmentId,
          title: "t3code",
          workspaceRoot: "/repo",
          repositoryName: null,
          faviconPath: null,
          projectIcon: null,
          pinned: false,
          archived: false,
          autoPull: false,
          defaultThreadEnvMode: null,
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [],
        },
      ],
      threads: [row("thread-1", "Old spike"), row("thread-2", "Refactor auth")],
    };
    const titles = (live: ReadonlySet<string>) =>
      groupArchive(archive, live).flatMap((group) => group.threads.map((t) => t.title));
    assert.deepStrictEqual(titles(new Set()), ["Refactor auth", "Old spike"]);
    assert.deepStrictEqual(titles(new Set([threadKey(thread)])), ["Refactor auth"]);
  });

  it("searching the archive keeps matching threads, or a matching project whole, as apps/web (#55246, #55463)", () => {
    const projectId = ProjectId.make("proj-1");
    const row = (id: string, title: string) => ({
      id: ThreadId.make(id),
      environmentId: thread.environmentId,
      projectId,
      title,
      archivedAt: "2026-11-20T10:00:00.000Z",
      createdAt: "2026-11-01T10:00:00.000Z",
    });
    const groups = groupArchive(
      {
        projects: [
          {
            id: projectId,
            environmentId: thread.environmentId,
            title: "t3code",
            workspaceRoot: "/home/me/code/t3code",
            repositoryName: null,
            faviconPath: null,
            projectIcon: null,
            pinned: false,
            archived: false,
            autoPull: false,
            defaultThreadEnvMode: null,
            defaultModelSelection: null,
            scripts: [],
            trackedFolders: [],
          },
        ],
        threads: [row("thread-1", "Old spike"), row("thread-2", "Refactor auth")],
      },
      new Set(),
    );
    const titles = (query: string) =>
      searchArchive(groups, query).flatMap((group) => group.threads.map((t) => t.title));
    assert.deepStrictEqual(titles("refactor"), ["Refactor auth"]);
    assert.deepStrictEqual(titles("refactr"), ["Refactor auth"]);
    assert.deepStrictEqual(titles("T3CODE"), ["Refactor auth", "Old spike"]);
    // Folds accents like every other search, as apps/web.
    assert.deepStrictEqual(titles("T3CÖDE"), ["Refactor auth", "Old spike"]);
    assert.deepStrictEqual(titles("env-1"), []);
  });

  it.effect(
    "deleting an archived thread offers the worktree only it used, as apps/web (#52078)",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(ArchivedSettings, props);
        const worktree = {
          path: "/repo/.t3/worktrees/wt-1",
          projectCwd: "/repo",
          removedByServer: false,
          removedThreadIds: [],
          archived: true,
        };
        s.resolve(
          FetchArchive,
          ArchivedSettingsMessage.SucceededFetchArchive({ archive: { projects: [], threads: [] } }),
        )
          .shared(I18n, { locale: "en" })
          .given((model) => ({
            ...model,
            confirming: {
              open: true,
              question: { title: "Delete?" },
              subject: { thread, worktree: null },
            },
          }))
          .send(ArchivedSettingsMessage.PressedConfirmDelete())
          .expectExact(CheckArchivedWorktree.make({ thread }))
          .resolve(
            CheckArchivedWorktree,
            ArchivedSettingsMessage.CheckedArchivedWorktree({ thread, worktree }),
          );
        assert.strictEqual(s.model.confirming?.question.title, "Delete the worktree too?");
        // Keeping the worktree still deletes the thread.
        s.send(ArchivedSettingsMessage.CancelledDelete())
          .expectExact(RunArchivedThreadAction.make({ thread, action: "delete" }))
          .resolve(
            RunArchivedThreadAction,
            ArchivedSettingsMessage.FailedRunArchivedThreadAction({
              thread,
              action: "delete",
              message: "Thread not found",
            }),
          )
          .sent(
            Toast.Owner,
            Toast.add({
              id: "archived-thread-action-env-1:thread-1",
              variant: "error",
              title: "Failed to delete thread",
              description: "Thread not found",
            }),
          );
      }),
  );
});
