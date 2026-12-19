import { ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { Locator } from "effect/ui/testing";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the editor menu's kit child
import { Menu, MenuEvents } from "effect/ui/kit";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import { PlaceSelectionToolbar } from "../../lib/selectionToolbar.ts";

import { RenderPierreFile } from "../../lib/pierreDiff.ts";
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

it.effect("the Open button keeps an icon when no editor is installed", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FilePreviewNoDeps, props);
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig({ availableEditors: [] }))
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .keepPending("file")
      .keepPending("writeAccess")
      .expect(
        Locator.tag("svg").pipe(
          Locator.inside(HtmlLocator.role("button", { name: "Open file in preferred editor" })),
        ),
      )
      .toExist();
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

it.effect(
  "a draft's Quote puts the lines in the composer as a file excerpt, as apps/web (#52099)",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-quote");
      const contents = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
      const s = yield* HtmlScene.make(FilePreviewNoDeps, { ...props, commentable: true, threadId });
      s.shared(DraftReviewComments, [])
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
      s.mounted(RenderEditableFile, { _tag: "SelectedLines", start: 2, end: 3 }).expectMount(
        FocusFileCommentField({}),
      );
      // Quote takes the lines with no comment, which Comment would refuse.
      s.expect(HtmlLocator.role("button", { name: "Comment" })).toBeDisabled();
      s.click(HtmlLocator.role("button", { name: "Quote" }));
      const issued = s.pending.find(
        ({ command }) => command.name === AddReviewComment.name,
      )?.command;
      const args = issued !== undefined && "args" in issued ? issued.args : undefined;
      assert.deepInclude(Predicate.hasProperty(args, "comment") ? args.comment : {}, {
        sectionTitle: "File excerpt",
        rangeLabel: "L2 to L3",
        text: "",
        diff: "const b = 2;\nconst c = 3;",
      });
      s.resolve(AddReviewComment, Component.noop);
      s.expect(HtmlLocator.label("Comment on lines L2 to L3")).toBeAbsent();
    }),
);

it.effect(
  "selected file text offers Quote and Comment beside it, as apps/web's FileSelectionToolbar (#52099)",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-select");
      const contents = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
      const s = yield* HtmlScene.make(FilePreviewNoDeps, { ...props, commentable: true, threadId });
      s.shared(DraftReviewComments, [])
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
      const placement = {
        bounds: { left: 0, top: 0, right: 600, bottom: 400 },
        selectionTop: 20,
        selectionBottom: 40,
        anchorLeft: 10,
      };
      const toolbar = HtmlLocator.role("toolbar", { name: "Selection actions" });
      s.mounted(RenderEditableFile, { _tag: "SelectedText", start: 1, end: 2, placement });
      s.expectMount(PlaceSelectionToolbar({ placement, actions: "quote:comment" }));
      s.expect(
        Locator.inside(toolbar, HtmlLocator.role("button", { name: "Comment on selection" })),
      ).toExist();
      s.click(HtmlLocator.role("button", { name: "Quote selection in composer" }));
      const issued = s.pending.find(
        ({ command }) => command.name === AddReviewComment.name,
      )?.command;
      const args = issued !== undefined && "args" in issued ? issued.args : undefined;
      assert.deepInclude(Predicate.hasProperty(args, "comment") ? args.comment : {}, {
        sectionTitle: "File excerpt",
        rangeLabel: "L1 to L2",
        diff: "const a = 1;\nconst b = 2;",
      });
      s.resolve(AddReviewComment, Component.noop);
      s.expect(toolbar).toBeAbsent();

      // Comment opens a draft on the selected lines instead.
      s.mounted(RenderEditableFile, { _tag: "SelectedText", start: 3, end: 3, placement });
      s.expectMount(PlaceSelectionToolbar({ placement, actions: "quote:comment" }));
      s.click(HtmlLocator.role("button", { name: "Comment on selection" }));
      s.expectMount(FocusFileCommentField({}));
      s.expect(HtmlLocator.label("Comment on lines L3")).toExist();
      s.expect(toolbar).toBeAbsent();
    }),
);

it.effect(
  "a reload that removes a draft's line drops the draft, so lines can be commented again",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-reload");
      const file = (contents: string) => ({
        relativePath: props.relativePath,
        contents,
        byteLength: contents.length,
        truncated: false,
        binary: false,
      });
      const s = yield* HtmlScene.make(FilePreviewNoDeps, { ...props, commentable: true, threadId });
      s.shared(DraftReviewComments, [])
        .loaded("config", ServerConfigFixtures.serverConfig())
        .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
        .loaded("remoteEditors", [])
        .loaded("writeAccess", true)
        .loaded("file", file("const a = 1;\nconst b = 2;\nconst c = 3;\n"));
      s.mounted(RenderEditableFile, { _tag: "SelectedLines", start: 3, end: 3 }).expectMount(
        FocusFileCommentField({}),
      );
      s.type(HtmlLocator.label("Comment on lines L3"), "Unsent note");

      // A file whose lines break on lone CR keeps a draft on a line it still has.
      s.loaded("file", file("const a = 1;\rconst b = 2;\rconst c = 3;"));
      s.expect(HtmlLocator.label("Comment on lines L3")).toExist();

      s.loaded("file", file("const a = 1;\n"));
      s.expect(HtmlLocator.label("Comment on lines L3")).toBeAbsent();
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

it.effect("the rendered toggle stays put when source view shows word wrap before it", () =>
  Effect.gen(function* () {
    const contents = "# Notes";
    const s = yield* HtmlScene.make(FilePreviewNoDeps, { ...props, relativePath: "notes.md" });
    const labels = (root: Locator.Node) =>
      Locator.elements(root).flatMap((node) => {
        const label = node.tag === "button" ? node.attrs?.["aria-label"] : undefined;
        return label === undefined ? [] : [label];
      });
    const wrapAfterToggle = Locator.make("a word wrap button after the rendered toggle", (root) =>
      Locator.elements(root).filter((node) => {
        if (node.attrs?.["data-surface-subheader"] === undefined) return false;
        const order = labels(node);
        const toggle = order.findIndex((label) => label.startsWith("Show "));
        const wrap = order.findIndex((label) => label.endsWith("word wrap"));
        return toggle !== -1 && wrap > toggle;
      }),
    );
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig())
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .loaded("writeAccess", true)
      .loaded("file", {
        relativePath: "notes.md",
        contents,
        byteLength: contents.length,
        truncated: false,
        binary: false,
      })
      .expectMount(
        RenderEditableFile({
          fileName: "notes.md",
          contents,
          theme: "dark",
          wrap: true,
          revealLine: 0,
          commentable: false,
          slots: [],
          drafting: null,
          editable: true,
        }),
      )
      .expect(HtmlLocator.role("button", { name: "Disable word wrap" }))
      .toHaveCount(1)
      .expect(wrapAfterToggle)
      .toBeAbsent();
  }),
);

it.effect("picking the rendered view over a line reveal settles it, as apps/web (#59255)", () =>
  Effect.gen(function* () {
    const contents = "# Notes\n\nLine";
    const s = yield* HtmlScene.make(FilePreviewNoDeps, {
      ...props,
      relativePath: "README.md",
      revealLine: 3,
    });
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig())
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .loaded("writeAccess", true)
      .loaded("file", {
        relativePath: "README.md",
        contents,
        byteLength: contents.length,
        truncated: false,
        binary: false,
      })
      .expectMount(
        RenderEditableFile({
          fileName: "README.md",
          contents,
          theme: "dark",
          wrap: true,
          revealLine: 3,
          commentable: false,
          slots: [],
          drafting: null,
          editable: true,
        }),
      )
      .click(HtmlLocator.role("button", { name: "Show rendered markdown" }))
      .emitted(FilePreviewEvents.SettledReveal({ line: 3 }))
      .resolve(PersistStoredValue, Component.noop);
  }),
);

it.effect("a CSV the server cannot read as text switches table and source with one toggle", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FilePreviewNoDeps, {
      ...props,
      relativePath: "people.csv",
      threadId: ThreadId.make("thread-files"),
    });
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig())
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .loaded("writeAccess", true)
      // "张三" in GBK, which the server reports as binary_file.
      .loaded("file", {
        relativePath: "people.csv",
        contents: "",
        byteLength: 0,
        truncated: false,
        binary: true,
      })
      .loaded("undecoded", { text: "Name,Role\n张三,Engineer\n", truncated: false })
      .expect(Locator.text("No preview for this file"))
      .toBeAbsent()
      .expect(HtmlLocator.role("button", { name: "Show source" }))
      .toHaveCount(1)
      .click(HtmlLocator.role("button", { name: "Show source" }))
      .expect(HtmlLocator.role("button", { name: "Show table" }))
      .toHaveCount(1)
      .expectMount(
        RenderPierreFile({
          fileName: "people.csv",
          contents: "Name,Role\n张三,Engineer\n",
          theme: "dark",
          wrap: true,
        }),
      );
  }),
);

it.effect("a draft's large text file signs its download for the workspace, as apps/web", () =>
  Effect.gen(function* () {
    const relativePath = "pnpm-lock.yaml";
    const s = yield* HtmlScene.make(FilePreviewNoDeps, {
      ...props,
      relativePath,
      threadId: ThreadId.make("draft-thread"),
      draft: true,
    });
    s.shared(DraftReviewComments, [])
      .loaded("config", ServerConfigFixtures.serverConfig())
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .keepPending("writeAccess")
      .loaded("file", {
        relativePath,
        contents: "lockfileVersion: '9.0'\n",
        byteLength: 1_090_000,
        truncated: true,
        binary: false,
      });
    // The draft's thread does not exist yet: a URL signed for it fails to resolve the workspace.
    assert.deepStrictEqual(s.pending.at(-1)?.command.args, {
      threadId: null,
      cwd: props.cwd,
      relativePath,
      download: true,
    });
    // The first megabyte shows meanwhile.
    s.expectMount(
      RenderEditableFile({
        fileName: relativePath,
        contents: "lockfileVersion: '9.0'\n",
        theme: "dark",
        wrap: true,
        revealLine: 0,
        commentable: false,
        slots: [],
        drafting: null,
        editable: false,
      }),
    )
      .resolve(CreateFileUrl, FilePreviewMessage.SucceededCreateFileUrl({ url: "/files/lock" }))
      .expect(HtmlLocator.role("alert"))
      .toBeAbsent();
  }),
);
