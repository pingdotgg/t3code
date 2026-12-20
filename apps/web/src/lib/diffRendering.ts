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
import { type M, mSource, msg } from "gt-react";
import { useSyncExternalStore } from "react";

import type { MessageResolver } from "../i18n/messages";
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
  let primary = FNV_OFFSET_BASIS_32 >>> 0;
  let secondary = SECONDARY_HASH_SEED >>> 0;
  for (let index = 0; index < patch.length; index += 1) {
    const code = patch.charCodeAt(index);
    primary = Math.imul(primary ^ code, FNV_PRIME_32) >>> 0;
    secondary = Math.imul(secondary ^ code, SECONDARY_HASH_MULTIPLIER) >>> 0;
  }
  return `${scope}:${patch.length}:${primary.toString(36)}:${secondary.toString(36)}`;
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

// Only what `git diff -w` ignores: Unicode spaces and the byte-order mark are real changes.
export const GIT_IGNORED_WHITESPACE = /[ \t\r\n]/g;

function hideWhitespaceChanges(file: FileDiffMetadata): FileDiffMetadata {
  let splitDelta = 0;
  let unifiedDelta = 0;
  const hunks = file.hunks.map((hunk) => {
    // Re-diffing a one-sided hunk hides nothing but can move changed lines onto repeated context.
    if (hunk.additionLines === 0 || hunk.deletionLines === 0) {
      return {
        ...hunk,
        splitLineStart: hunk.splitLineStart + splitDelta,
        unifiedLineStart: hunk.unifiedLineStart + unifiedDelta,
      };
    }
    const oldContents = file.deletionLines
      .slice(hunk.deletionLineIndex, hunk.deletionLineIndex + hunk.deletionCount)
      .map((line) => `${line.replace(GIT_IGNORED_WHITESPACE, "")}\n`)
      .join("");
    const newContents = file.additionLines
      .slice(hunk.additionLineIndex, hunk.additionLineIndex + hunk.additionCount)
      .map((line) => `${line.replace(GIT_IGNORED_WHITESPACE, "")}\n`)
      .join("");
    const filtered =
      oldContents === newContents
        ? undefined
        : parseDiffFromFile(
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

// The byte budget counts patch text only; the parsed metadata each entry retains adds a multiple of it.
const RENDERABLE_PATCH_CACHE_MAX_ENTRIES = 32;
const RENDERABLE_PATCH_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const RENDERABLE_PATCH_CACHE_MAX_ENTRY_BYTES = RENDERABLE_PATCH_CACHE_MAX_BYTES / 4;

interface CachedRenderablePatch {
  readonly patch: string;
  readonly cacheScope: string;
  readonly ignoreWhitespace: boolean;
  readonly compactPartialHunkOffsets: boolean;
  readonly result: Extract<RenderablePatch, { kind: "files" }>;
  readonly bytes: number;
}

const renderablePatchCache: CachedRenderablePatch[] = [];
let renderablePatchCacheBytes = 0;

interface FileDiffEntryMeta {
  readonly fileKey: string;
  readonly fileVersion: number;
}

// Templates are indexed by their shared `hunks` array so shallow clones reuse cached hashes without clone-time writes.
const cachedTemplateByHunks = new WeakMap<FileDiffMetadata["hunks"], FileDiffMetadata>();
const cachedTemplateMeta = new WeakMap<FileDiffMetadata, FileDiffEntryMeta>();
const cachedRenamedTemplateMeta = new WeakMap<FileDiffMetadata, Map<string, FileDiffEntryMeta>>();

// Pierre mutates hydrated FileDiffMetadata in place, so hand callers shallow file copies.
function cloneCachedRenderablePatch(
  result: Extract<RenderablePatch, { kind: "files" }>,
): Extract<RenderablePatch, { kind: "files" }> {
  const source = result.files;
  const files = new Array<FileDiffMetadata>(source.length);
  for (let index = 0; index < source.length; index += 1) {
    files[index] = { ...source[index]! };
  }
  return {
    kind: "files",
    files,
    sourceFiles: result.sourceFiles,
  };
}

function lookupCachedRenderablePatch(
  patch: string,
  cacheScope: string,
  ignoreWhitespace: boolean,
  compactPartialHunkOffsets: boolean,
): Extract<RenderablePatch, { kind: "files" }> | null {
  for (let index = 0; index < renderablePatchCache.length; index += 1) {
    const entry = renderablePatchCache[index]!;
    if (
      entry.cacheScope === cacheScope &&
      entry.ignoreWhitespace === ignoreWhitespace &&
      entry.compactPartialHunkOffsets === compactPartialHunkOffsets &&
      entry.patch === patch
    ) {
      if (index > 0) {
        renderablePatchCache.splice(index, 1);
        renderablePatchCache.unshift(entry);
      }
      return cloneCachedRenderablePatch(entry.result);
    }
  }
  return null;
}

function storeCachedRenderablePatch(entry: CachedRenderablePatch): boolean {
  if (entry.bytes > RENDERABLE_PATCH_CACHE_MAX_ENTRY_BYTES) return false;
  while (
    renderablePatchCache.length > 0 &&
    (renderablePatchCache.length >= RENDERABLE_PATCH_CACHE_MAX_ENTRIES ||
      renderablePatchCacheBytes + entry.bytes > RENDERABLE_PATCH_CACHE_MAX_BYTES)
  ) {
    const evicted = renderablePatchCache.pop()!;
    renderablePatchCacheBytes -= evicted.bytes;
  }
  renderablePatchCache.unshift(entry);
  renderablePatchCacheBytes += entry.bytes;
  for (const file of entry.result.files) {
    cachedTemplateByHunks.set(file.hunks, file);
  }
  return true;
}

export function getRenderablePatch(
  patch: string | undefined,
  cacheScope = "diff-panel",
  options: RenderablePatchOptions = {},
  resolve: MessageResolver = mSource,
): RenderablePatch | null {
  if (!patch) return null;

  const ignoreWhitespace = options.ignoreWhitespace === true;
  const compactPartial = options.compactPartialHunkOffsets === true;
  const cached = lookupCachedRenderablePatch(patch, cacheScope, ignoreWhitespace, compactPartial);
  if (cached !== null) return cached;

  if (!patch.trim()) return null;

  try {
    const parsedPatches = parsePatchFiles(patch, {
      cacheKeyPrefix: buildPatchCacheKey(patch, cacheScope),
    });
    const sourceFiles = parsedPatches.flatMap((parsedPatch) => parsedPatch.files);
    const files = sourceFiles.map((file) => {
      const filtered = ignoreWhitespace ? hideWhitespaceChanges(file) : file;
      return compactPartial ? compactPartialHunkOffsets(filtered) : filtered;
    });
    if (files.length > 0) {
      const result: Extract<RenderablePatch, { kind: "files" }> = {
        kind: "files",
        files,
        sourceFiles,
      };
      // Only "files" results are cached; "raw" fallbacks carry locale-dependent strings from `resolve`.
      const stored = storeCachedRenderablePatch({
        patch,
        cacheScope,
        ignoreWhitespace,
        compactPartialHunkOffsets: compactPartial,
        result,
        bytes: patch.length * 2,
      });
      return stored ? cloneCachedRenderablePatch(result) : result;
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
  m: M = mSource,
): RenderablePatch | null {
  const files: FileDiffMetadata[] = [];
  const sourceFiles: FileDiffMetadata[] = [];
  for (const section of sections) {
    const patch = getRenderablePatch(section.diff, `${cacheScope}:${section.key}`, options, m);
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

export function retainedReviewFile(input: {
  readonly loaded: FileDiffMetadata | null;
  readonly previous: FileDiffMetadata | undefined;
  readonly placeholder: FileDiffMetadata;
  readonly sameFamily: boolean;
  readonly pending: boolean;
}): FileDiffMetadata {
  if (input.loaded) return input.loaded;
  if (
    input.pending &&
    input.sameFamily &&
    input.previous &&
    !input.previous.cacheKey?.endsWith(":pending")
  ) {
    return input.previous;
  }
  return input.placeholder;
}

export function retainLoadedReviewFiles(
  previous: ReadonlyMap<string, FileDiffMetadata>,
  files: readonly FileDiffMetadata[],
): ReadonlyMap<string, FileDiffMetadata> {
  const next = new Map(
    files
      .filter((file) => !file.cacheKey?.endsWith(":pending"))
      .map((file) => [buildFileDiffIdentityKey(file), file]),
  );
  return next.size === previous.size &&
    [...next].every(([path, file]) => previous.get(path) === file)
    ? previous
    : next;
}

const HASH_TAG_UNDEFINED = 1;
const HASH_TAG_STRING = 2;
const HASH_TAG_NUMBER = 3;
const HASH_TAG_BOOLEAN = 4;

function mixHashWord(hash: number, word: number): number {
  return Math.imul(hash ^ (word | 0), FNV_PRIME_32) >>> 0;
}

function hashOptionalString(hash: number, value: string | undefined): number {
  if (value === undefined) return mixHashWord(hash, HASH_TAG_UNDEFINED);
  let next = mixHashWord(mixHashWord(hash, HASH_TAG_STRING), value.length);
  for (let index = 0; index < value.length; index += 1) {
    next = Math.imul(next ^ value.charCodeAt(index), FNV_PRIME_32) >>> 0;
  }
  return next;
}

function hashOptionalNumber(hash: number, value: number | undefined): number {
  if (value === undefined) return mixHashWord(hash, HASH_TAG_UNDEFINED);
  return mixHashWord(mixHashWord(hash, HASH_TAG_NUMBER), value);
}

function hashOptionalBoolean(hash: number, value: boolean | undefined): number {
  if (value === undefined) return mixHashWord(hash, HASH_TAG_UNDEFINED);
  return mixHashWord(mixHashWord(hash, HASH_TAG_BOOLEAN), value ? 1 : 0);
}

function matchesCachedTemplateCore(
  fileDiff: FileDiffMetadata,
  template: FileDiffMetadata,
): boolean {
  return (
    fileDiff.lang === template.lang &&
    fileDiff.newObjectId === template.newObjectId &&
    fileDiff.prevObjectId === template.prevObjectId &&
    fileDiff.mode === template.mode &&
    fileDiff.prevMode === template.prevMode &&
    fileDiff.type === template.type &&
    fileDiff.isPartial === template.isPartial &&
    fileDiff.splitLineCount === template.splitLineCount &&
    fileDiff.unifiedLineCount === template.unifiedLineCount &&
    fileDiff.additionLines === template.additionLines &&
    fileDiff.deletionLines === template.deletionLines
  );
}

// Pierre's whole-patch cache key would repaint every file when one changes.
function computeFileDiffContentVersion(fileDiff: FileDiffMetadata): number {
  let hash = FNV_OFFSET_BASIS_32 >>> 0;

  hash = hashOptionalString(hash, fileDiff.name);
  hash = hashOptionalString(hash, fileDiff.prevName);
  hash = hashOptionalString(hash, fileDiff.lang);
  hash = hashOptionalString(hash, fileDiff.newObjectId);
  hash = hashOptionalString(hash, fileDiff.prevObjectId);
  hash = hashOptionalString(hash, fileDiff.mode);
  hash = hashOptionalString(hash, fileDiff.prevMode);
  hash = hashOptionalString(hash, fileDiff.type);
  hash = hashOptionalBoolean(hash, fileDiff.isPartial);
  hash = hashOptionalNumber(hash, fileDiff.splitLineCount);
  hash = hashOptionalNumber(hash, fileDiff.unifiedLineCount);

  hash = mixHashWord(hash, fileDiff.additionLines.length);
  for (const line of fileDiff.additionLines) hash = hashOptionalString(hash, line);
  hash = mixHashWord(hash, fileDiff.deletionLines.length);
  for (const line of fileDiff.deletionLines) hash = hashOptionalString(hash, line);
  hash = mixHashWord(hash, fileDiff.hunks.length);
  for (const hunk of fileDiff.hunks) {
    hash = hashOptionalNumber(hash, hunk.collapsedBefore);
    hash = hashOptionalNumber(hash, hunk.additionStart);
    hash = hashOptionalNumber(hash, hunk.additionCount);
    hash = hashOptionalNumber(hash, hunk.additionLines);
    hash = hashOptionalNumber(hash, hunk.additionLineIndex);
    hash = hashOptionalNumber(hash, hunk.deletionStart);
    hash = hashOptionalNumber(hash, hunk.deletionCount);
    hash = hashOptionalNumber(hash, hunk.deletionLines);
    hash = hashOptionalNumber(hash, hunk.deletionLineIndex);
    hash = hashOptionalString(hash, hunk.hunkContext);
    hash = hashOptionalString(hash, hunk.hunkSpecs);
    hash = hashOptionalNumber(hash, hunk.splitLineStart);
    hash = hashOptionalNumber(hash, hunk.splitLineCount);
    hash = hashOptionalNumber(hash, hunk.unifiedLineStart);
    hash = hashOptionalNumber(hash, hunk.unifiedLineCount);
    hash = hashOptionalBoolean(hash, hunk.noEOFCRAdditions);
    hash = hashOptionalBoolean(hash, hunk.noEOFCRDeletions);
    hash = mixHashWord(hash, hunk.hunkContent.length);
    for (const content of hunk.hunkContent) {
      hash = hashOptionalString(hash, content.type);
      hash = hashOptionalNumber(hash, content.additionLineIndex);
      hash = hashOptionalNumber(hash, content.deletionLineIndex);
      hash = hashOptionalNumber(
        hash,
        content.type === "change" ? content.additions : content.lines,
      );
      hash = hashOptionalNumber(hash, content.type === "change" ? content.deletions : undefined);
    }
  }

  return hash;
}

// Undefined once Pierre has hydrated the clone in place, since its fields no longer match the template.
function cachedFileMeta(fileDiff: FileDiffMetadata): FileDiffEntryMeta | undefined {
  const template = cachedTemplateByHunks.get(fileDiff.hunks);
  if (!template || !matchesCachedTemplateCore(fileDiff, template)) return undefined;
  if (fileDiff.name === template.name && fileDiff.prevName === template.prevName) {
    let meta = cachedTemplateMeta.get(template);
    if (!meta) {
      meta = {
        fileKey: buildFileDiffIdentityKey(template),
        fileVersion: computeFileDiffContentVersion(template),
      };
      cachedTemplateMeta.set(template, meta);
    }
    return meta;
  }
  const nameKey = `${fileDiff.name.length}:${fileDiff.name}:${fileDiff.prevName === undefined ? "u" : `s:${fileDiff.prevName}`}`;
  let byName = cachedRenamedTemplateMeta.get(template);
  if (!byName) {
    byName = new Map();
    cachedRenamedTemplateMeta.set(template, byName);
  }
  let meta = byName.get(nameKey);
  if (!meta) {
    meta = {
      fileKey: buildFileDiffIdentityKey(fileDiff),
      fileVersion: computeFileDiffContentVersion(fileDiff),
    };
    if (byName.size < 16) {
      byName.set(nameKey, meta);
    }
  }
  return meta;
}

export function buildFileDiffContentVersion(fileDiff: FileDiffMetadata): number {
  return cachedFileMeta(fileDiff)?.fileVersion ?? computeFileDiffContentVersion(fileDiff);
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
      const meta = cachedFileMeta(fileDiff);
      entry = meta
        ? { fileDiff, fileKey: meta.fileKey, fileVersion: meta.fileVersion }
        : {
            fileDiff,
            fileKey: buildFileDiffIdentityKey(fileDiff),
            fileVersion: computeFileDiffContentVersion(fileDiff),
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
