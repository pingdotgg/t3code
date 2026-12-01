import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import {
  getResolvedOrResolveTheme,
  hasResolvedThemes,
  parseDiffFromFile,
  registerCustomTheme,
  resolveTheme,
} from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs/types";
import type { ThemeSyntax } from "@t3tools/shared/themePalettes";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { m, type MessageResolver } from "../i18n/messages";
import {
  getAppliedThemeSyntax,
  notifyThemeSyntaxListeners,
  subscribeToThemeSyntax,
} from "../themePalette";
import { READABLE_LIGHT_THEME_NAME } from "./readableSyntaxTheme";

// Light mode uses a darker pierre-light so syntax stays readable on every code surface.
export const DIFF_THEME_NAMES = {
  light: READABLE_LIGHT_THEME_NAME,
  dark: "pierre-dark",
} as const;

export type DiffThemeName = string;

const syntaxThemeNames = new WeakMap<ThemeSyntax, string>();
const registeredSyntaxThemes = new Set<string>();
const loadingSyntaxThemes = new Set<string>();

// Highlights caches a palette by name, and a re-imported theme keeps its id, so the name follows
// the colors.
function syntaxThemeName(theme: "light" | "dark", syntax: ThemeSyntax): string {
  const known = syntaxThemeNames.get(syntax);
  if (known) return known;
  const name = `t3-syntax-${theme}-${fnv1a32(JSON.stringify(syntax)).toString(36)}`;
  syntaxThemeNames.set(syntax, name);
  return name;
}

// Imported syntax colors become a Highlights palette once it resolves; until then code keeps Pierre.
export function resolveDiffThemeName(theme: "light" | "dark"): DiffThemeName {
  const syntax = getAppliedThemeSyntax(theme);
  if (!syntax) return DIFF_THEME_NAMES[theme];
  const name = syntaxThemeName(theme, syntax);
  if (hasResolvedThemes([name], "highlights")) return name;
  if (!registeredSyntaxThemes.has(name)) {
    registeredSyntaxThemes.add(name);
    registerCustomTheme(
      name,
      async () => {
        const base = await getResolvedOrResolveTheme(DIFF_THEME_NAMES[theme], "highlights");
        if (!base.zed) throw new Error(`${DIFF_THEME_NAMES[theme]} has no Highlights palette`);
        const foreground = syntax.foreground?.color;
        return {
          ...base.zed,
          name,
          style: {
            ...base.zed.style,
            ...(foreground ? { "editor.foreground": foreground } : {}),
            syntax,
          },
        };
      },
      "zed",
    );
  }
  if (!loadingSyntaxThemes.has(name)) {
    loadingSyntaxThemes.add(name);
    // A failed load is forgotten, so the next read tries again, as Pierre's own loaders do.
    resolveTheme(name, "highlights")
      .then(notifyThemeSyntaxListeners, (cause: unknown) =>
        console.error(`Could not load the ${name} code theme.`, cause),
      )
      .finally(() => loadingSyntaxThemes.delete(name));
  }
  return DIFF_THEME_NAMES[theme];
}

export function useDiffThemeName(theme: "light" | "dark"): DiffThemeName {
  return useSyncExternalStore(subscribeToThemeSyntax, () => resolveDiffThemeName(theme));
}

const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const SECONDARY_HASH_SEED = 0x9e3779b9;
const SECONDARY_HASH_MULTIPLIER = 0x85ebca6b;

export function fnv1a32(
  input: string,
  seed = FNV_OFFSET_BASIS_32,
  multiplier = FNV_PRIME_32,
): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, multiplier) >>> 0;
  }
  return hash >>> 0;
}

function buildPatchCacheKey(patch: string, scope = "diff-panel"): string {
  const primary = fnv1a32(patch, FNV_OFFSET_BASIS_32, FNV_PRIME_32).toString(36);
  const secondary = fnv1a32(patch, SECONDARY_HASH_SEED, SECONDARY_HASH_MULTIPLIER).toString(36);
  return `${scope}:${patch.length}:${primary}:${secondary}`;
}

export type RenderablePatch =
  | {
      kind: "files";
      files: FileDiffMetadata[];
      sourceFiles: FileDiffMetadata[];
    }
  | {
      kind: "raw";
      text: string;
      reason: string;
    };

export interface DiffLineStat {
  additions: number;
  deletions: number;
}

export function getDiffLineStat(files: ReadonlyArray<FileDiffMetadata>): DiffLineStat {
  return files.reduce<DiffLineStat>(
    (total, file) => {
      for (const hunk of file.hunks) {
        total.additions += hunk.additionLines;
        total.deletions += hunk.deletionLines;
      }

      return total;
    },
    { additions: 0, deletions: 0 },
  );
}

interface RenderablePatchOptions {
  ignoreWhitespace?: boolean;
  /** Compact Pierre source offsets for partial-patch rows; retain collapsedBefore for separators. */
  compactPartialHunkOffsets?: boolean;
}

function hideWhitespaceChanges(file: FileDiffMetadata): FileDiffMetadata {
  let splitDelta = 0;
  let unifiedDelta = 0;
  const hunks = file.hunks.map((hunk) => {
    const oldContents = file.deletionLines
      .slice(hunk.deletionLineIndex, hunk.deletionLineIndex + hunk.deletionCount)
      .map((line) => `${line.replace(/\s/g, "")}\n`)
      .join("");
    const newContents = file.additionLines
      .slice(hunk.additionLineIndex, hunk.additionLineIndex + hunk.additionCount)
      .map((line) => `${line.replace(/\s/g, "")}\n`)
      .join("");
    const filtered = parseDiffFromFile(
      { name: file.name, contents: oldContents },
      { name: file.name, contents: newContents },
      { context: Infinity },
    ).hunks[0];
    const next = {
      ...hunk,
      additionLines: filtered?.additionLines ?? 0,
      deletionLines: filtered?.deletionLines ?? 0,
      hunkContent: filtered
        ? filtered.hunkContent.map((content) => ({
            ...content,
            additionLineIndex: content.additionLineIndex + hunk.additionLineIndex,
            deletionLineIndex: content.deletionLineIndex + hunk.deletionLineIndex,
          }))
        : [
            {
              type: "context" as const,
              lines: hunk.additionCount,
              additionLineIndex: hunk.additionLineIndex,
              deletionLineIndex: hunk.deletionLineIndex,
            },
          ],
      splitLineStart: hunk.splitLineStart + splitDelta,
      unifiedLineStart: hunk.unifiedLineStart + unifiedDelta,
      splitLineCount: filtered?.splitLineCount ?? hunk.additionCount,
      unifiedLineCount: filtered?.unifiedLineCount ?? hunk.additionCount,
    };
    splitDelta += next.splitLineCount - hunk.splitLineCount;
    unifiedDelta += next.unifiedLineCount - hunk.unifiedLineCount;
    return next;
  });
  return {
    ...file,
    hunks,
    splitLineCount: file.splitLineCount + splitDelta,
    unifiedLineCount: file.unifiedLineCount + unifiedDelta,
    ...(file.cacheKey ? { cacheKey: `${file.cacheKey}:ignore-whitespace` } : {}),
  };
}

function compactPartialHunkOffsets(file: FileDiffMetadata): FileDiffMetadata {
  if (!file.isPartial) return file;

  let splitLineStart = 0;
  let unifiedLineStart = 0;
  const hunks = file.hunks.map((hunk) => {
    const compactHunk = {
      ...hunk,
      splitLineStart,
      unifiedLineStart,
    };
    splitLineStart += hunk.splitLineCount;
    unifiedLineStart += hunk.unifiedLineCount;
    return compactHunk;
  });

  return {
    ...file,
    hunks,
    splitLineCount: splitLineStart,
    unifiedLineCount: unifiedLineStart,
    ...(file.cacheKey ? { cacheKey: `${file.cacheKey}:compact-partial` } : {}),
  };
}

export function getRenderablePatch(
  patch: string | undefined,
  cacheScope = "diff-panel",
  options: RenderablePatchOptions = {},
  resolve: MessageResolver = m,
): RenderablePatch | null {
  if (!patch?.trim()) return null;

  try {
    const parsedPatches = parsePatchFiles(patch, {
      cacheKeyPrefix: buildPatchCacheKey(patch, cacheScope),
    });
    const sourceFiles = parsedPatches.flatMap((parsedPatch) => parsedPatch.files);
    const files = sourceFiles.map((file) => {
      const filtered = options.ignoreWhitespace ? hideWhitespaceChanges(file) : file;
      return options.compactPartialHunkOffsets ? compactPartialHunkOffsets(filtered) : filtered;
    });
    if (files.length > 0) {
      return { kind: "files", files, sourceFiles };
    }

    return {
      kind: "raw",
      text: patch,
      reason: resolve(msg("Unsupported diff format. Showing raw patch.")),
    };
  } catch {
    return {
      kind: "raw",
      text: patch,
      reason: resolve(msg("Failed to parse patch. Showing raw patch.")),
    };
  }
}

/**
 * Several patches as one file list. Each file is named from the folder the patches share, so the
 * same path in two repositories stays two files.
 */
export function getRenderablePatchSections(
  sections: ReadonlyArray<{
    readonly key: string;
    readonly relativePath: string;
    readonly diff: string;
  }>,
  cacheScope = "diff-panel",
  options: RenderablePatchOptions = {},
): RenderablePatch | null {
  const files: FileDiffMetadata[] = [];
  const sourceFiles: FileDiffMetadata[] = [];
  for (const section of sections) {
    const patch = getRenderablePatch(section.diff, `${cacheScope}:${section.key}`, options);
    if (patch === null) continue;
    if (patch.kind === "raw") {
      return { ...patch, text: sections.map((entry) => entry.diff).join("\n") };
    }
    const prefix = section.relativePath === "" ? "" : `${section.relativePath}/`;
    const inFolder = (file: FileDiffMetadata): FileDiffMetadata =>
      prefix === ""
        ? file
        : {
            ...file,
            name: `${prefix}${file.name}`,
            ...(file.prevName === undefined ? {} : { prevName: `${prefix}${file.prevName}` }),
          };
    files.push(...patch.files.map(inFolder));
    sourceFiles.push(...patch.sourceFiles.map(inFolder));
  }
  return files.length === 0 ? null : { kind: "files", files, sourceFiles };
}

/** Uses the parser-decoded filename, including Git's quoted and escaped names. */
export function resolveFileDiffPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.name ?? fileDiff.prevName ?? "";
}

export function resolveFileDiffPreviousPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.prevName ?? fileDiff.name ?? "";
}

/** Includes change type to distinguish deletion/addition pairs for file-to-symlink changes. */
export function buildFileDiffIdentityKey(fileDiff: FileDiffMetadata): string {
  return `${resolveFileDiffPreviousPath(fileDiff)}\u0000${resolveFileDiffPath(fileDiff)}\u0000${fileDiff.type}`;
}

export function buildFileDiffRenderKey(fileDiff: FileDiffMetadata): string {
  const cacheKey = fileDiff.cacheKey;
  if (!cacheKey) return `${fileDiff.prevName ?? "none"}:${fileDiff.name}`;

  return cacheKey.endsWith(":hydrated") ? cacheKey.slice(0, -":hydrated".length) : cacheKey;
}

function hashFileDiffPart(hash: number, value: string | number | boolean | undefined): number {
  const serialized = value === undefined ? "undefined" : String(value);
  const withLength = fnv1a32(`${typeof value}:${serialized.length}:`, hash);
  return fnv1a32(serialized, withLength);
}

// Pierre's whole-patch cache key would repaint every file when one changes.
export function buildFileDiffContentVersion(fileDiff: FileDiffMetadata): number {
  let hash = FNV_OFFSET_BASIS_32;
  const append = (value: string | number | boolean | undefined) => {
    hash = hashFileDiffPart(hash, value);
  };

  append(fileDiff.name);
  append(fileDiff.prevName);
  append(fileDiff.lang);
  append(fileDiff.newObjectId);
  append(fileDiff.prevObjectId);
  append(fileDiff.mode);
  append(fileDiff.prevMode);
  append(fileDiff.type);
  append(fileDiff.isPartial);
  append(fileDiff.splitLineCount);
  append(fileDiff.unifiedLineCount);

  for (const line of fileDiff.additionLines) append(line);
  for (const line of fileDiff.deletionLines) append(line);
  for (const hunk of fileDiff.hunks) {
    append(hunk.collapsedBefore);
    append(hunk.additionStart);
    append(hunk.additionCount);
    append(hunk.additionLines);
    append(hunk.additionLineIndex);
    append(hunk.deletionStart);
    append(hunk.deletionCount);
    append(hunk.deletionLines);
    append(hunk.deletionLineIndex);
    append(hunk.hunkContext);
    append(hunk.hunkSpecs);
    append(hunk.splitLineStart);
    append(hunk.splitLineCount);
    append(hunk.unifiedLineStart);
    append(hunk.unifiedLineCount);
    append(hunk.noEOFCRAdditions);
    append(hunk.noEOFCRDeletions);
    for (const content of hunk.hunkContent) {
      append(content.type);
      append(content.additionLineIndex);
      append(content.deletionLineIndex);
      append(content.type === "change" ? content.additions : content.lines);
      append(content.type === "change" ? content.deletions : undefined);
    }
  }

  return hash;
}

const fileEntryCache = new WeakMap<
  FileDiffMetadata,
  { fileDiff: FileDiffMetadata; fileKey: string; fileVersion: number }
>();

/** Give repeated blocks independent viewer state without tying identity to patch content. */
export function buildFileDiffEntries(files: ReadonlyArray<FileDiffMetadata>) {
  const occurrences = new Map<string, number>();
  return files.map((fileDiff) => {
    let entry = fileEntryCache.get(fileDiff);
    if (!entry) {
      entry = {
        fileDiff,
        fileKey: buildFileDiffIdentityKey(fileDiff),
        fileVersion: buildFileDiffContentVersion(fileDiff),
      };
      fileEntryCache.set(fileDiff, entry);
    }
    const occurrence = occurrences.get(entry.fileKey) ?? 0;
    occurrences.set(entry.fileKey, occurrence + 1);
    return occurrence === 0 ? entry : { ...entry, fileKey: `${entry.fileKey}\u0000${occurrence}` };
  });
}

export const DIFF_SURFACE_THEME_UNSAFE_CSS = `
[data-diffs-header],
[data-diff],
[data-file],
[data-error-wrapper],
[data-virtualizer-buffer] {
  --diffs-header-font-family: var(--font-sans) !important;
  --diffs-font-family: var(--font-mono) !important;
  --diffs-bg: var(--code-background) !important;
  --diffs-light-bg: var(--code-background) !important;
  --diffs-dark-bg: var(--code-background) !important;
  --diffs-token-light-bg: transparent;
  --diffs-token-dark-bg: transparent;

  /* Gutter, context, and row tints all derive from the code surface the diff
     body sits on. Mixing from the canvas leaves the gutter looking unthemed
     when a palette separates the two. */
  --diffs-bg-context-override: color-mix(in srgb, var(--code-background) 97%, var(--code-foreground));
  --diffs-bg-hover-override: color-mix(in srgb, var(--code-background) 94%, var(--code-foreground));
  --diffs-bg-separator-override: color-mix(
    in srgb,
    var(--code-background) 95%,
    var(--code-foreground)
  );
  --diffs-bg-buffer-override: color-mix(in srgb, var(--code-background) 90%, var(--code-foreground));

  --diffs-bg-addition-override: light-dark(
    color-mix(in srgb, var(--code-background) calc(50% - var(--appearance-contrast-boost, 0%) / 4), var(--diff-addition)),
    color-mix(in srgb, var(--code-background) calc(70% - var(--appearance-contrast-boost, 0%) / 4), var(--diff-addition))
  );
  --diffs-bg-addition-number-override: light-dark(
    color-mix(in srgb, var(--code-background) calc(35% - var(--appearance-contrast-boost, 0%) / 4), var(--diff-addition)),
    color-mix(in srgb, var(--code-background) calc(60% - var(--appearance-contrast-boost, 0%) / 4), var(--diff-addition))
  );
  --diffs-bg-addition-hover-override: color-mix(in srgb, var(--code-background) 85%, var(--diff-addition));
  /* Pierre resolves emphasis on the host, before the diff's overrides can inherit. */
  /* Light emphasis stays above t3-light's readable syntax luminance floor. */
  --diffs-bg-addition-emphasis: light-dark(
    rgb(from var(--diffs-addition-base) r g b / 15%),
    rgb(from var(--diffs-addition-base) r g b / calc(20% + var(--appearance-contrast-boost, 0%) / 4))
  );

  --diffs-bg-deletion-override: light-dark(
    color-mix(in srgb, var(--code-background) calc(50% - var(--appearance-contrast-boost, 0%) / 4), var(--diff-deletion)),
    color-mix(in srgb, var(--code-background) calc(70% - var(--appearance-contrast-boost, 0%) / 4), var(--diff-deletion))
  );
  --diffs-bg-deletion-number-override: light-dark(
    color-mix(in srgb, var(--code-background) calc(35% - var(--appearance-contrast-boost, 0%) / 4), var(--diff-deletion)),
    color-mix(in srgb, var(--code-background) calc(60% - var(--appearance-contrast-boost, 0%) / 4), var(--diff-deletion))
  );
  --diffs-bg-deletion-hover-override: color-mix(
    in srgb,
    var(--code-background) 85%,
    var(--diff-deletion)
  );
  --diffs-bg-deletion-emphasis: light-dark(
    rgb(from var(--diffs-deletion-base) r g b / 15%),
    rgb(from var(--diffs-deletion-base) r g b / calc(20% + var(--appearance-contrast-boost, 0%) / 4))
  );

  background-color: var(--diffs-bg) !important;
  color: var(--code-foreground) !important;
}

/* Pierre treats the override values above as the target of a second background mix. A
   finished tint there is mixed down again, which leaves the line-number column fainter than
   its row. Paint the change tints directly instead, keeping the overrides for hover and
   selection: 12% of the change colour on a row and 30% on its number column at default
   contrast, stronger as appearance contrast rises. */
[data-diff] :is([data-line], [data-no-newline])[data-line-type="change-addition"] {
  --diffs-computed-diff-line-bg: color-mix(
    in srgb,
    var(--code-background) calc(88% - var(--appearance-contrast-boost, 0%) / 10),
    var(--diff-addition)
  );
}
[data-diff] :is([data-gutter-buffer], [data-column-number])[data-line-type="change-addition"] {
  --diffs-computed-diff-line-bg: color-mix(
    in srgb,
    var(--code-background) calc(70% - var(--appearance-contrast-boost, 0%) / 10),
    var(--diff-addition)
  );
}
[data-diff] :is([data-line], [data-no-newline])[data-line-type="change-deletion"] {
  --diffs-computed-diff-line-bg: color-mix(
    in srgb,
    var(--code-background) calc(88% - var(--appearance-contrast-boost, 0%) / 10),
    var(--diff-deletion)
  );
}
[data-diff] :is([data-gutter-buffer], [data-column-number])[data-line-type="change-deletion"] {
  --diffs-computed-diff-line-bg: color-mix(
    in srgb,
    var(--code-background) calc(70% - var(--appearance-contrast-boost, 0%) / 10),
    var(--diff-deletion)
  );
}

/* The library's change-icon colors are tuned for dark canvases; light mode takes the app's darker tokens. */
[data-change-icon="new"] {
  color: var(
    --diff-added-icon,
    light-dark(var(--diff-addition-foreground), var(--diffs-addition-base))
  ) !important;
}
[data-change-icon="deleted"] {
  color: light-dark(var(--diff-deletion-foreground), var(--diffs-deletion-base)) !important;
}
/* The page sets --diff-modified-icon to a muted T3 blue, so the common case stays quiet. */
[data-change-icon="change"],
[data-change-icon="rename-pure"],
[data-change-icon="rename-changed"] {
  color: var(
    --diff-modified-icon,
    light-dark(var(--info-foreground), var(--diffs-modified-base))
  ) !important;
}
`;
