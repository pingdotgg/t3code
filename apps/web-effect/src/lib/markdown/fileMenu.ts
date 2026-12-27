import { msg, type M } from "gt-i18n";

import { fileChipMenuItems, type FileChipTarget, type RevealKind } from "./fileLinks.ts";

export const withoutTrailingSeparator = (path: string) =>
  path.length > 1 ? path.replace(/[\\/]+$/, "") : path;

// apps/web isBrowserPreviewFile: what the integrated browser can show.
const isBrowserPreviewFile = (path: string) => /\.(?:html?|pdf)$/i.test(path);

export interface FileMenuContext {
  /** The owner handles the chip's events: open, reveal, and the integrated browser. */
  readonly actions: boolean;
  readonly canPreview: boolean;
  readonly revealKind: RevealKind;
  /** The owner can show files in the thread's integrated browser. */
  readonly canOpenInBrowser: boolean;
  /** The thread's folder, which a download reads the file from. */
  readonly cwd: string | undefined;
  /** apps/web opens a `.app` bundle on macOS as an app; it is no file to save. */
  readonly macHost: boolean;
  /** The desktop app can put the file itself on the clipboard; a browser tab cannot. */
  readonly canCopyFiles: boolean;
  readonly resolve: M;
}

/**
 * apps/web MarkdownFileLink's menu: `fileChipMenuItems`, with "Open in integrated browser" before
 * the reveal item, "Download" before the copy items and desktop's "Copy file" last.
 */
export function fileMenuItems(
  target: FileChipTarget,
  context: FileMenuContext,
): ReadonlyArray<{ readonly value: string; readonly label: string }> {
  const m = context.resolve;
  const path = withoutTrailingSeparator(target.path);
  const canOpenInBrowser =
    context.actions && context.canOpenInBrowser && isBrowserPreviewFile(path);
  const canDownload =
    context.actions &&
    context.cwd !== undefined &&
    !target.isDirectory &&
    !(context.macHost && path.endsWith(".app"));
  const items = fileChipMenuItems(target, context);
  const copyAt = items.findIndex(
    (item) => item.value === "copy-relative" || item.value === "copy-full",
  );
  const revealAt = items.findIndex((item) => item.value === "reveal");
  const browserAt = revealAt === -1 ? copyAt : revealAt;
  return [
    ...items.slice(0, browserAt),
    ...(canOpenInBrowser
      ? [{ value: "open-in-browser", label: m(msg("Open in integrated browser")) }]
      : []),
    ...items.slice(browserAt, copyAt),
    ...(canDownload
      ? [{ value: "download", label: m(msg({ context: "verb, saves a file" })`Download`) }]
      : []),
    ...items.slice(copyAt),
    ...(canDownload && context.canCopyFiles
      ? [{ value: "copy-file", label: m(msg("Copy file")) }]
      : []),
  ];
}

/** apps/web: "Open diff" right after "Preview media", before the editor, when a turn changed it. */
export const withOpenDiff = (
  items: ReadonlyArray<{ readonly value: string; readonly label: string }>,
  diff: boolean,
  m: M,
): ReadonlyArray<{ readonly value: string; readonly label: string }> => {
  if (!diff) return items;
  const at = Math.max(
    0,
    items.findIndex((item) => item.value === "editor"),
  );
  return [
    ...items.slice(0, at),
    { value: "open-in-diff", label: m(msg("Open diff")) },
    ...items.slice(at),
  ];
};
