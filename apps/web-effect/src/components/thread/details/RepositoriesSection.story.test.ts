import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TaskFolder } from "@t3tools/contracts/workspaceFolders";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Locator from "effect/ui/testing/Locator";
import * as Story from "effect/ui/testing/Story";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";

import { I18n } from "../../../i18n/I18n.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../../testkit/fixtures/ViewModels.ts";
import {
  AddTaskFolderRepository,
  ListMessage,
  RepositoriesSectionEvents,
  RepositoryList,
} from "./RepositoriesSection.ts";
import { RepositoryPins } from "./repositoryPins.ts";

const threadId = ThreadId.make("thread-1");

const taskFolder: TaskFolder = {
  root: "/tasks/fix",
  projectId: ProjectId.make("proj-1"),
  projectRoot: "/workspace/app",
  anchor: "/tasks/fix/app",
  projectPath: "/tasks/fix/app",
  projectIsWorktree: false,
  repositories: [],
};

const props = {
  environmentId: LOCAL_ENVIRONMENT_ID,
  threadId,
  projectId: ProjectId.make("proj-1"),
  threadCwd: "/workspace/app",
  worktreePath: null,
  taskFolder: null,
  changed: [],
  explainsEmpty: true,
  showActions: true,
  showChanges: true,
  workspaceRevision: null,
  editor: null,
};

describe("RepositoryList", () => {
  it.effect("pins a picked repository for the session and opens its section", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(RepositoryList, props);
      const pinned = RepositoryPins.set({
        [`${LOCAL_ENVIRONMENT_ID}\u0000${threadId}`]: [
          { repositoryPath: "/workspace/api", name: "api" },
        ],
      });
      s.shared(I18n, { locale: "en" })
        .shared(RepositoryPins, {})
        .loaded("folders", [])
        .send(ListMessage.PickedRepository({ repositoryPath: "/workspace/api", name: "api" }))
        .expectExact(pinned)
        .resolve(pinned, Component.noop);
      assert.strictEqual(s.current.model.expandedKey, "/workspace/api");
    }),
  );

  it.effect("adds a worktree to a task folder and says which one could not be added", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(RepositoryList, {
        ...props,
        threadCwd: "/tasks/fix/app",
        worktreePath: "/tasks/fix/app",
        taskFolder,
      });
      s.shared(I18n, { locale: "en" })
        .shared(RepositoryPins, {})
        .send(ListMessage.PickedRepository({ repositoryPath: "/workspace/api", name: "api" }))
        .expectExact(
          AddTaskFolderRepository.make({
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId,
            worktreePath: "/tasks/fix/app",
            repositoryPath: "/workspace/api",
            name: "api",
          }),
        );
      assert.strictEqual(s.current.model.addingName, "api");
      s.resolve(
        AddTaskFolderRepository,
        ListMessage.FailedAddWorktree({ name: "api", message: "no commits" }),
      ).emitted(
        RepositoriesSectionEvents.FailedAction({ message: "Could not add api: no commits" }),
      );
      assert.isNull(s.current.model.addingName);
    }),
  );

  it.effect("explains an empty task folder and offers its other repositories", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RepositoryList, {
        ...props,
        threadCwd: "/tasks/fix/app",
        worktreePath: "/tasks/fix/app",
        taskFolder,
      });
      s.shared(I18n, { locale: "en" })
        .shared(RepositoryPins, {})
        .expect(Locator.text("This thread has no repository worktrees yet.", { exact: false }))
        .toExist()
        .expect(HtmlLocator.role("button", { name: "Other repositories..." }))
        .toExist();
    }),
  );
});
