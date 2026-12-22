import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { FilesRequestError } from "../../services/FilesApi.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { FileBrowserNoDeps, SaveExpanded } from "./FileBrowser.ts";
import { AppClock } from "../../lib/appClock.ts";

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
    const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
    s.shared(AppClock, "2026-12-03T12:00:00.000Z");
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
    const s = yield* HtmlScene.make(FileBrowserNoDeps, props);
    s.shared(AppClock, "2026-12-03T12:00:00.000Z");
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
