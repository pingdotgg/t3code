import * as Component from "effect/ui/Component";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { DesktopCopyFile, DesktopWindow } from "../../lib/desktop.ts";
import { PersistStoredValue } from "../../lib/storage.ts";
import { FilesRequestError } from "../../services/FilesApi.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import {
  FileBrowserEvents,
  FileBrowserMessage,
  FileBrowserNoDeps,
  SaveExpanded,
  StampFilePress,
  StampTreeDoubleClick,
} from "./FileBrowser.ts";

const props = {
  environmentId: LOCAL_ENVIRONMENT_ID,
  cwd: "/workspace/codething-mvp",
  projectName: "codething-mvp",
  selectedPath: "",
  editor: "cursor",
} as const;

const at = (directoryPath: string) => ({
  environmentId: LOCAL_ENVIRONMENT_ID,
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

it.effect("a folder that can no longer be read closes instead of failing the tree", () =>
  Effect.gen(function* () {
    const s = (yield* HtmlScene.make(FileBrowserNoDeps, props))
      .shared(DesktopWindow, false)
      .shared(DesktopCopyFile, false)
      .keepPending("clientHost");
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

it.effect("expand all skips ignored folders and keeps opening folders as they list", () =>
  Effect.gen(function* () {
    const s = (yield* HtmlScene.make(FileBrowserNoDeps, props))
      .shared(DesktopWindow, false)
      .shared(DesktopCopyFile, false)
      .keepPending("clientHost");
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

// A file row's press opens its file in a new tab whose tree has yet to draw that row, so the second
// press of a double click lands on the tree; its gap is told on Effect's clock, as the press's was.
it.effect("a double click's second press on the tree keeps the file open only within 500 ms", () =>
  Effect.gen(function* () {
    const s = (yield* HtmlScene.make(FileBrowserNoDeps, props))
      .shared(DesktopWindow, false)
      .shared(DesktopCopyFile, false)
      .keepPending("clientHost");
    s.loaded("dirs", at(""), root)
      .click(HtmlLocator.role("treeitem", { name: "README.md" }))
      .emitted(FileBrowserEvents.ChangedSelectedFiles({ paths: ["README.md"] }))
      .expectExact(StampFilePress)
      .resolve(
        StampFilePress,
        FileBrowserMessage.StampedFilePress({ path: "README.md", offset: 0, at: 10_000 }),
      )
      .emitted(FileBrowserEvents.RequestedOpenFile({ path: "README.md", preview: true }));
    // The opened tab's tree starts from the saved opening, with that press's time.
    assert.include(JSON.stringify(s.pending[0]?.command), String.raw`\"at\":10000`);
    s.resolve(PersistStoredValue, Component.noop);

    const opened = yield* Story.make(FileBrowserNoDeps, { ...props, selectedPath: "README.md" });
    opened
      .given((model) => ({ ...model, openedAt: 10_000 }))
      .keepPending("dirs")
      .keepPending("clientHost")
      .send(FileBrowserMessage.DoubleClickedTree())
      .resolve(StampTreeDoubleClick, FileBrowserMessage.StampedTreeDoubleClick({ at: 10_400 }))
      .emitted(FileBrowserEvents.RequestedOpenFile({ path: "README.md", preview: false }));

    // A press on the tree long after the file opened is two clicks, not a double click.
    const later = yield* Story.make(FileBrowserNoDeps, { ...props, selectedPath: "README.md" });
    later
      .given((model) => ({ ...model, openedAt: 10_000 }))
      .keepPending("dirs")
      .keepPending("clientHost")
      .send(FileBrowserMessage.DoubleClickedTree())
      .resolve(StampTreeDoubleClick, FileBrowserMessage.StampedTreeDoubleClick({ at: 30_000 }));
    assert.strictEqual(later.model.openedAt, 10_000);
  }),
);

it.effect(
  "a file under a folder literally named ~ opens workspace-relative, as apps/web (#61666)",
  () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(FileBrowserNoDeps, props))
        .shared(DesktopWindow, false)
        .shared(DesktopCopyFile, false)
        .keepPending("clientHost");
      s.loaded("dirs", at(""), {
        entries: [{ path: "~", kind: "directory", ignored: false }],
        truncated: false,
      }).click(HtmlLocator.role("treeitem", { name: "~" }));
      s.resolve(SaveExpanded, Component.noop)
        .loaded("dirs", at("~"), {
          entries: [{ path: "~/notes.txt", kind: "file", ignored: false }],
          truncated: false,
        })
        .click(HtmlLocator.role("treeitem", { name: "notes.txt" }))
        .emitted(FileBrowserEvents.ChangedSelectedFiles({ paths: ["./~/notes.txt"] }))
        .resolve(
          StampFilePress,
          FileBrowserMessage.StampedFilePress({ path: "~/notes.txt", offset: 0, at: 10_000 }),
        )
        .emitted(FileBrowserEvents.RequestedOpenFile({ path: "./~/notes.txt", preview: true }))
        .resolve(PersistStoredValue, Component.noop);
    }),
);
