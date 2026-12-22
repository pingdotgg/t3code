import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { ThreadId } from "@t3tools/contracts";

import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  CreateImageUrl,
  FilePreviewEvents,
  FilePreviewMessage,
  FilePreviewNoDeps,
  RecordFileEdit,
  DropFileEdits,
  RereadFile,
  ResumeFileSave,
  SaveOverFileChange,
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

it.effect("an open file reads again when the agent may have changed the workspace (#49458)", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(FilePreviewNoDeps, {
      environmentId: memoryEnvironmentId,
      cwd: "/repo",
      projectName: "repo",
      relativePath: "notes.txt",
      theme: "dark",
      editor: "cursor",
      revealLine: 0,
      explorerOpen: false,
      commentable: false,
      workspaceRevision: '["cmd-1",null]',
    });
    s.loaded("config", ServerConfigFixtures.serverConfig())
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .loaded("writeAccess", true)
      .loaded("file", {
        relativePath: "notes.txt",
        contents: "first",
        byteLength: 5,
        truncated: false,
        binary: false,
      })
      .send(FilePreviewMessage.ChangedWorkspaceRevision({ revision: '["cmd-1",null]' }))
      .expectNone()
      // A background command that started earlier settles late: the revision moves on.
      .send(FilePreviewMessage.ChangedWorkspaceRevision({ revision: '["cmd-2",null,1]' }))
      .expectExact(RereadFile);
    s.resolve(RereadFile, Component.noop);
  }),
);

it.effect(
  "an open image stays loaded across agent commands unless the file changed, as apps/web (#54097)",
  () =>
    Effect.gen(function* () {
      const s = yield* Story.make(FilePreviewNoDeps, {
        environmentId: memoryEnvironmentId,
        cwd: "/repo",
        projectName: "repo",
        relativePath: "diagram.png",
        theme: "dark",
        editor: "cursor",
        revealLine: 0,
        explorerOpen: false,
        commentable: false,
        threadId: ThreadId.make("thread-1"),
        workspaceRevision: '["cmd-1",null]',
      });
      s.loaded("config", ServerConfigFixtures.serverConfig())
        .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
        .loaded("remoteEditors", [])
        .loaded("writeAccess", true)
        .expectExact(CreateImageUrl)
        .resolve(
          CreateImageUrl,
          FilePreviewMessage.SucceededCreateImageUrl({ url: "/a?sig=1", fileRevision: "rev-1" }),
        );
      assert.strictEqual(s.model.mediaUrl, "/a?sig=1&file-revision=rev-1");
      s.send(FilePreviewMessage.ChangedWorkspaceRevision({ revision: '["cmd-2",null]' }))
        .expectExact(CreateImageUrl)
        .resolve(
          CreateImageUrl,
          FilePreviewMessage.SucceededCreateImageUrl({ url: "/a?sig=2", fileRevision: "rev-1" }),
        );
      assert.strictEqual(s.model.mediaUrl, "/a?sig=1&file-revision=rev-1");
      s.send(FilePreviewMessage.ChangedWorkspaceRevision({ revision: '["cmd-3",null]' }))
        .expectExact(CreateImageUrl)
        .resolve(
          CreateImageUrl,
          FilePreviewMessage.SucceededCreateImageUrl({ url: "/a?sig=3", fileRevision: "rev-2" }),
        );
      assert.strictEqual(s.model.mediaUrl, "/a?sig=3&file-revision=rev-2");
    }),
);

it.effect(
  "a save that failed while disconnected retries once the host grants writes again, as apps/web (#56115)",
  () =>
    Effect.gen(function* () {
      const s = yield* Story.make(FilePreviewNoDeps, {
        environmentId: memoryEnvironmentId,
        cwd: "/repo",
        projectName: "repo",
        relativePath: "notes.txt",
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
        .keepPending("file")
        .send(
          FilePreviewMessage.ChangedSaveStatus({
            status: {
              pending: true,
              error: "Disconnected",
              changedOnDisk: false,
              overwriting: false,
            },
          }),
        )
        .emitted(FilePreviewEvents.ChangedPendingSave({ pending: true }))
        .subscription(
          `regainedWriteAccess:${JSON.stringify(memoryEnvironmentId)}`,
          FilePreviewMessage.ChangedWriteAccess({ writable: true }),
        )
        .expectHas(ResumeFileSave)
        .resolve(ResumeFileSave, Component.noop);
    }),
);

it.effect(
  "an agent's change on disk waits for Save or Load the file and drop my changes, as apps/web (#62524)",
  () =>
    Effect.gen(function* () {
      const props = {
        environmentId: memoryEnvironmentId,
        cwd: "/repo",
        projectName: "repo",
        relativePath: "notes.txt",
        theme: "dark",
        editor: "cursor",
        revealLine: 0,
        explorerOpen: false,
        commentable: false,
      } as const;
      const s = yield* Story.make(FilePreviewNoDeps, props);
      const target = {
        environmentId: memoryEnvironmentId,
        cwd: "/repo",
        relativePath: "notes.txt",
      };
      s.loaded("config", ServerConfigFixtures.serverConfig())
        .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
        .loaded("remoteEditors", [])
        .loaded("writeAccess", true)
        .keepPending("file")
        .send(
          FilePreviewMessage.ChangedSaveStatus({
            status: { pending: true, error: null, changedOnDisk: true, overwriting: false },
          }),
        )
        .emitted(FilePreviewEvents.ChangedPendingSave({ pending: true }))
        // The change on disk is read, while the edits stay in the editor.
        .expectExact(RereadFile.make(target))
        .resolve(RereadFile, Component.noop)
        .send(FilePreviewMessage.PressedSaveOverChange())
        .expectExact(SaveOverFileChange.make(target))
        .resolve(SaveOverFileChange, Component.noop)
        .send(FilePreviewMessage.PressedDropEdits())
        .emitted(FilePreviewEvents.ChangedPendingSave({ pending: false }))
        .expectExact(DropFileEdits.make(target))
        .resolve(DropFileEdits, Component.noop);
      assert.isFalse(s.model.save.pending);
    }),
);
