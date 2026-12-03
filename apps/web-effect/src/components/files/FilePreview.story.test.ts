import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  FilePreviewEvents,
  FilePreviewMessage,
  FilePreviewNoDeps,
  RecordFileEdit,
} from "./FilePreview.ts";

const contents = "# Plan\n\n- [ ] ship\n- [x] test\n";

it.effect("a rendered task checkbox rewrites its marker and saves the file", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(FilePreviewNoDeps, {
      environmentId: memoryEnvironmentId,
      cwd: "/repo",
      projectName: "repo",
      relativePath: "PLAN.md",
      theme: "dark",
      editor: "cursor",
      revealLine: 0,
      explorerOpen: false,
      commentable: false,
    });
    s.loaded("config", ServerConfigFixtures.serverConfig())
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .loaded("writeAccess", true)
      .loaded("file", {
        relativePath: "PLAN.md",
        contents,
        byteLength: contents.length,
        truncated: false,
        binary: false,
      })
      // The marker of "- [ ] ship", as ChatMarkdown reports it.
      .send(FilePreviewMessage.ToggledMarkdownTask({ markerOffset: 10, checked: true }))
      .emitted(FilePreviewEvents.ChangedPendingSave({ pending: true }))
      .expectExact(RecordFileEdit);
    const args = s.pending[0]?.command.args;
    assert.strictEqual(
      Predicate.hasProperty(args, "contents") ? args.contents : undefined,
      "# Plan\n\n- [x] ship\n- [x] test\n",
    );
    s.resolve(RecordFileEdit, Component.noop);
  }),
);
