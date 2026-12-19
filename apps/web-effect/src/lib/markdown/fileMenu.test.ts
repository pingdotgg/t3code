import { assert, it } from "@effect/vitest";

import { messagesFor } from "../../i18n/messages.ts";
import type { FileChipTarget } from "./fileLinks.ts";
import { fileMenuItems, type FileMenuContext } from "./fileMenu.ts";

const page: FileChipTarget = {
  anchorId: "chip-1",
  path: "/repo/docs/report.html",
  targetPath: "/repo/docs/report.html",
  line: null,
  column: null,
  isDirectory: false,
  relativePath: "docs/report.html",
  media: null,
};

const owner: FileMenuContext = {
  actions: true,
  canPreview: true,
  revealKind: "finder",
  canOpenInBrowser: true,
  cwd: "/repo",
  macHost: true,
  resolve: messagesFor("en"),
};

const values = (target: FileChipTarget, context: FileMenuContext) =>
  fileMenuItems(target, context).map((item) => item.value);

it("offers the integrated browser and Download where apps/web's file menu does", () => {
  assert.deepStrictEqual(values(page, owner), [
    "files",
    "editor",
    "open-in-browser",
    "reveal",
    "download",
    "copy-relative",
    "copy-full",
  ]);
  // Only HTML and PDF open in the browser, a folder or a macOS app saves nothing, and a viewer
  // whose owner handles no actions gets neither.
  assert.notInclude(values({ ...page, path: "/repo/src/main.ts" }, owner), "open-in-browser");
  assert.notInclude(values({ ...page, path: "/repo/src", isDirectory: true }, owner), "download");
  assert.notInclude(values({ ...page, path: "/Applications/Demo.app" }, owner), "download");
  assert.deepStrictEqual(values(page, { ...owner, actions: false }), [
    "copy-relative",
    "copy-full",
  ]);
});
