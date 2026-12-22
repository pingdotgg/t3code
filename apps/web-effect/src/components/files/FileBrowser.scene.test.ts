import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the tree's kit list
import { VirtualList, VirtualListEvents } from "effect/ui/kit";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { vi } from "vite-plus/test";

import { PersistStoredValue } from "../../lib/storage.ts";
import { FilesRequestError } from "../../services/FilesApi.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  FileBrowserEvents,
  FileBrowserMessage,
  FileBrowserNoDeps,
  SaveExpanded,
} from "./FileBrowser.ts";

const props = {
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  projectName: "codething-mvp",
  selectedPath: "",
  editor: "cursor",
} as const;

const at = (directoryPath: string) => ({
  environmentId: memoryEnvironmentId,
  cwd: props.cwd,
  directoryPath,
});

const root = {
  entries: [
    { path: "src", kind: "directory", ignored: false },
    { path: "README.md", kind: "file", ignored: false },
  ],
  truncated: false,
} as const;

interface Recorded {
  readonly current: {
    readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>;
    readonly queryInfo: () => ReadonlyArray<{ readonly name: string; readonly args: unknown }>;
  };
}

const searchArgs = (s: Recorded) =>
  s.current.queryInfo().find((info) => info.name === "search")?.args;

/** The ref key of the first pending Command, which a focus names. */
const focusedRef = (s: Recorded) => {
  const args = s.current.pending[0]?.command.args;
  return Predicate.hasProperty(args, "ref") && Predicate.hasProperty(args.ref, "key")
    ? args.ref.key
    : undefined;
};

it.effect("a folder that can no longer be read closes instead of failing the tree", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
    s.loaded("dirs", at(""), root).click(HtmlLocator.role("treeitem", { name: "src" }));
    // Saving which folders are open is not what this covers.
    s.resolve(SaveExpanded, Component.noop)
      .expect(HtmlLocator.role("treeitem", { name: "src" }))
      .toHaveAttribute("aria-expanded", "true")
      .loadFailed(
        "dirs",
        at("src"),
        new FilesRequestError({ operation: "listEntries", target: "src", cause: "gone" }),
      )
      .expect(HtmlLocator.role("treeitem", { name: "src" }))
      .toHaveAttribute("aria-expanded", "false")
      .expect(HtmlLocator.role("button", { name: /Click to retry/ }))
      .toBeAbsent();
  }),
);

it.effect("arrow keys focus the next row by its ref, again after a paint if it was culled", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
    s.loaded("dirs", at(""), root).keydown(
      HtmlLocator.role("treeitem", { name: "src" }),
      "ArrowDown",
    );
    assert.strictEqual(focusedRef(s), "FileBrowserRow[README.md]");
    s.resolve(HtmlCommand.Focus, { found: false })
      .expectExact(HtmlCommand.WaitForPaint)
      .resolve(HtmlCommand.WaitForPaint, undefined);
    assert.strictEqual(focusedRef(s), "FileBrowserRow[README.md]");
    s.resolve(HtmlCommand.Focus, { found: true }).expectNone();
  }),
);

it.effect("search asks only for a typed query, and the tree shows until it answers", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
    s.loaded("dirs", at(""), root);
    assert.isUndefined(searchArgs(s));
    s.type(HtmlLocator.label("Search codething-mvp files"), "  math ");
    assert.deepStrictEqual(searchArgs(s), {
      environmentId: memoryEnvironmentId,
      cwd: props.cwd,
      query: "math",
    });
    s.expect(HtmlLocator.role("treeitem", { name: "README.md" }))
      .toExist()
      .loaded("search", {
        entries: [{ path: "src/math.ts", kind: "file", ignored: false }],
        truncated: false,
      })
      .expect(HtmlLocator.role("treeitem", { name: "math.ts" }))
      .toExist()
      .expect(HtmlLocator.role("treeitem", { name: "README.md" }))
      .toBeAbsent();
  }),
);

it.effect("a reveal request clears the search and selects the file, again for the same path", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBrowserNoDeps, { ...props, selectedPath: "README.md" });
    const search = HtmlLocator.label("Search codething-mvp files");
    s.loaded("dirs", at(""), root)
      .type(search, "math")
      .keepPending("search")
      .props({ ...props, selectedPath: "README.md", revealRequest: { seq: 1, path: "README.md" } })
      .subscription(
        "reveal-request::1",
        FileBrowserMessage.RequestedReveal({ path: "README.md", explicit: true }),
      )
      .expect(search)
      .toHaveValue("")
      .expect(HtmlLocator.role("treeitem", { name: "README.md" }))
      .toHaveAttributes({ "aria-selected": "true", tabindex: "0" });
  }),
);

it.effect("expand all skips ignored folders and keeps opening folders as they list", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
    s.loaded("dirs", at(""), {
      entries: [
        { path: "node_modules", kind: "directory", ignored: true },
        { path: "src", kind: "directory", ignored: false },
      ],
      truncated: false,
    }).click(HtmlLocator.role("button", { name: "Expand all folders" }));
    s.resolve(SaveExpanded, Component.noop)
      .expect(HtmlLocator.role("treeitem", { name: "node_modules" }))
      .toHaveAttribute("aria-expanded", "false")
      .loaded("dirs", at("src"), {
        entries: [{ path: "src/app", kind: "directory", ignored: false }],
        truncated: false,
      })
      // Pierre's flattened row: `src` holds only `app`, so they share one open row.
      .expect(HtmlLocator.role("treeitem", { name: "src/app" }))
      .toHaveAttributes({ "aria-expanded": "true" })
      .expect(HtmlLocator.role("treeitem", { name: "src/app" }))
      .toHaveText("src/app")
      .resolve(SaveExpanded, Component.noop)
      .keepPending("dirs");
  }),
);

it.effect("Escape clears the search, then leaves the field, and waits out an IME", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
    const search = HtmlLocator.label("Search codething-mvp files");
    s.loaded("dirs", at(""), root)
      .type(search, "math")
      .keepPending("search")
      .keydown(search, "Escape", { composing: true })
      .expectIgnored()
      .expect(search)
      .toHaveValue("math")
      .keydown(search, "Escape")
      .expect(search)
      .toHaveValue("")
      .keydown(search, "Escape")
      .expectExact(HtmlCommand.Blur)
      .resolve(HtmlCommand.Blur, { found: true });
  }),
);

it.effect("a file tab's explorer gives panel focus to the open file's row, never the search", () =>
  Effect.gen(function* () {
    const search = HtmlLocator.label("Search codething-mvp files");
    const opened = yield* HtmlScene.make(FileBrowserNoDeps, {
      ...props,
      selectedPath: "README.md",
    });
    // apps/web keeps the opened row focused; until it lists, nothing claims the panel's focus.
    opened
      .expect(search)
      .toHaveAttribute("data-workspace-focus-default", false)
      .loaded("dirs", at(""), root)
      .expect(HtmlLocator.role("treeitem", { name: "README.md" }))
      .toHaveAttribute("data-workspace-focus-default", "")
      .expect(search)
      .toHaveAttribute("data-workspace-focus-default", false);
    const empty = yield* HtmlScene.make(FileBrowserNoDeps, props);
    empty.expect(search).toHaveAttribute("data-workspace-focus-default", "").keepPending("dirs");
  }),
);

it.effect(
  "the folders apps/web left open for a workspace open here, kept in its key and shape",
  () =>
    Effect.gen(function* () {
      // As apps/web's fileTreeExpansion saves it: folders named with a trailing slash.
      const values = new Map([
        [
          "t3code.fileTreeExpandedDirectories",
          JSON.stringify([
            { root: `${memoryEnvironmentId}:${props.cwd}`, paths: ["src/"] },
            { root: "other:/elsewhere", paths: ["lib/"] },
          ]),
        ],
      ]);
      vi.stubGlobal("window", {
        localStorage: {
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, value: string) => void values.set(key, value),
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
      s.loaded("dirs", at(""), root)
        .expect(HtmlLocator.role("treeitem", { name: "src" }))
        .toHaveAttribute("aria-expanded", "true")
        .keepPending("dirs");

      yield* SaveExpanded.make({
        root: `${memoryEnvironmentId}:${props.cwd}`,
        paths: ["src/", "src/app/"],
      }).effect;
      assert.deepStrictEqual(JSON.parse(values.get("t3code.fileTreeExpandedDirectories") ?? ""), [
        { root: `${memoryEnvironmentId}:${props.cwd}`, paths: ["src/", "src/app/"] },
        { root: "other:/elsewhere", paths: ["lib/"] },
      ]);
    }).pipe(Effect.scoped),
);

it.effect("a click opens a file as a preview tab, and a double click keeps it open", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
    const readme = HtmlLocator.role("treeitem", { name: "README.md" });
    s.loaded("dirs", at(""), root)
      .click(readme)
      .emitted(FileBrowserEvents.RequestedOpenFile({ path: "README.md", preview: true }))
      .resolve(PersistStoredValue, Component.noop)
      .fire(readme, "dblclick", {})
      .emitted(FileBrowserEvents.RequestedOpenFile({ path: "README.md", preview: false }));
  }),
);

it.effect(
  "a file under a folder literally named ~ opens workspace-relative, as apps/web (#61666)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
      const folder = HtmlLocator.role("treeitem", { name: "~" });
      s.loaded("dirs", at(""), {
        entries: [{ path: "~", kind: "directory", ignored: false }],
        truncated: false,
      }).click(folder);
      s.resolve(SaveExpanded, Component.noop)
        .loaded("dirs", at("~"), {
          entries: [{ path: "~/notes.txt", kind: "file", ignored: false }],
          truncated: false,
        })
        .click(HtmlLocator.role("treeitem", { name: "notes.txt" }))
        .emitted(FileBrowserEvents.RequestedOpenFile({ path: "./~/notes.txt", preview: true }))
        .resolve(PersistStoredValue, Component.noop);
    }),
);

it.effect("a file tab's explorer starts where the tree that opened the file was scrolled", () =>
  Effect.gen(function* () {
    // The tab's explorer is a new tree; apps/web keeps one, so the row a double click's first
    // press opened must still be under the pointer for its second press.
    const stored = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
        removeItem: (key: string) => stored.delete(key),
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const scrolled = {
      first: 20,
      last: 40,
      atStart: false,
      atEnd: false,
      offset: 480,
      height: 400,
      length: 2_000,
    };

    const files = yield* HtmlScene.make(FileBrowserNoDeps, props);
    files
      .loaded("dirs", at(""), root)
      .childEmit(VirtualList, VirtualListEvents.Scrolled({ ...scrolled, scrolling: false }))
      .click(HtmlLocator.role("treeitem", { name: "README.md" }))
      .emitted(FileBrowserEvents.RequestedOpenFile({ path: "README.md", preview: true }));
    const write = files.pending.at(-1)?.command.args as {
      key: string;
      value: string;
      area: string;
    };
    assert.strictEqual(write.key, `t3code.effect.fileTree.opening.${props.cwd}`);
    assert.strictEqual(write.area, "session");
    const opening = JSON.parse(write.value) as { offset: number; path: string; at: number };
    assert.deepStrictEqual(
      { offset: opening.offset, path: opening.path },
      { offset: 480, path: "README.md" },
    );
    // A scene settles the write without running it; this is the write it makes.
    files.resolve(PersistStoredValue, Component.noop);
    stored.set(`t3code.effect.fileTree.opening.${props.cwd}`, write.value);

    // The explorer starts at that offset, and its mount reveal leaves the opened row in place.
    const explorer = yield* Story.make(FileBrowserNoDeps, { ...props, selectedPath: "README.md" });
    explorer
      .loaded("dirs", at(""), root)
      .send(FileBrowserMessage.RequestedReveal({ path: "README.md", explicit: false }));
    assert.strictEqual(explorer.model.restoredOffset, 480);
    assert.strictEqual(explorer.model.scrollRequest, 0);

    // Its rows are not drawn yet, so the double click's second press lands on the tree itself;
    // it keeps the tab, as apps/web's one tree does. A late press is a click of its own.
    explorer.send(FileBrowserMessage.DoubleClickedTree({ at: opening.at + 2_000 }));
    assert.strictEqual(explorer.model.openedAt, opening.at);
    explorer
      .send(FileBrowserMessage.DoubleClickedTree({ at: opening.at + 120 }))
      .emitted(FileBrowserEvents.RequestedOpenFile({ path: "README.md", preview: false }));
  }),
);

it.effect("Ctrl+F focuses the file search on a non-Latin layout too", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
    // The browser's root listens for the shortcut wherever focus is inside it.
    const browser = Locator.and(Locator.className("flex-col"), Locator.className("bg-background"));
    // A Russian layout's KeyF types "а".
    s.loaded("dirs", at(""), root).keydown(browser, "а", { ctrl: true, code: "KeyF" });
    assert.strictEqual(focusedRef(s), "FileBrowserSearch");
    s.resolve(HtmlCommand.Focus, { found: true });
  }),
);
