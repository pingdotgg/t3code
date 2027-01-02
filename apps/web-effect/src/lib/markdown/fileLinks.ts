import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import {
  buildFileLinkParentSuffixByPath,
  fileLinkLabel,
  parseFileUrlHref,
  resolvePathLinkTarget,
  splitFilePathPosition,
} from "@t3tools/shared/fileLinks";
import {
  inlineCodeFilePathCandidate,
  isMarkdownFileLinkLabel,
  normalizeMarkdownLinkDestination,
  resolveMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import {
  isAbsolutePath,
  isWindowsAbsolutePath,
  isWindowsDrivePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import { isTerminalLinkActivation } from "@t3tools/terminal-ghostty/links";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { createElement, Folder } from "lucide";

import { fileTypeIconStyle } from "../../ui/fileTypeIcon.ts";
import { markdownDestination } from "./images.ts";

/** A link or code span naming a file or folder, resolved against the thread's checkout. */
export interface FileChip {
  /** The absolute path, without a position. */
  readonly filePath: string;
  /** The absolute path with its `:line:column` position, as written. */
  readonly targetPath: string;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  readonly endLine?: number | undefined;
  /** The path as written when the link is relative to the thread's folder, for apps/web's lookup. */
  readonly lookupPath?: string | undefined;
}

/** What a chip's menu and click act on. */
export const FileChipTarget = Schema.Struct({
  /** The chip element's id, which the menu anchors to. */
  anchorId: Schema.String,
  path: Schema.String,
  targetPath: Schema.String,
  line: Schema.NullOr(Schema.Number),
  column: Schema.NullOr(Schema.Number),
  isDirectory: Schema.Boolean,
  relativePath: Schema.NullOr(Schema.String),
  media: Schema.NullOr(Schema.Literals(["image", "video"])),
  lookupPath: Schema.optional(Schema.String),
});
export type FileChipTarget = typeof FileChipTarget.Type;

/** apps/web resolveMarkdownFileLinkMeta: a link or code span naming a file, resolved. */
export function resolveFileChip(
  source: string,
  cwd: string | undefined,
  baseDir = cwd,
  homeDirectory?: string,
): FileChip | null {
  const resolved = resolveMarkdownFileLink(source, cwd, baseDir, homeDirectory);
  if (resolved === null) return null;
  const { path, ...lines } = resolved.position;
  const lookup =
    !isAbsolutePath(resolved.sourcePath) &&
    baseDir !== undefined &&
    workspaceRelativeFilePath(baseDir, cwd) === ".";
  return {
    filePath: path,
    targetPath: resolved.targetPath,
    ...lines,
    ...(lookup ? { lookupPath: resolved.sourcePath } : {}),
  };
}

/** apps/web resolveInlineCodeFileLinkMeta: a code span that is a file path. */
export function resolveInlineCodeChip(
  codeText: string,
  cwd: string | undefined,
  homeDirectory?: string,
  baseDir = cwd,
): FileChip | null {
  const candidate = inlineCodeFilePathCandidate(codeText);
  return candidate === null ? null : resolveFileChip(candidate, cwd, baseDir, homeDirectory);
}

/** What the thread's host says about paths: see `MarkdownHostPaths`. */
export interface HostPaths {
  readonly windowsDrivePaths?: boolean | undefined;
  readonly homeDirectory?: string | undefined;
  /** A Markdown file's folder, which its relative links resolve from; else `cwd`. */
  readonly baseDir?: string | undefined;
}

/** apps/web's fileMarkdownBaseDir: the folder a Markdown file's relative links and images resolve from. */
export function fileMarkdownBaseDir(cwd: string, relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  // A backslash separates folders only on Windows; on POSIX it is part of a name.
  const lastSeparator = isWindowsAbsolutePath(cwd)
    ? Math.max(slash, relativePath.lastIndexOf("\\"))
    : slash;
  return lastSeparator >= 0
    ? resolvePathLinkTarget(relativePath.slice(0, lastSeparator + 1), cwd)
    : cwd;
}

/** A link written to a folder ends in a separator; apps/web asks the host, which costs a request. */
export const isDirectoryChip = (chip: FileChip) => /[\\/]$/.test(chip.filePath);

export function fileChipTarget(
  chip: FileChip,
  anchorId: string,
  cwd: string | undefined,
): FileChipTarget {
  const isDirectory = isDirectoryChip(chip);
  const relative = workspaceRelativeFilePath(chip.filePath, cwd);
  const media = isDirectory ? null : mediaKindFromPath(chip.filePath);
  return {
    anchorId,
    path: chip.filePath,
    targetPath: chip.targetPath,
    line: chip.line ?? null,
    column: chip.column ?? null,
    isDirectory,
    relativePath:
      relative === null
        ? null
        : `${relative}${chip.targetPath.slice(splitFilePathPosition(chip.targetPath).path.length)}`,
    media: media === "image" || media === "video" ? media : null,
    ...(chip.lookupPath === undefined ? {} : { lookupPath: chip.lookupPath }),
  };
}

const GENERIC_ICON_STYLE = fileTypeIconStyle("file.t3-no-such-language");
let chipCount = 0;

/**
 * apps/web MarkdownFileLink's ContextChip: the file's icon, or a folder, and its label in the chip
 * ink. With `interactive` it is a link a click opens; otherwise a button that opens its menu.
 */
export function fileChipElement(
  chip: FileChip,
  label: string,
  copyMarkdown: string,
  options: { readonly interactive: boolean; readonly resolve: M },
): HTMLElement {
  const element = options.interactive
    ? Object.assign(document.createElement("a"), { href: chip.targetPath })
    : Object.assign(document.createElement("button"), { type: "button" });
  chipCount += 1;
  element.id = `t3-chat-file-link-${chipCount}`;
  element.className = "t3-chat-file-link";
  element.dir = "ltr";
  element.title = chip.targetPath;
  element.dataset.markdownCopy = copyMarkdown;
  element.dataset.fileChip = "";
  if (!options.interactive) {
    element.setAttribute("aria-haspopup", "menu");
    element.setAttribute("aria-label", options.resolve(msg`File options for ${{ label }}`));
  }
  const icon = document.createElement("span");
  icon.className = "t3-chat-file-link-icon";
  icon.setAttribute("aria-hidden", "true");
  if (isDirectoryChip(chip)) {
    const svg = createElement(Folder, { width: "1em", height: "1em", "aria-hidden": "true" });
    svg.setAttribute("class", "text-muted-foreground");
    icon.append(svg);
  } else {
    icon.setAttribute("style", fileTypeIconStyle(chip.filePath) ?? GENERIC_ICON_STYLE ?? "");
  }
  const text = document.createElement("span");
  text.className = "t3-chat-file-link-label";
  text.textContent = label;
  element.append(icon, text);
  return element;
}

export interface FoundFileChip {
  readonly element: Element;
  readonly chip: FileChip;
  readonly copy: string;
  /**
   * Read aloud says this chip's file: a path in code, or a link labelled with its file. A link
   * with its own label is said by that label instead.
   */
  readonly spoken: boolean;
}

/** File links and file-path code spans in `node`, as apps/web's ChatMarkdown finds them. */
export function findFileChips(
  node: ParentNode,
  cwd: string | undefined,
  host: HostPaths = {},
): Array<FoundFileChip> {
  const found: Array<FoundFileChip> = [];
  for (const anchor of node.querySelectorAll("a[href]")) {
    if (anchor.closest("[data-assistant-citation]") !== null) continue;
    const raw = anchor.getAttribute("href") ?? "";
    const fileUrl = parseFileUrlHref(normalizeMarkdownLinkDestination(raw));
    const chip = resolveFileChip(
      fileUrl ? `${fileUrl.path}${fileUrl.hash}` : raw,
      cwd,
      host.baseDir ?? cwd,
      host.homeDirectory,
    );
    if (chip !== null) {
      const label = anchor.textContent ?? "";
      found.push({
        element: anchor,
        chip,
        // Drive paths keep backslash escapes literally, so character references stand in.
        copy: `[${label.replace(/[\\[\]]/g, (char) => `&#${char.charCodeAt(0)};`)}](${markdownDestination(raw)})`,
        spoken: isMarkdownFileLinkLabel(label, normalizeMarkdownLinkDestination(raw)),
      });
    }
  }
  for (const code of node.querySelectorAll(":not(pre) > code")) {
    // Code in a link's label is part of that link, so it is no chip and shares no label.
    if (code.closest("a") !== null) continue;
    const text = code.textContent ?? "";
    const chip = resolveInlineCodeChip(text, cwd, host.homeDirectory, host.baseDir ?? cwd);
    // On a host that cannot open drive paths, `C:\x` in code names a file on another machine.
    if (chip !== null && host.windowsDrivePaths === false && isWindowsDrivePath(chip.filePath)) {
      continue;
    }
    if (chip !== null) found.push({ element: code, chip, copy: `\`${text}\``, spoken: true });
  }
  return found;
}

/** The chips' labels: a basename, with parent folders where two chips share one. */
export function fileChipLabels(chips: ReadonlyArray<FileChip>): Array<string> {
  const suffixes = buildFileLinkParentSuffixByPath(chips.map((chip) => chip.filePath));
  return chips.map((chip) =>
    fileLinkLabel(
      {
        path: chip.filePath,
        ...(chip.line !== undefined ? { line: chip.line } : {}),
        ...(chip.column !== undefined ? { column: chip.column } : {}),
        ...(chip.endLine !== undefined ? { endLine: chip.endLine } : {}),
      },
      suffixes,
    ),
  );
}

export type FileChipGesture = "open" | "open-in-editor" | "menu";

/** apps/web MarkdownFileLink's click: the platform's link modifier opens the editor. */
export function fileChipGesture(event: MouseEvent, interactive: boolean): FileChipGesture {
  if (!interactive) return "menu";
  return isTerminalLinkActivation(event) ? "open-in-editor" : "open";
}

export type FileChipMenuAction =
  | "files"
  | "editor"
  | "reveal"
  | "preview"
  | "copy-relative"
  | "copy-full";

export function isFileChipMenuAction(value: string): value is FileChipMenuAction {
  return ["files", "editor", "reveal", "preview", "copy-relative", "copy-full"].includes(value);
}

export type RevealKind = "finder" | "file-explorer" | "files";

/** apps/web MarkdownFileLink's context menu; consumer-handled items only with `actions`. */
export function fileChipMenuItems(
  target: FileChipTarget,
  options: {
    readonly actions: boolean;
    readonly canPreview: boolean;
    readonly revealKind: RevealKind;
    readonly resolve: M;
  },
): Array<{ readonly value: FileChipMenuAction; readonly label: string }> {
  const m = options.resolve;
  const reveal =
    options.revealKind === "finder"
      ? m(msg("Reveal in Finder"))
      : options.revealKind === "file-explorer"
        ? m(msg("Reveal in File Explorer"))
        : m(msg("Reveal in Files"));
  return [
    ...(options.actions && !target.isDirectory && opensInFilesTab(target)
      ? [{ value: "files" as const, label: m(msg("Open in file viewer")) }]
      : []),
    ...(options.canPreview && target.media !== null
      ? [{ value: "preview" as const, label: m(msg("Preview media")) }]
      : []),
    ...(options.actions ? [{ value: "editor" as const, label: m(msg("Open in editor")) }] : []),
    ...(options.actions ? [{ value: "reveal" as const, label: reveal }] : []),
    ...(target.relativePath !== null
      ? [{ value: "copy-relative" as const, label: m(msg("Copy relative path")) }]
      : []),
    { value: "copy-full" as const, label: m(msg("Copy full path")) },
  ];
}

/**
 * The right panel's Files tab reads the thread's workspace, so only a path inside it opens
 * there; anything else (another worktree, /tmp) opens in the editor, as apps/web gates it.
 */
export function opensInFilesTab(target: FileChipTarget): boolean {
  return target.relativePath !== null;
}

/** The text a copy item writes, in the host's path style. */
export function fileChipCopyText(target: FileChipTarget, which: "relative" | "full"): string {
  const value =
    which === "relative" && target.relativePath !== null ? target.relativePath : target.targetPath;
  return formatFilePathForClipboard(value, target.path);
}
