import { WS_METHODS } from "@t3tools/contracts/rpc";
import { GitRefName, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Story from "effect/ui/testing/Story";

import { I18n } from "../../../i18n/I18n.ts";
import { serverConfig } from "../../../../testkit/fixtures/ServerConfig.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../../testkit/fixtures/ViewModels.ts";
import { makePlayApp } from "../../../../testkit/PlayApp.ts";
import { OpenChangedFile } from "../gitRun.ts";
import { RepositoryRow, RepositoryRowEvents } from "./RepositoryRow.ts";

it.effect("opens a commit dialog's changed file in the editor the card picked", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(RepositoryRow, {
      environmentId: LOCAL_ENVIRONMENT_ID,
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
    const opened: Array<unknown> = [];
    const api = makePlayApp({
      primary: {
        answers: { [WS_METHODS.shellOpenInEditor]: (input) => void opened.push(input) },
      },
    });
    yield* OpenChangedFile.make({ editor: "zed", path: "/workspace/api/notes:12" }).effect.pipe(
      Effect.provide(OpenChangedFile.layer.pipe(Layer.provide(api))),
    );
    // An explicit empty position tells the server the path holds no line to read off it.
    assert.deepStrictEqual(opened, [
      { cwd: "/workspace/api/notes:12", editor: "zed", position: {} },
    ]);
  }),
);
