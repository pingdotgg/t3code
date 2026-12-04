import { ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { Locator } from "effect/ui/testing";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the editor menu's kit child
import { Menu, MenuEvents } from "effect/ui/kit";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { PersistStoredValue } from "../../lib/storage.ts";
import {
  AddReviewComment,
  DraftReviewComments,
  RemoveReviewComment,
  threadReviewCommentsKey,
} from "../composer/reviewComments.ts";
import { buildFileReviewComment } from "../panel/reviewCommentContext.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { FocusFileCommentField, RenderEditableFile } from "./editableFile.ts";
import {
  CreateFileUrl,
  FilePreviewEvents,
  FilePreviewMessage,
  FilePreviewNoDeps,
  RecordFileEdit,
} from "./FilePreview.ts";
import { OpenRemoteEditorUrl } from "./remoteOpen.ts";

const props = {
  environmentId: memoryEnvironmentId,
  cwd: "/home/julius/codething-mvp",
  projectName: "codething-mvp",
  relativePath: "src/math.ts",
  theme: "dark",
  editor: "cursor",
  revealLine: 0,
  explorerOpen: false,
  commentable: false,
} as const;

it.effect("a remote environment opens the file over SSH in this machine's editor", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FilePreviewNoDeps, props);
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig({ availableEditors: ["cursor"] }))
      .loaded("remoteOpen", {
        state: {
          mode: "remote-links",
          host: { kind: "ssh-alias", host: "sol", username: "julius" },
        },
        label: "sol",
      })
      .loaded("remoteEditors", ["vscode"])
      .keepPending("file")
      .keepPending("writeAccess")
      .childEmit(
        Menu,
        "editor",
        MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }),
      )
      .expect(HtmlLocator.role("menuitem", { name: "VS Code" }))
      .toExist()
      .expect(HtmlLocator.role("menuitem", { name: "Cursor" }))
      .toBeAbsent()
      .expect(HtmlLocator.role("menuitem", { name: "Opens over SSH. Needs your key on sol" }))
      .toExist()
      .click(HtmlLocator.role("button", { name: "Open file in preferred editor" }));
    assert.deepStrictEqual(s.pending.at(-1)?.command.args, {
      url: "vscode://vscode-remote/ssh-remote+julius%40sol/home/julius/codething-mvp/src/math.ts:1:1",
    });
    s.resolve(OpenRemoteEditorUrl, true)
      .resolve(PersistStoredValue, Component.noop)
      .resolve(PersistStoredValue, Component.noop)
      .childEmit(
        Menu,
        "editor",
        MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }),
      )
      .expect(HtmlLocator.role("menuitem", { name: "VS Code" }))
      .toExist()
      .expect(HtmlLocator.role("menuitem", { name: "Opens over SSH. Needs your key on sol" }))
      .toBeAbsent();
  }),
);

it.effect("a remote environment with no SSH route says so instead of listing editors", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FilePreviewNoDeps, props);
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig({ availableEditors: ["cursor"] }))
      .loaded("remoteOpen", { state: { mode: "remote-unavailable" }, label: "sol" })
      .loaded("remoteEditors", ["vscode"])
      .keepPending("file")
      .keepPending("writeAccess")
      .expect(HtmlLocator.role("button", { name: "Open file in preferred editor" }))
      .toBeDisabled()
      .childEmit(
        Menu,
        "editor",
        MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }),
      )
      .expect(HtmlLocator.role("menuitem", { name: "No SSH route to sol" }))
      .toExist()
      .expect(HtmlLocator.role("menuitem", { name: "VS Code" }))
      .toBeAbsent();
  }),
);

it.effect("file comments sit under their lines, follow edits above them, and each deletes", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-files");
    const key = threadReviewCommentsKey(props.environmentId, threadId);
    const contents = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
    const saved = buildFileReviewComment({
      id: "saved-1",
      filePath: props.relativePath,
      startLine: 2,
      endLine: 2,
      text: "Rename b",
      contents,
    });
    const argsOf = (name: string) => {
      const issued = s.pending.find(({ command }) => command.name === name)?.command;
      return issued !== undefined && "args" in issued ? issued.args : undefined;
    };
    const slot = (line: number) => Locator.attr("slot", `annotation-${line}`);
    const s = yield* HtmlScene.make(FilePreviewNoDeps, { ...props, commentable: true, threadId });
    s.shared(DraftReviewComments, [saved])
      .loaded("config", ServerConfigFixtures.serverConfig())
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .loaded("writeAccess", true)
      .loaded("file", {
        relativePath: props.relativePath,
        contents,
        byteLength: contents.length,
        truncated: false,
        binary: false,
      });

    // The draft's comment is projected into Pierre's slot under line 2, as apps/web's annotation.
    s.expect(Locator.inside(slot(2), Locator.text("Rename b"))).toExist();

    // A line selection opens a draft under its last line.
    s.mounted(RenderEditableFile, { _tag: "SelectedLines", start: 3, end: 3 }).expectMount(
      FocusFileCommentField({}),
    );
    const field = HtmlLocator.label("Comment on lines L3");
    s.expect(Locator.inside(slot(3), field)).toExist();

    // A line typed above both moves them down with the text they sit under.
    s.mounted(RenderEditableFile, {
      _tag: "Edited",
      contents: `// header\n${contents}`,
      lines: [
        { id: "saved-1", lineNumber: 3 },
        { id: "draft", lineNumber: 4 },
      ],
    });
    assert.deepStrictEqual(argsOf(AddReviewComment.name), {
      key,
      comment: { ...saved, startIndex: 2, endIndex: 2, rangeLabel: "L3" },
    });
    s.emitted(FilePreviewEvents.ChangedPendingSave({ pending: true }))
      .resolve(RecordFileEdit, Component.noop)
      .resolve(AddReviewComment, Component.noop);
    s.expect(Locator.inside(slot(4), HtmlLocator.label("Comment on lines L4"))).toExist();

    // The composer owns the comments: Delete asks it to drop this one and its reference.
    s.click(Locator.inside(slot(2), HtmlLocator.role("button", { name: "Delete comment" })));
    assert.deepStrictEqual(argsOf(RemoveReviewComment.name), { key, id: "saved-1" });
    s.resolve(RemoveReviewComment, Component.noop);
  }),
);

it.effect("a document keeps its Save in the file header, with no second header row", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FilePreviewNoDeps, {
      ...props,
      relativePath: "docs/report.docx",
    });
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig())
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .keepPending("writeAccess")
      .resolve(CreateFileUrl, FilePreviewMessage.SucceededCreateFileUrl({ url: "/files/report" }))
      .expect(Locator.text("File"))
      .toBeAbsent()
      .expect(Locator.attr("data-surface-subheader"))
      .toHaveCount(1);
  }),
);
