import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestFiles from "effect/ui/html/testing/TestFiles";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import type * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import type { DesktopCopyFileInput } from "@t3tools/contracts/ipc";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { threadApp } from "../testkit/ThreadHost.ts";
import { DrawChatMarkdown } from "../src/lib/wordsMarkdown.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";
import { MountPdfPages } from "../src/components/files/pdfPages.ts";
import { editorValue } from "../testkit/ComposerHost.ts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });

const FILES = {
  "README.md": "# codething-mvp\n\nA minimal GUI for coding agents.\n",
  "src/math.ts":
    "export function clamp(value: number, min: number, max: number) {\n  return Math.min(Math.max(value, min), max);\n}\n",
  "apps/web-effect/src/components/UsageView.ts": "export const UsageView = null;\n",
  "assets/logo.png": "\u0089PNG",
  "assets/clip.wav": "RIFF",
};

const panelApp = Layer.mergeAll(
  makePlayApp({
    url: "/local/thread-1",
    primary: {
      shell: {
        threads: [
          thread({
            id: "thread-1",
            projectId: "proj-1",
            title: "Try Effect UI",
            updatedAt: at("2026-01-01T03:00:00.000Z"),
          }),
        ],
      },
      workspace: {
        files: FILES,
        searches: { usage: ["apps/web-effect/src/components/UsageView.ts"] },
      },
    },
  }),
  TestGlobalEvents.layer,
);

const openPanel = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.press("b", { ...mod(), alt: true });
  return play;
});

it.effect(
  "the panel's Files tree opens file tabs beside it, and its search finds deeper files",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.expect(HtmlLocator.role("treeitem", { name: "README.md" })).toExist();
      yield* play.click(HtmlLocator.role("treeitem", { name: "src" }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "math.ts" }));
      yield* play.expect(HtmlLocator.role("tab", { name: /math\.ts/ })).toExist();
      yield* play.expect(Locator.text("export function clamp", { exact: false })).toExist();
      // The file tab takes the Files tab's place, with the tree beside it as apps/web's explorer.
      yield* play.expect(HtmlLocator.role("tab", { name: "Files" })).toBeAbsent();

      yield* play.type(HtmlLocator.label("Search codething-mvp files"), "usage");
      // The search waits for typing to pause before it asks the server.
      yield* TestClock.adjust("200 millis");
      yield* play.expect(HtmlLocator.role("treeitem", { name: "UsageView.ts" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Close math.ts" }));
      yield* play.expect(HtmlLocator.role("tab", { name: /math\.ts/ })).toBeAbsent();
    }).pipe(Effect.provide(panelApp)),
);

it.effect(
  "a cleared Files search doesn't bring its old matches back while the next one waits, as apps/web (#66977)",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      const search = HtmlLocator.label("Search codething-mvp files");
      yield* play.type(search, "usage");
      yield* TestClock.adjust("200 millis");
      yield* play.expect(HtmlLocator.role("treeitem", { name: "UsageView.ts" })).toExist();
      yield* play.type(search, "");
      yield* play.type(search, "u");
      // "u" still matches the old result's path, but that result was for another search.
      yield* play.expect(HtmlLocator.role("treeitem", { name: "UsageView.ts" })).toBeAbsent();
      yield* play.expect(HtmlLocator.role("treeitem", { name: "README.md" })).toExist();
    }).pipe(Effect.provide(panelApp)),
);

it.effect(
  "a folder picked from the Files search opens in the tree with its only-child folder, as apps/web (#67718)",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.type(HtmlLocator.label("Search codething-mvp files"), "dist");
      yield* TestClock.adjust("200 millis");
      yield* play.click(HtmlLocator.role("treeitem", { name: "packages/app/dist" }));
      // The only folder inside opens as its listing arrives, as a folder opened by hand, and
      // shares the row of the folders above it.
      yield* play
        .expect(HtmlLocator.role("treeitem", { name: "packages/app/dist/assets" }))
        .toExist();
      yield* play.expect(HtmlLocator.role("treeitem", { name: "index.js" })).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              shell: {
                threads: [
                  thread({
                    id: "thread-1",
                    projectId: "proj-1",
                    title: "Try Effect UI",
                    updatedAt: at("2026-01-01T03:00:00.000Z"),
                  }),
                ],
              },
              workspace: {
                files: {
                  "README.md": "# codething-mvp\n",
                  "packages/app/dist/assets/index.js": "export {};\n",
                },
                searches: { dist: ["packages/app/dist/"] },
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "the + button names its shortcut (#53210) and its menu opens a surface by letter; Markdown opens as source and images preview",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      const add = HtmlLocator.role("button", { name: "Add panel surface" });
      yield* play.fire(add, "focus", { focusVisible: true });
      yield* play
        .expect(Locator.attr("data-slot", "tooltip-popup"))
        .toHaveText(/^Add panel surface \((⌘|Ctrl\+)T\)$/);

      // The "+" menu opens a surface with the letter it shows, as apps/web's.
      yield* play.click(add);
      yield* play.press("d");
      yield* play.expect(HtmlLocator.role("tab", { name: "Diff" })).toExist();
      yield* play.click(HtmlLocator.role("tab", { name: "Files" }));

      // As apps/web, Markdown opens as source until the rendered view is picked.
      yield* play.click(HtmlLocator.role("treeitem", { name: "README.md" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Show rendered markdown" })).toExist();
      yield* play.expect(HtmlLocator.label("File contents")).toExist();
      yield* play.click(HtmlLocator.role("treeitem", { name: "assets" }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "logo.png" }));
      yield* play.expect(HtmlLocator.role("img", { name: "assets/logo.png" })).toExist();
    }).pipe(Effect.provide(panelApp)),
);

const pointer = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };
const readmeRead = Deferred.makeUnsafe<void>();

it.effect(
  "a file on this computer shows its download toast only once it takes longer than 300 ms (#61876)",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      const preparing = Locator.text("Downloading file…", { exact: false });
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "src" }));
      // A quick download finishes without the toast.
      yield* play.fire(HtmlLocator.role("treeitem", { name: "math.ts" }), "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Download" }));
      yield* play.expect(preparing).toBeAbsent();
      yield* TestClock.adjust("300 millis");
      yield* play.expect(preparing).toBeAbsent();
      assert.deepStrictEqual(
        (yield* TestFiles.downloads).map((file) => file.name),
        ["math.ts"],
      );
      // A slow one shows it after the wait, until the file is read.
      yield* play.fire(HtmlLocator.role("treeitem", { name: "README.md" }), "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Download" }));
      yield* TestClock.adjust("299 millis");
      yield* play.expect(preparing).toBeAbsent();
      yield* TestClock.adjust("1 millis");
      yield* play.expect(preparing).toExist();
      yield* Deferred.succeed(readmeRead, undefined);
      // The read done, the toast closes: it leaves through its exit transition.
      yield* play.expect(Locator.inside(Locator.attr("data-ending-style"), preparing)).toExist();
      assert.deepStrictEqual(
        (yield* TestFiles.downloads).map((file) => file.name),
        ["math.ts", "README.md"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              origin: "http://127.0.0.1:3773",
              shell: {
                threads: [
                  thread({
                    id: "thread-1",
                    projectId: "proj-1",
                    title: "Try Effect UI",
                    updatedAt: at("2026-01-01T03:00:00.000Z"),
                  }),
                ],
              },
              workspace: { files: FILES },
              attachments: {
                held: {
                  "src/math.ts": FILES["src/math.ts"],
                  "README.md": Effect.as(Deferred.await(readmeRead), FILES["README.md"]),
                },
              },
            },
          }),
          TestGlobalEvents.layer,
          TestFiles.layer,
        ),
      ),
    ),
);

const remoteRead = Deferred.makeUnsafe<void>();

it.effect(
  "a file on another machine shows its download toast as soon as it is clicked (#63722)",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      const downloading = Locator.text("Downloading file…", { exact: false });
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.fire(HtmlLocator.role("treeitem", { name: "README.md" }), "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Download" }));
      yield* play.expect(downloading).toExist();
      yield* Deferred.succeed(remoteRead, undefined);
      yield* play.expect(Locator.inside(Locator.attr("data-ending-style"), downloading)).toExist();
      assert.deepStrictEqual(
        (yield* TestFiles.downloads).map((file) => file.name),
        ["README.md"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              workspace: { files: FILES },
              attachments: {
                held: { "README.md": Effect.as(Deferred.await(remoteRead), FILES["README.md"]) },
              },
            },
          }),
          TestGlobalEvents.layer,
          TestFiles.layer,
        ),
      ),
    ),
);

it.effect("Download in a selected file's menu downloads every selected file (#65583)", () =>
  Effect.gen(function* () {
    const play = yield* openPanel;
    yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
    yield* play.click(HtmlLocator.role("treeitem", { name: "src" }));
    for (const name of ["math.ts", "README.md"]) {
      yield* play.fire(HtmlLocator.role("treeitem", { name }), "click", {
        ...pointer,
        button: 0,
        ...mod(),
      });
    }
    yield* play.fire(HtmlLocator.role("treeitem", { name: "README.md" }), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Download 2 files" }));
    // Browsers drop downloads that start back to back, so the second waits a moment.
    yield* TestClock.adjust("100 millis");
    yield* play.expect(Locator.text("Downloading", { exact: false })).toBeAbsent();
    assert.deepStrictEqual((yield* TestFiles.downloads).map((file) => file.name).toSorted(), [
      "README.md",
      "math.ts",
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          primary: {
            origin: "http://127.0.0.1:3773",
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
            workspace: { files: FILES },
            attachments: {
              held: { "src/math.ts": FILES["src/math.ts"], "README.md": FILES["README.md"] },
            },
          },
        }),
        TestGlobalEvents.layer,
        TestFiles.layer,
      ),
    ),
  ),
);

it.effect("a file tab's Save saves every file selected in its explorer, as apps/web (#65583)", () =>
  Effect.gen(function* () {
    const play = yield* openPanel;
    yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
    yield* play.click(HtmlLocator.role("treeitem", { name: "src" }));
    yield* play.click(HtmlLocator.role("treeitem", { name: "math.ts" }));
    yield* play.expect(HtmlLocator.role("tab", { name: /math\.ts/ })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Save file" })).toExist();
    yield* play.click(HtmlLocator.role("treeitem", { name: "math.ts" }));
    yield* play.fire(HtmlLocator.role("treeitem", { name: "README.md" }), "click", {
      ...pointer,
      button: 0,
      ...mod(),
    });
    const save = HtmlLocator.role("button", { name: "Save 2 files" });
    yield* play.expect(HtmlLocator.role("button", { name: "Save file" })).toBeAbsent();
    yield* play.click(save);
    yield* TestClock.adjust("100 millis");
    assert.deepStrictEqual((yield* TestFiles.downloads).map((file) => file.name).toSorted(), [
      "README.md",
      "math.ts",
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          primary: {
            origin: "http://127.0.0.1:3773",
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
            workspace: { files: FILES },
            attachments: {
              held: { "src/math.ts": FILES["src/math.ts"], "README.md": FILES["README.md"] },
            },
          },
        }),
        TestGlobalEvents.layer,
        TestFiles.layer,
      ),
    ),
  ),
);

it.effect(
  "a Cmd/Ctrl-click in an opened file's explorer adds to the open file's row, as apps/web's tree",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "src" }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "math.ts" }));
      yield* play.expect(HtmlLocator.role("tab", { name: /math\.ts/ })).toExist();
      yield* play.fire(HtmlLocator.role("treeitem", { name: "README.md" }), "click", {
        ...pointer,
        button: 0,
        ...mod(),
      });
      for (const name of ["math.ts", "README.md"]) {
        yield* play
          .expect(
            Locator.and(
              HtmlLocator.role("treeitem", { name }),
              Locator.attr("aria-selected", "true"),
            ),
          )
          .toExist();
      }
    }).pipe(Effect.provide(panelApp)),
);

const copied: Array<DesktopCopyFileInput> = [];

it.effect(
  "on desktop, Copy file in the Files tree and on an image puts the file itself on the clipboard",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "src" }));
      // A folder is no file to copy.
      yield* play.fire(HtmlLocator.role("treeitem", { name: "src" }), "contextmenu", pointer);
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Copy path" })).toExist();
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Copy file" })).toBeAbsent();
      yield* play.fire(HtmlLocator.role("treeitem", { name: "math.ts" }), "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Copy file" }));
      yield* play.expect(Locator.text("File copied", { exact: false })).toExist();
      // An image's own menu, as apps/web's MediaActions, copies it too.
      yield* play.click(HtmlLocator.role("treeitem", { name: "assets" }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "logo.png" }));
      yield* play.fire(
        HtmlLocator.role("img", { name: "assets/logo.png" }),
        "contextmenu",
        pointer,
      );
      yield* play.click(HtmlLocator.role("menuitem", { name: "Copy file" }));
      assert.deepStrictEqual(
        copied.map(({ path, name }) => ({ path, name })),
        [
          { path: "/workspace/codething-mvp/src/math.ts", name: "math.ts" },
          { path: "/workspace/codething-mvp/assets/logo.png", name: "logo.png" },
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            desktop: {
              copyFile: async (input) => {
                copied.push(input);
                return "copied";
              },
            },
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              workspace: { files: FILES },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("a desktop that cannot copy files offers no Copy file, as apps/web's canCopyFiles", () =>
  Effect.gen(function* () {
    const play = yield* openPanel;
    yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
    yield* play.click(HtmlLocator.role("treeitem", { name: "src" }));
    yield* play.fire(HtmlLocator.role("treeitem", { name: "math.ts" }), "contextmenu", pointer);
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Copy path" })).toExist();
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Copy file" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("treeitem", { name: "assets" }));
    yield* play.click(HtmlLocator.role("treeitem", { name: "logo.png" }));
    yield* play.fire(HtmlLocator.role("img", { name: "assets/logo.png" }), "contextmenu", pointer);
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Save image" })).toExist();
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Copy file" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          desktop: {},
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
            workspace: { files: FILES },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

const pageFrame = (play: { readonly root: { readonly container: TestHost.TestElement } }) =>
  Locator.query(
    play.root.container,
    Locator.and(Locator.tag("iframe"), Locator.attr("title", "page.html")),
  );

it.effect(
  "an open HTML page loads again once a dropped connection is back, as apps/web (#63166)",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      const { host } = (yield* PlayServers).primary;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "page.html" }));
      yield* play
        .expect(Locator.and(Locator.tag("iframe"), Locator.attr("title", "page.html")))
        .toExist();
      const before = pageFrame(play);
      assert.isDefined(before);

      // While the connection is away the page stays as it is.
      host.endpointBehavior().failSocketOpen = true;
      host.dropSockets();
      yield* TestClock.adjust("1 second");
      yield* play
        .expect(Locator.and(Locator.tag("iframe"), Locator.attr("title", "page.html")))
        .toExist();
      assert.strictEqual(pageFrame(play), before);

      // Back again, the frame may have been cut off mid-load, so it loads afresh.
      host.endpointBehavior().failSocketOpen = false;
      yield* TestClock.adjust("10 seconds");
      yield* play
        .expect(Locator.and(Locator.tag("iframe"), Locator.attr("title", "page.html")))
        .toExist();
      assert.notStrictEqual(pageFrame(play), before);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              workspace: { files: { "page.html": "<p>Hello</p>" } },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

const pdfPages = Locator.and(Locator.attr("role", "region"), Locator.attr("aria-label", "doc.pdf"));

/** Drops the connection, then lets it come back. */
const reconnect = Effect.gen(function* () {
  const { host } = (yield* PlayServers).primary;
  host.endpointBehavior().failSocketOpen = true;
  host.dropSockets();
  yield* TestClock.adjust("1 second");
  host.endpointBehavior().failSocketOpen = false;
  yield* TestClock.adjust("10 seconds");
});

it.effect(
  "the in-app PDF viewer loads again after a reconnect only if it had not loaded, as apps/web (#63166)",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "doc.pdf" }));
      yield* play.expect(pdfPages).toExist();
      const unloaded = Locator.query(play.root.container, pdfPages);
      assert.isDefined(unloaded);

      // Its download may have been cut off, so it starts again.
      yield* reconnect;
      yield* play.expect(pdfPages).toExist();
      assert.notStrictEqual(Locator.query(play.root.container, pdfPages), unloaded);

      // A loaded document keeps its place.
      yield* play.mounted(pdfPages, MountPdfPages, { _tag: "Loaded", pages: 3, zoom: null });
      yield* play.expect(Locator.text("1 / 3 pages", { exact: false })).toExist();
      const loaded = Locator.query(play.root.container, pdfPages);
      yield* reconnect;
      yield* play.expect(Locator.text("1 / 3 pages", { exact: false })).toExist();
      assert.strictEqual(Locator.query(play.root.container, pdfPages), loaded);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              workspace: { files: { "doc.pdf": "%PDF-1.4" } },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

const { thread: _clampThread, ...clampTurn } = Turns.projection;
const notesLinkApp = threadApp({
  url: "/local/thread-1",
  primary: {
    shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Notes thread" })] },
    workspace: { files: { "docs/notes.md": "# Notes\n\nThe second line.\n" } },
    threads: {
      timelines: {
        "thread-1": {
          projection: {
            ...clampTurn,
            runs: [Turns.run("run-1", 1, "completed", "msg-user")],
            visibleTurnItems: clampTurn.visibleTurnItems.map((row) =>
              row.sourceItemId === "answer-1"
                ? {
                    ...row,
                    item: {
                      ...row.item,
                      text: "See [notes](docs/notes.md#L3).",
                    } as typeof row.item,
                  }
                : row,
            ),
          },
        },
      },
    },
  },
});

it.effect(
  "Open in panel keeps the rendered Markdown picked over a line link's source, as apps/web (#64283)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("See", { exact: false })).toExist();
      yield* play.mounted(
        Locator.and(Locator.className("t3-chat-markdown"), Locator.text("See", { exact: false })),
        DrawChatMarkdown,
        {
          _tag: "chip",
          target: {
            anchorId: "t3-chat-file-label-1",
            path: "/workspace/codething-mvp/docs/notes.md",
            targetPath: "/workspace/codething-mvp/docs/notes.md:3",
            line: 3,
            column: null,
            isDirectory: false,
            relativePath: "docs/notes.md:3",
            media: null,
          },
          gesture: "open",
          x: 0,
          y: 0,
        },
      );
      // The line link shows the file's source at that line until the rendered view is picked.
      const dialog = HtmlLocator.role("dialog");
      yield* play.click(
        Locator.inside(dialog, HtmlLocator.role("button", { name: "Show rendered markdown" })),
      );
      yield* play
        .expect(
          Locator.inside(dialog, HtmlLocator.role("button", { name: "Show markdown source" })),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Open in panel" }));
      yield* play.expect(dialog).toBeAbsent();
      yield* play.expect(HtmlLocator.role("tab", { name: /notes\.md/ })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Show markdown source" })).toExist();
    }).pipe(Effect.provide(notesLinkApp)),
);

it.effect(
  "a chat link to a file in a folder named ~ opens the project file, not the home folder's, as apps/web (#64586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("See", { exact: false })).toExist();
      yield* play.mounted(
        Locator.and(Locator.className("t3-chat-markdown"), Locator.text("See", { exact: false })),
        DrawChatMarkdown,
        {
          _tag: "chip",
          target: {
            anchorId: "t3-chat-file-label-1",
            path: "/workspace/codething-mvp/~/notes.md",
            targetPath: "/workspace/codething-mvp/~/notes.md",
            line: null,
            column: null,
            isDirectory: false,
            relativePath: "~/notes.md",
            media: null,
          },
          gesture: "open",
          x: 0,
          y: 0,
        },
      );
      yield* play.expect(HtmlLocator.role("dialog")).toExist();
      const { reads } = (yield* PlayServers).primary.workspace;
      assert.deepStrictEqual(
        [...new Set(reads.map((read) => read.relativePath))],
        ["./~/notes.md"],
      );
    }).pipe(
      Effect.provide(
        threadApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Notes thread" })],
            },
            workspace: { files: { "~/notes.md": "# Notes\n" } },
            threads: {
              timelines: {
                "thread-1": {
                  projection: {
                    ...clampTurn,
                    runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                    visibleTurnItems: clampTurn.visibleTurnItems.map((row) =>
                      row.sourceItemId === "answer-1"
                        ? {
                            ...row,
                            item: {
                              ...row.item,
                              text: "See [notes](~/notes.md).",
                            } as typeof row.item,
                          }
                        : row,
                    ),
                  },
                },
              },
            },
          },
        }),
      ),
    ),
);

it.effect("a chat link to a Markdown file with no line opens it rendered, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("See", { exact: false })).toExist();
    yield* play.mounted(
      Locator.and(Locator.className("t3-chat-markdown"), Locator.text("See", { exact: false })),
      DrawChatMarkdown,
      {
        _tag: "chip",
        target: {
          anchorId: "t3-chat-file-label-1",
          path: "/workspace/codething-mvp/docs/notes.md",
          targetPath: "/workspace/codething-mvp/docs/notes.md",
          line: null,
          column: null,
          isDirectory: false,
          relativePath: "docs/notes.md",
          media: null,
        },
        gesture: "open",
        x: 0,
        y: 0,
      },
    );
    const dialog = HtmlLocator.role("dialog");
    yield* play
      .expect(Locator.inside(dialog, HtmlLocator.role("button", { name: "Show markdown source" })))
      .toExist();
  }).pipe(Effect.provide(notesLinkApp)),
);

it.effect(
  "a file in a folder named ~ goes into the prompt as a relative mention, not a home path, as apps/web (#64350)",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "~" }));
      yield* play.fire(HtmlLocator.role("treeitem", { name: "notes.md" }), "contextmenu", pointer);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Add to chat" }));
      assert.include(yield* editorValue, serializeComposerFileLink("./~/notes.md"));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              workspace: { files: { "~/notes.md": "# Notes\n" } },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "Go to file opens a file in a folder named ~ from the project, not the home folder, as apps/web (#64586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const search = HtmlLocator.label("Command palette search");
      yield* play.press("k", mod());
      yield* play.type(search, "go to file");
      yield* play.keydown(search, "Enter");
      yield* play.type(search, "notes");
      yield* play.expect(HtmlLocator.role("option", { name: /notes\.md/ })).toExist();
      yield* play.keydown(search, "Enter");
      yield* play.expect(HtmlLocator.role("tab", { name: /notes\.md/ })).toExist();
      const { reads } = (yield* PlayServers).primary.workspace;
      assert.deepStrictEqual(
        reads.map((read) => read.relativePath),
        ["./~/notes.md"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              workspace: {
                files: { "~/notes.md": "# Notes\n" },
                searches: { notes: ["~/notes.md"] },
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "Go to file shows the new project's files, not the previous one's, when the project changes while it is open, as apps/web (#66432)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const search = HtmlLocator.label("Command palette search");
      yield* play.press("k", mod());
      yield* play.type(search, "go to file");
      yield* play.keydown(search, "Enter");
      yield* play.type(search, "src");
      yield* play.expect(HtmlLocator.role("option", { name: /alpha\.ts/ })).toExist();
      yield* router.push(
        AppRoute.EnvironmentThread({
          params: {
            environmentId: EnvironmentId.make("local"),
            threadId: ThreadId.make("thread-2"),
          },
        }),
      );
      yield* play.expect(HtmlLocator.role("option", { name: /beta\.ts/ })).toExist();
      yield* play.expect(HtmlLocator.role("option", { name: /alpha\.ts/ })).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              shell: {
                projects: [
                  project({ id: "proj-1", title: "alpha", workspaceRoot: "/workspace/alpha" }),
                  project({ id: "proj-2", title: "beta", workspaceRoot: "/workspace/beta" }),
                ],
                threads: [
                  thread({ id: "thread-1", projectId: "proj-1", title: "Alpha work" }),
                  thread({ id: "thread-2", projectId: "proj-2", title: "Beta work" }),
                ],
              },
              workspace: {
                searchesIn: {
                  "/workspace/alpha": { src: ["src/alpha.ts"] },
                  "/workspace/beta": { src: ["src/beta.ts"] },
                },
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "Refresh workspace files reloads an open image or audio file that is unchanged, as apps/web (#70017)",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "assets" }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "logo.png" }));
      const image = HtmlLocator.role("img", { name: "assets/logo.png" });
      yield* play.expect(image).toHaveAttribute("src", /^(?!.*refresh=)/);

      // The same file at the same revision gets a new address, so the browser loads it again.
      yield* play.click(HtmlLocator.role("button", { name: "Refresh workspace files" }));
      yield* play.expect(image).toHaveAttribute("src", /[?&]refresh=1$/);
      yield* play.click(HtmlLocator.role("button", { name: "Refresh workspace files" }));
      yield* play.expect(image).toHaveAttribute("src", /[?&]refresh=2$/);

      // Audio and video mint their address the same way.
      yield* play.click(HtmlLocator.role("treeitem", { name: "clip.wav" }));
      const audio = HtmlLocator.label("assets/clip.wav");
      yield* play.expect(audio).toHaveAttribute("src", /^(?!.*refresh=)/);
      yield* play.click(HtmlLocator.role("button", { name: "Refresh workspace files" }));
      yield* play.expect(audio).toHaveAttribute("src", /[?&]refresh=1$/);
    }).pipe(Effect.provide(panelApp)),
);
