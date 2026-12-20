import { ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import * as Schema from "effect/Schema";

import { DiffView, DiffViewProps } from "./components/DiffView.ts";
import { TerminalDrawer, TerminalDrawerProps } from "./components/TerminalDrawer.ts";
import { I18n } from "./i18n/I18n.ts";
import { Toast } from "./ui/index.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";
import * as FilesApi from "./services/FilesApi.ts";
import * as ThreadApi from "./services/ThreadApi.ts";
import { PanelAsk } from "./components/panel/panelRequest.ts";
import { LiveServerConfig } from "./queries/LiveServerConfig.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "./lib/keybindings.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

// Side chat tabs hold a composer, which links to the threads it starts, so a Router is there.
const testLayer = LayersFixtures.makeTest({ url: "/" });

// Both components read the UI locale from the I18n owner App puts above them.
const HostedDiffView = Html.component({
  name: "HostedDiffView",
  props: DiffViewProps,
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        // A side chat's composer posts its errors as toasts.
        view: () =>
          Toast.Provider(h, {
            children: [
              Toast.ScopedOwner(h, {
                props: { scope: null },
                view: () => DiffView(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

const HostedTerminalDrawer = Html.component({
  name: "HostedTerminalDrawer",
  props: TerminalDrawerProps,
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        // Link failures show as toasts.
        view: () =>
          Toast.Provider(h, {
            children: [
              Toast.ScopedOwner(h, {
                props: { scope: null },
                view: () => TerminalDrawer(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide(LiveServerConfig.layer));

const panelProps = {
  cwd: "/repo/codething-mvp",
  files: [],
  theme: "dark" as const,
  threadId: ThreadId.make("thread-files"),
  environmentId: memoryEnvironmentId,
  turnCount: 2,
};

it.effect("browses workspace files and opens a file tab beside the tree", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, panelProps);

    // A thread's panel opens on apps/web's "Open a surface" launcher.
    yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
    yield* play.expect(HtmlLocator.role("treeitem", { name: "README.md" })).toExist();
    yield* play.click(HtmlLocator.role("treeitem", { name: "src" }));
    yield* play.click(HtmlLocator.role("treeitem", { name: "math.ts" }));

    yield* play.expect(HtmlLocator.role("tab", { name: /math\.ts/ })).toExist();
    yield* play.expect(Locator.text("export function clamp")).toExist();

    // The file tab takes the Files tab's place, with the tree beside it as apps/web's explorer.
    yield* play.expect(HtmlLocator.role("tab", { name: "Files" })).toBeAbsent();
    yield* play.type(HtmlLocator.label("Search codething-mvp files"), "usage");
    // The search waits for typing to pause before it asks the server.
    yield* TestClock.adjust("200 millis");
    yield* play.expect(HtmlLocator.role("treeitem", { name: "UsageView.ts" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close math.ts" }));
    yield* play.expect(HtmlLocator.role("tab", { name: /math\.ts/ })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a bare key on the empty panel opens its surface, as the launcher lists it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, panelProps);

    yield* play.expect(HtmlLocator.role("button", { name: /^Files/ })).toExist();
    yield* play.press("f");
    yield* play.expect(HtmlLocator.role("treeitem", { name: "README.md" })).toExist();
    // With a tab open the launcher is gone, and its letters are free again.
    yield* play.press("d");
    yield* play.expectIgnored();
    yield* play.expect(HtmlLocator.role("tab", { name: "Diff" })).toBeAbsent();
    // The "+" menu opens a surface with the letter it shows, as apps/web's.
    yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* play.press("d");
    yield* play.expect(HtmlLocator.role("tab", { name: "Diff" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the + button's tooltip names its shortcut, as apps/web's (#53210)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, panelProps);
    yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
    yield* play.fire(HtmlLocator.role("button", { name: "Add panel surface" }), "focus", {
      focusVisible: true,
    });
    yield* play
      .expect(Locator.attr("data-slot", "tooltip-popup"))
      .toHaveText(/^Add panel surface \((⌘|Ctrl\+)T\)$/);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "the Diff scope menu has no Latest turn before a turn completes, as apps/web (#60417)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedDiffView, { ...panelProps, turnCount: 0 });

      yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
      yield* play.click(HtmlLocator.role("button", { name: "Diff scope: Changes" }));
      yield* play.expect(HtmlLocator.role("menuitemradio", { name: "Uncommitted" })).toExist();
      yield* play.expect(HtmlLocator.role("menuitemradio", { name: "Latest turn" })).toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("reviews branch and uncommitted diffs with test files hidden", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, panelProps);

    yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
    yield* play
      .expect(HtmlLocator.role("region", { name: "apps/web-effect/src/components/UsageView.ts" }))
      .toExist();
    yield* play.expect(HtmlLocator.role("region", { name: "src/math.test.ts" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Hide test files" }));
    yield* play.expect(HtmlLocator.role("region", { name: "src/math.test.ts" })).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Diff scope: Changes" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Uncommitted" }));
    yield* play.expect(HtmlLocator.role("region", { name: "src/math.ts" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Diff scope: Uncommitted" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Latest turn" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Diff scope: Latest turn" })).toExist();
    yield* play.expect(HtmlLocator.role("region", { name: "src/math.ts" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Diff scope: Latest turn" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Commits" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: /^Add usage view/ }));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Diff scope: Add usage view" }))
      .toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps a requested test file shown while test files are hidden", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      request: {
        seq: 1,
        ask: PanelAsk.RevealDiff({ path: "src/math.test.ts", scope: "branch" }),
      },
    });

    // The request opens the Diff tab on the file; hiding test files in either state keeps it.
    yield* play.expect(HtmlLocator.role("region", { name: "src/math.test.ts" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Hide test files" }));
    yield* play.expect(HtmlLocator.role("region", { name: "src/math.test.ts" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Hide test files" }));
    yield* play.expect(HtmlLocator.role("region", { name: "src/math.test.ts" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

// A sent attachment's URL is minted from its id.
const AttachmentUrls = Layer.effect(
  ThreadApi.ThreadApi,
  Effect.map(ThreadApi.ThreadApi, (api) => ({
    ...api,
    assetUrl: (resource: Parameters<typeof api.assetUrl>[0]) =>
      resource._tag === "attachment"
        ? Effect.succeed(`/assets/${resource.attachmentId}`)
        : api.assetUrl(resource),
  })),
);

it.effect("a sent file opens in its own tab with apps/web's attachment header", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      request: {
        seq: 1,
        ask: PanelAsk.OpenAttachment({
          attachment: {
            attachmentId: "shot",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 2048,
          },
        }),
      },
    });

    yield* play.expect(HtmlLocator.role("tab", { name: /shot\.png/ })).toExist();
    yield* play.expect(Locator.text("Attachment")).toExist();
    yield* play.expect(Locator.text("2 KB")).toExist();
    yield* play.expect(HtmlLocator.role("img", { name: "shot.png" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Save file" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close shot.png" }));
    yield* play.expect(HtmlLocator.role("tab", { name: /shot\.png/ })).toBeAbsent();
  }).pipe(Effect.provide(AttachmentUrls.pipe(Layer.provideMerge(testLayer)))),
);

// The wire schema refuses a blank cwd, which a thread has until its workspace loads.
const BlankCwdDies = Layer.effect(
  FilesApi.FilesApi,
  Effect.gen(function* () {
    const api = yield* FilesApi.FilesApi;
    return {
      ...api,
      readFile: (input: Parameters<typeof api.readFile>[0]) =>
        input.cwd.trim() === ""
          ? Effect.die(new Error("cwd must be non-blank"))
          : api.readFile(input),
    };
  }),
);

it.effect("a file tab opened before the thread's workspace loads waits for it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      cwd: "",
      request: { seq: 1, ask: PanelAsk.OpenFile({ path: "src/math.ts", line: 0 }) },
    });

    yield* play.expect(HtmlLocator.role("tab", { name: /math\.ts/ })).toExist();
    yield* play.expect(Locator.text("export function clamp")).toBeAbsent();
  }).pipe(Effect.provide(BlankCwdDies.pipe(Layer.provideMerge(testLayer)))),
);

// A branch too big to send whole lists its files and reads each patch when it's opened.
const deferredFiles = Array.from({ length: 6 }, (_, index) => ({
  path: `src/file${index}.ts`,
  previousPath: null,
  changeType: "modified",
  additions: 1,
  deletions: 0,
  diffStr: "",
  reviewChangeType: "change",
}));
const DeferredDiffFiles = Layer.effect(
  FilesApi.FilesApi,
  Effect.gen(function* () {
    const api = yield* FilesApi.FilesApi;
    return {
      ...api,
      getGitDiff: () =>
        Effect.succeed({
          files: deferredFiles,
          truncated: false,
          patchesDeferred: true,
          fileStats: true,
          baseRef: "main",
          headRef: "feat/big",
          mergeBase: null,
          completionToken: null,
        }),
      getGitDiffFilePatch: ({ file }: { readonly file: { readonly path: string } }) =>
        Effect.succeed({
          diffStr: `diff --git a/${file.path} b/${file.path}\n--- a/${file.path}\n+++ b/${file.path}\n@@ -1 +1,2 @@\n x\n+patch of ${file.path}\n`,
          truncated: false,
        }),
    };
  }),
);

it.effect("loads a deferred branch file's patch when it is expanded", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, panelProps);

    yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Expand src/file5.ts" }));
    yield* play
      .expect(HtmlLocator.role("region", { name: "src/file5.ts" }))
      .toHaveText(/patch of src\/file5\.ts/);
    yield* play.expect(HtmlLocator.role("button", { name: "Collapse src/file5.ts" })).toExist();
  }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, DeferredDiffFiles))),
);

const untrackedFile = (path: string) => ({
  path,
  previousPath: null,
  changeType: "added",
  additions: 1,
  deletions: 0,
  diffStr: `diff --git a/${path} b/${path}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+new\n`,
});
// Tracked changes answer first; the untracked files' read fails once, then answers.
const TrackedFirstDiffFiles = Layer.effect(
  FilesApi.FilesApi,
  Effect.gen(function* () {
    const api = yield* FilesApi.FilesApi;
    let completions = 0;
    return {
      ...api,
      getGitDiff: (input: Parameters<typeof api.getGitDiff>[0]) => {
        const read = {
          truncated: false,
          patchesDeferred: false,
          fileStats: true,
          baseRef: "main",
          headRef: "feat/effect-ui",
          mergeBase: null,
        };
        if (input.completionToken !== undefined) {
          completions += 1;
          return completions === 1
            ? Effect.fail(
                new FilesApi.FilesRequestError({
                  operation: "getGitDiff",
                  target: input.cwd,
                  cause: new Error("untracked scan failed"),
                }),
              )
            : Effect.succeed({
                ...read,
                files: [untrackedFile("src/tracked.ts"), untrackedFile("src/untracked.ts")],
                completionToken: null,
              });
        }
        return Effect.succeed({
          ...read,
          files: [untrackedFile("src/tracked.ts")],
          completionToken: input.trackedOnly === true ? "token" : null,
        });
      },
    };
  }),
);

it.effect("keeps tracked changes when untracked files fail, and a refresh reads them again", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, panelProps);

    yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
    yield* play.expect(HtmlLocator.role("region", { name: "src/tracked.ts" })).toExist();
    yield* play.expect(Locator.text("Untracked changes could not be loaded")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Refresh diff" }));
    yield* play.expect(HtmlLocator.role("region", { name: "src/untracked.ts" })).toExist();
    yield* play.expect(Locator.text("Showing tracked changes")).toBeAbsent();
  }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, TrackedFirstDiffFiles))),
);

it.effect("opens one tool call's edit as its own diff, named relative to the workspace", () =>
  Effect.gen(function* () {
    // Providers record an edit's hunk under the file's absolute path.
    const edit = (id: string, line: string) => ({
      id,
      fileName: "/repo/codething-mvp/src/math.ts",
      additions: 1,
      deletions: 0,
      diffStr: `@@ -1,1 +1,2 @@\n export const one = 1;\n+${line}\n`,
      oldStr: "",
      newStr: "",
      status: "completed",
    });
    // The timeline's "Open diff" asks for the edit's own scope.
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      files: [edit("edit-1", "export const two = 2;"), edit("edit-2", "export const three = 3;")],
      request: {
        seq: 1,
        ask: PanelAsk.RevealDiff({ path: "src/math.ts", scope: "tool-call:edit-2" }),
      },
    });

    yield* play.expect(HtmlLocator.role("button", { name: "Diff scope: Tool call" })).toExist();
    // As apps/web, only that edit shows, its absolute path named relative to the workspace.
    yield* play.expect(HtmlLocator.role("region", { name: "src/math.ts" })).toHaveCount(1);
  }).pipe(Effect.provide(testLayer)),
);

// TestHost runs no mounts, so these cover the drawer's tabs and panes, not the Ghostty canvas.
it.effect("opens, switches and closes terminal tabs", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedTerminalDrawer, {
      threadId: ThreadId.make("thread-term"),
      cwd: "/repo",
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    });

    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 1 output" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /^New Terminal( \(.*\))?$/ }));
    yield* play.expect(HtmlLocator.role("tab", { name: "Terminal 2" })).toExist();
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 2 output" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: /^Close Terminal 2( \(.*\))?$/ }));
    yield* play.expect(Locator.text('Close terminal "Terminal 2"?')).toExist();
    yield* play.click(Locator.text("Confirm"));
    yield* play.expect(HtmlLocator.role("tab", { name: "Terminal 2" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 1 output" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

// TestHost runs no mounts, so typing into the editor is covered by fileSaves.test.ts.
it.effect("opens a workspace file to its editor's focus target, and previews images", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-edit"),
    });

    yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
    yield* play.click(HtmlLocator.role("treeitem", { name: "README.md" }));
    // As apps/web, Markdown opens as source until the rendered view is picked.
    yield* play.expect(HtmlLocator.role("button", { name: "Show rendered markdown" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Edit file" })).toBeAbsent();
    yield* play.expect(HtmlLocator.label("File contents")).toExist();

    yield* play.click(HtmlLocator.role("treeitem", { name: "assets" }));
    yield* play.click(HtmlLocator.role("treeitem", { name: "logo.png" }));
    yield* play.expect(HtmlLocator.role("img", { name: "assets/logo.png" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("splits the terminal into two panes and closes one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedTerminalDrawer, {
      threadId: ThreadId.make("thread-split"),
      cwd: "/repo",
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    });

    yield* play.click(
      HtmlLocator.role("button", { name: /^Split Terminal Horizontally( \(.*\))?$/ }),
    );
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 1 output" })).toExist();
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 2 output" })).toExist();
    yield* play.expect(HtmlLocator.role("tab", { name: "Terminal 2" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: /^Close Terminal 2( \(.*\))?$/ }));
    yield* play.click(Locator.text("Confirm"));
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 2 output" })).toBeAbsent();
    yield* play
      .expect(HtmlLocator.role("button", { name: /^Split Terminal Horizontally( \(.*\))?$/ }))
      .toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("opens a discovered dev server in a browser tab and drives its chrome", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-browser"),
    });

    yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* play.expect(HtmlLocator.role("menuitem", { name: /^Device/ })).toExist();
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Browser/ }));
    yield* play.expect(Locator.text("Local servers")).toExist();
    yield* play.click(HtmlLocator.role("listitem", { name: "localhost:5173" }));

    yield* play.expect(HtmlLocator.role("tab", { name: "http://localhost:5173/" })).toExist();
    yield* play.expect(Locator.text("Connecting...")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Preview menu" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Show device toolbar" }));
    yield* play.expect(HtmlLocator.role("toolbar", { name: "Browser device toolbar" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Close http://localhost:5173/" }));
    yield* play.expect(HtmlLocator.role("tab", { name: "http://localhost:5173/" })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("renames a device tab, duplicates a browser tab and closes a Shift-click selection", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-tab-menu"),
    });
    const menuAt = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };

    yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Device/ }));
    yield* play.fire(HtmlLocator.role("tab", { name: "Device" }), "contextmenu", menuAt);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Rename" }));
    yield* play.type(HtmlLocator.label("Device tab name"), "Pixel 9");
    yield* play.keydown(HtmlLocator.label("Device tab name"), "Enter");
    yield* play.expect(HtmlLocator.role("tab", { name: "Pixel 9" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Browser/ }));
    yield* play.click(HtmlLocator.role("listitem", { name: "localhost:5173" }));
    const page = HtmlLocator.role("tab", { name: "http://localhost:5173/" });
    yield* play.fire(page, "contextmenu", menuAt);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Duplicate" }));
    yield* play.expect(page).toHaveCount(2);

    yield* play.fire(HtmlLocator.role("tab", { name: "Pixel 9" }), "pointerdown", {
      ...menuAt,
      button: 0,
      shift: true,
    });
    yield* play.click(HtmlLocator.role("tab", { name: "Pixel 9" }));
    yield* play.fire(HtmlLocator.role("tab", { name: "Pixel 9" }), "contextmenu", menuAt);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Close selected tabs" }));
    yield* play.expect(page).toBeAbsent();
    yield* play.expect(HtmlLocator.role("tab", { name: "Pixel 9" })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("starts a side chat after the first message and closes it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-side"),
      sideChats: { hasMessages: false },
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Side chat/ }));
    yield* play.expect(HtmlLocator.role("tab", { name: /Side chat/ })).toBeAbsent();

    const started = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-side-ready"),
      sideChats: { hasMessages: true },
    });
    yield* started.click(HtmlLocator.role("button", { name: /^Files/ }));
    yield* started.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* started.click(HtmlLocator.role("menuitem", { name: /Side chat/ }));
    yield* started.expect(HtmlLocator.role("tab", { name: /Side chat/ })).toExist();
    // Until its thread loads, the tab is drawn as apps/web draws an unloaded side thread: a subagent.
    yield* started.click(HtmlLocator.role("button", { name: /^Close( side chat)?$/ }));
    yield* started.expect(HtmlLocator.role("tab", { name: /Side chat/ })).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        ServerConfigFixtures.makeMemory(
          ServerConfigFixtures.serverConfig({
            keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
            environment: { capabilities: { sideChats: true } },
          }),
        ),
      ),
    ),
  ),
);

// Repository files are named from the thread's folder and keyed by the repository's path.
const patch = (path: string, repository: string) => ({
  path: `${repository}/${path}`,
  previousPath: null,
  changeType: "modified",
  additions: 1,
  deletions: 1,
  diffStr: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
  repository: `/repos/${repository}`,
});
const repository = (name: string) => ({
  repositoryPath: `/repos/${name}`,
  name,
  relativePath: name,
});

const multiRepositoryFiles = Layer.effect(
  FilesApi.FilesApi,
  Effect.map(FilesApi.FilesApi, (files) => ({
    ...files,
    getTurnDiff: () =>
      Effect.succeed({
        files: [patch("src/app.ts", "web"), patch("src/server.ts", "server")],
        raw: "",
        repositories: [repository("web"), repository("server")],
      }),
  })),
);

it.effect("narrows a multi-repository turn diff to one repository", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-repos"),
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
    yield* play.click(HtmlLocator.role("button", { name: /^Diff scope:/ }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Latest turn" }));
    yield* play.expect(HtmlLocator.role("region", { name: "web/src/app.ts" })).toExist();
    yield* play.expect(HtmlLocator.role("region", { name: "server/src/server.ts" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Repository: All repositories" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "server" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Repository: server" })).toExist();
    yield* play.expect(HtmlLocator.role("region", { name: "web/src/app.ts" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("region", { name: "server/src/server.ts" })).toExist();
  }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, multiRepositoryFiles))),
);
