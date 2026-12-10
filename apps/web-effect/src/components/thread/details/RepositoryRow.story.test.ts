import { GitRefName, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Story } from "effect/ui/testing";

import { I18n } from "../../../i18n/I18n.ts";
import { serverConfig } from "../../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../../services/T3Server.test-fixtures.ts";
import * as ThreadApi from "../../../services/ThreadApi.ts";
import * as ThreadApiFixtures from "../../../services/ThreadApi.test-fixtures.ts";
import { OpenChangedFile } from "../gitRun.ts";
import { RepositoryRow, RepositoryRowEvents } from "./RepositoryRow.ts";

it.effect("opens a commit dialog's changed file in the editor the card picked", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(RepositoryRow, {
      environmentId: memoryEnvironmentId,
      threadId: ThreadId.make("thread-1"),
      sectionKey: "/workspace/api",
      name: "api",
      cwd: "/workspace/api",
      expanded: true,
      removable: false,
      overflow: false,
      showActions: true,
      editor: "zed",
    });
    s.shared(I18n, { locale: "en" })
      .keepPending("access")
      .loaded("config", serverConfig({ availableEditors: ["cursor", "zed"] }))
      .loaded("status", {
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: GitRefName.make("t3/feature"),
        hasWorkingTreeChanges: true,
        workingTree: { files: [], insertions: 1, deletions: 0, rootPath: "/workspace/api" },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      })
      .send({ _tag: "RequestedOpenChangedFile", path: "src/index.ts" })
      .expectExact(OpenChangedFile.make({ editor: "zed", path: "/workspace/api/src/index.ts" }))
      .resolve(OpenChangedFile, { _tag: "FailedOpenChangedFile", message: "no zed" })
      .emitted(RepositoryRowEvents.FailedAction({ message: "no zed" }));
  }),
);

it.effect("opens a changed file named like `notes:12` as that file, not line 12 (#52094)", () =>
  Effect.gen(function* () {
    const base = yield* Effect.provide(ThreadApi.ThreadApi, ThreadApiFixtures.makeMemory());
    const opened: Array<{ readonly cwd: string; readonly exactPath?: boolean }> = [];
    const api = Layer.succeed(ThreadApi.ThreadApi, {
      ...base,
      openInEditor: (input) => Effect.sync(() => void opened.push(input)),
    });
    yield* OpenChangedFile.make({ editor: "zed", path: "/workspace/api/notes:12" }).effect.pipe(
      Effect.provide(OpenChangedFile.layer.pipe(Layer.provide(api))),
    );
    assert.deepStrictEqual(opened, [
      { cwd: "/workspace/api/notes:12", editor: "zed", exactPath: true },
    ]);
  }),
);
