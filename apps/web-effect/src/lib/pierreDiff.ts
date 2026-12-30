import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Html from "effect/ui/html/Html";
import type {
  CodeViewItem,
  CodeViewOptions,
  DiffsTheme,
  FileDiff,
  FileDiffMetadata,
  FileDiffOptions,
  SelectedLineRange,
} from "@pierre/diffs";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as FiberSet from "effect/FiberSet";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { msg } from "gt-i18n";

import { messagesFor } from "../i18n/messages.ts";
import * as FilesApi from "../services/FilesApi.ts";
import * as SourceControlApi from "../services/SourceControlApi.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PullRequestRef } from "@t3tools/contracts/pullRequest";
import {
  buildDiffReviewComment,
  relocateDiffReviewComment,
  ReviewCommentContext,
  stackedSelectionHidesComment,
} from "../components/panel/reviewCommentContext.ts";
import { hasCutLines } from "@t3tools/shared/diffCutLines";
import { CUT_LINES_CSS, markCutLineNotes } from "./cutLineNotes.ts";
import { markLongLineNotes } from "./longLineNotes.ts";
import { resolveSyntaxThemeName, themeSyntaxChanges } from "./syntaxTheme.ts";
import { isMacPlatform, resolveEventKeys } from "@t3tools/shared/keybindings";
import { currentPlatform } from "./keybindings.ts";
import { isElementOfAnyWindow } from "./ownerWindow.ts";
import { keepFileScroll } from "./fileScroll.ts";
import {
  additionLineOf,
  expandPartialDiffToLine,
  removesLine,
} from "@t3tools/client-runtime/diff-line-reveal";
import { DiffTextSelection } from "@t3tools/client-runtime/diff-text-selection";
import {
  fileRows,
  isEditableOrSearchTarget,
  SourceSelection,
} from "@t3tools/client-runtime/source-selection";

// apps/web's t3-light: pierre-light with each syntax colour darkened until it reads on the
// darkest light code surface (a changed word on a deleted line).
const READABLE_LIGHT_THEME = "t3-light";
export const DIFF_THEMES = { dark: "pierre-dark", light: READABLE_LIGHT_THEME } as const;
// apps/web's PREFERRED_HIGHLIGHTER: one highlighter type per page, and t3-light is a Highlights
// (Zed) theme that Shiki can't load.
export const PREFERRED_HIGHLIGHTER = "highlights" as const;
const DARKEST_SURFACE_LUMINANCE = 0.69;
// Pairs that differ only in lightness would merge at one floor, so the darker one goes further.
const FURTHER_COLORS = new Set(["#1ca1c7", "#636363", "#1a85d4"]);

const channelLuminance = (channel: number) => {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};

const contrastOnLightCode = ([r, g, b]: ReadonlyArray<number>) =>
  (DARKEST_SURFACE_LUMINANCE + 0.05) /
  (0.2126 * channelLuminance(r!) +
    0.7152 * channelLuminance(g!) +
    0.0722 * channelLuminance(b!) +
    0.05);

const readableSyntaxColor = (color: string) => {
  const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (!match) return color;
  const minContrast = FURTHER_COLORS.has(color.toLowerCase()) ? 6 : 4.5;
  let rgb = [0, 2, 4].map((start) => Number.parseInt(match[1]!.slice(start, start + 2), 16));
  if (contrastOnLightCode(rgb) >= minContrast) return color;
  while (contrastOnLightCode(rgb) < minContrast) {
    rgb = rgb.map((channel) => Math.floor(channel * 0.96));
  }
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("")}${match[2] ?? ""}`;
};

type ZedTheme = NonNullable<DiffsTheme["zed"]>;

const withReadableSyntax = (theme: ZedTheme): ZedTheme => ({
  ...theme,
  name: READABLE_LIGHT_THEME,
  style: {
    ...theme.style,
    syntax: Object.fromEntries(
      Object.entries(theme.style.syntax ?? {}).map(([scope, style]) => [
        scope,
        typeof style === "string"
          ? readableSyntaxColor(style)
          : style.color
            ? { ...style, color: readableSyntaxColor(style.color) }
            : style,
      ]),
    ),
  },
});

type Diffs = typeof import("@pierre/diffs");
let diffsModule: Promise<Diffs> | undefined;

// Pierre is a third of the startup bundle and a thread paints without it, so each view loads it
// on mount, with the shared extension mappings (CUDA, Luau, upper-case names) apps/web registers.
export const loadDiffs = Effect.promise(
  () =>
    (diffsModule ??= Promise.all([
      import("@pierre/diffs"),
      import("@t3tools/client-runtime/highlighting-extensions"),
    ]).then(([diffs]) => {
      diffs.registerCustomTheme(
        READABLE_LIGHT_THEME,
        (): Promise<ZedTheme> =>
          Promise.resolve(diffs.getResolvedOrResolveTheme("pierre-light", "highlights")).then(
            (base) => {
              if (!base.zed) throw new Error("pierre-light has no Highlights palette");
              return withReadableSyntax(base.zed);
            },
          ),
        "zed",
      );
      return diffs;
    })),
);

/** Pierre's palettes, with the applied theme's syntax colors for `appearance` once they load. */
export function diffThemesFor(diffs: Diffs, appearance: "dark" | "light") {
  const name = resolveSyntaxThemeName(diffs, appearance, DIFF_THEMES[appearance]);
  return { name, themes: { ...DIFF_THEMES, [appearance]: name } };
}

/** Runs `redraw` on each syntax color change for the rest of the scope. */
export const onThemeSyntaxChange = (redraw: () => void) =>
  Stream.runForEach(themeSyntaxChanges, () => Effect.sync(redraw)).pipe(Effect.forkScoped);

function normalizePatch(fileName: string, rawDiff: string): string {
  const trimmed = rawDiff.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.startsWith("diff --git ") || trimmed.startsWith("--- ")) {
    return rawDiff;
  }
  if (trimmed.startsWith("@@ ")) {
    const quotedOld = JSON.stringify(`a/${fileName}`);
    const quotedNew = JSON.stringify(`b/${fileName}`);
    return `diff --git ${quotedOld} ${quotedNew}\n--- ${quotedOld}\n+++ ${quotedNew}\n${trimmed}\n`;
  }
  return rawDiff;
}

function buildFileDiffMetadata(
  { parsePatchFiles, parseDiffFromFile }: Diffs,
  input: {
    readonly fileName: string;
    readonly diffStr: string;
    readonly oldStr: string;
    readonly newStr: string;
  },
): FileDiffMetadata | null {
  const normalized = normalizePatch(input.fileName, input.diffStr);
  if (normalized.trim().length > 0) {
    try {
      // apps/web's patch cache key: a file drawn again names the same diff, so a selection kept
      // while it was scrolled away still matches its rows.
      const patches = parsePatchFiles(normalized, {
        cacheKeyPrefix: `review:${normalized.length}:${Hash.string(normalized)}`,
      });
      const first = patches[0]?.files[0];
      if (first) return first;
    } catch {
      // Fall through to oldStr/newStr diffing if patch parsing fails.
    }
  }
  if (input.oldStr.length > 0 || input.newStr.length > 0) {
    try {
      return parseDiffFromFile(
        { name: input.fileName, contents: input.oldStr },
        { name: input.fileName, contents: input.newStr },
      );
    } catch {
      return null;
    }
  }
  return null;
}

/** apps/web's buildDiffReviewComment on a patch's lines: null when the lines are not in it. */
export const patchReviewComment = (input: {
  readonly id: string;
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly patch: string;
  readonly range: SelectedLineRange;
  readonly text: string;
}) =>
  Effect.map(loadDiffs, (diffs) => {
    const fileDiff = buildFileDiffMetadata(diffs, {
      fileName: input.filePath,
      diffStr: input.patch,
      oldStr: "",
      newStr: "",
    });
    return fileDiff === null ? null : buildDiffReviewComment({ ...input, fileDiff });
  });

export const MountPierreDiff = Mount.make(
  "PierreDiff",
  {
    args: {
      fileName: Schema.String,
      diffStr: Schema.String,
      oldStr: Schema.String,
      newStr: Schema.String,
      theme: Schema.Literals(["dark", "light"]),
      diffStyle: Schema.Literals(["unified", "split"]),
      /** The translated empty-state text; English when the caller has no locale. */
      emptyLabel: Schema.optionalKey(Schema.String),
      /** `wrap` wraps long lines instead of scrolling them. */
      overflow: Schema.optionalKey(Schema.Literals(["scroll", "wrap"])),
      /** Shows Pierre's file header (the path and change counts) above the lines. */
      fileHeader: Schema.optionalKey(Schema.Boolean),
    },
  },
  (node: HTMLDivElement, _initial, changes) =>
    Effect.scoped(
      Effect.gen(function* () {
        const diffs = yield* loadDiffs;
        let activeInstance: FileDiff<undefined> | null = null;
        let latest: typeof _initial | null = null;
        let drawnTheme = "";
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            activeInstance?.cleanUp();
            activeInstance = null;
          }),
        );

        const draw = (args: typeof _initial) => {
          if (typeof window === "undefined" || !("innerHTML" in node)) return;
          latest = args;
          const { name, themes } = diffThemesFor(diffs, args.theme);
          drawnTheme = name;
          activeInstance?.cleanUp();
          activeInstance = null;
          node.innerHTML = "";

          const fileDiff = buildFileDiffMetadata(diffs, args);
          if (!fileDiff) {
            const empty = document.createElement("div");
            empty.className = "p-3 font-mono text-xs opacity-60";
            empty.textContent =
              args.emptyLabel ??
              messagesFor(undefined)(msg("No diff content available for this file."));
            node.appendChild(empty);
            return;
          }

          const instance = new diffs.FileDiff({
            theme: themes,
            themeType: args.theme,
            diffStyle: args.diffStyle,
            disableFileHeader: args.fileHeader !== true,
            overflow: args.overflow ?? "scroll",
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
            unsafeCSS: DIFF_SURFACE_CSS,
          });
          activeInstance = instance;
          instance.render({
            fileDiff,
            containerWrapper: node,
          });
        };
        yield* onThemeSyntaxChange(() => {
          if (latest && diffThemesFor(diffs, latest.theme).name !== drawnTheme) draw(latest);
        });
        yield* Stream.runForEach(changes, (args) => Effect.sync(() => draw(args)));

        return Component.noop;
      }),
    ),
);

export const DiffContentsSource = Schema.Struct({
  cwd: Schema.String,
  source: Schema.Literals(["working-tree", "branch-range", "commit"]),
  changeType: Schema.String,
  baseRef: Schema.NullOr(Schema.String),
  headRef: Schema.NullOr(Schema.String),
  oldPath: Schema.String,
  newPath: Schema.String,
});
export type DiffContentsSource = typeof DiffContentsSource.Type;

export const PierreLineRange = Schema.Struct({
  start: Schema.Number,
  end: Schema.Number,
  side: Schema.Literals(["additions", "deletions"]),
});
export type PierreLineRange = typeof PierreLineRange.Type;

/** A linked line range to select and show, its ends on either side of a split diff. */
export const DiffRevealRange = Schema.Struct({
  start: Schema.Number,
  end: Schema.Number,
  side: Schema.Literals(["additions", "deletions"]),
  endSide: Schema.Literals(["additions", "deletions"]),
});
export type DiffRevealRange = typeof DiffRevealRange.Type;

/** A review conversation drawn at its diff line, its words already translated by the caller. */
export const DiffThreadAnnotation = Schema.Struct({
  side: Schema.Literals(["additions", "deletions"]),
  lineNumber: Schema.Number,
  threads: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      resolved: Schema.Boolean,
      /** "Resolved" or "Open", and "Outdated" when it is. */
      states: Schema.Array(Schema.String),
      comments: Schema.Array(Schema.Struct({ author: Schema.String, body: Schema.String })),
      /** apps/web's Load more comments: the next page's cursor, while the host has more. */
      more: Schema.optional(
        Schema.Struct({ cursor: Schema.String, label: Schema.String, loading: Schema.Boolean }),
      ),
      actions: Schema.Array(
        Schema.Struct({
          action: Schema.Literals(["resolve", "unresolve", "fix", "chat"]),
          label: Schema.String,
        }),
      ),
    }),
  ),
});
export type DiffThreadAnnotation = typeof DiffThreadAnnotation.Type;

/**
 * What an annotated review diff reports: a gutter comment press, a finished line selection, or a
 * conversation's button.
 */
export type ReviewDiffEvent =
  /** `reveal`'s lines are selected and drawn, unchanged ones opened as needed. */
  | { readonly _tag: "Revealed" }
  | { readonly _tag: "Gutter"; readonly range: PierreLineRange }
  | { readonly _tag: "Selected"; readonly range: PierreLineRange }
  | { readonly _tag: "LoadMoreComments"; readonly threadId: string; readonly cursor: string }
  | {
      readonly _tag: "ThreadAction";
      readonly threadId: string;
      readonly action: DiffThreadAnnotation["threads"][number]["actions"][number]["action"];
    };

// apps/web's PullRequestReviewAnnotation card, drawn by Pierre in the line's annotation slot.
const ANNOTATION_CARD =
  "mx-3 my-2 rounded-xl border border-border/70 bg-background p-3 text-sm shadow-sm";

function annotationElement(
  annotation: DiffThreadAnnotation,
  emit: (event: ReviewDiffEvent) => void,
): HTMLElement {
  const root = document.createElement("div");
  for (const thread of annotation.threads) {
    const card = document.createElement("div");
    card.className = ANNOTATION_CARD;
    card.dataset.reviewThread = thread.id;
    // A press inside the card is not a gutter selection.
    card.addEventListener("pointerdown", (event) => event.stopPropagation());
    const header = document.createElement("div");
    header.className = "flex flex-wrap items-center gap-2 text-xs text-muted-foreground";
    const state = document.createElement("span");
    state.className = thread.resolved ? "text-success-foreground" : "";
    state.textContent = thread.states.join(" · ");
    header.appendChild(state);
    const actions = document.createElement("span");
    actions.className = "ms-auto flex items-center gap-1";
    for (const entry of thread.actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className =
        "cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
      button.textContent = entry.label;
      button.addEventListener("click", () =>
        emit({ _tag: "ThreadAction", threadId: thread.id, action: entry.action }),
      );
      actions.appendChild(button);
    }
    header.appendChild(actions);
    card.appendChild(header);
    if (!thread.resolved) {
      for (const comment of thread.comments) {
        const row = document.createElement("div");
        row.className = "mt-2";
        const author = document.createElement("div");
        author.className = "text-xs font-semibold text-foreground";
        author.textContent = comment.author;
        const body = document.createElement("p");
        body.className = "mt-1 whitespace-pre-wrap break-words text-sm text-foreground";
        body.textContent = comment.body;
        row.append(author, body);
        card.appendChild(row);
      }
      const more = thread.more;
      if (more !== undefined) {
        const button = document.createElement("button");
        button.type = "button";
        button.disabled = more.loading;
        button.className =
          "mt-2 cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64";
        button.textContent = more.label;
        button.addEventListener("click", () =>
          emit({ _tag: "LoadMoreComments", threadId: thread.id, cursor: more.cursor }),
        );
        card.appendChild(button);
      }
    }
    root.appendChild(card);
  }
  return root;
}

// apps/web's DIFF_SURFACE_THEME_UNSAFE_CSS and the review view's separator rules: Pierre renders
// in a shadow root, so the app's code surface and diff colours reach it only through unsafeCSS.
// Every Pierre view (panel, file, the thread's inline diffs) takes it, as apps/web's do.
export const DIFF_SURFACE_CSS = `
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
  --diffs-bg-context-override: color-mix(in srgb, var(--code-background) 97%, var(--code-foreground));
  --diffs-bg-hover-override: color-mix(in srgb, var(--code-background) 94%, var(--code-foreground));
  --diffs-bg-separator-override: color-mix(in srgb, var(--code-background) 95%, var(--code-foreground));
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
  --diffs-bg-deletion-hover-override: color-mix(in srgb, var(--code-background) 85%, var(--diff-deletion));
  --diffs-bg-deletion-emphasis: light-dark(
    rgb(from var(--diffs-deletion-base) r g b / 15%),
    rgb(from var(--diffs-deletion-base) r g b / calc(20% + var(--appearance-contrast-boost, 0%) / 4))
  );
  background-color: var(--diffs-bg) !important;
  color: var(--code-foreground) !important;
}

/* Selected diff lines take --diff-selection when the scheme sets one; file views keep Pierre's blue. */
[data-diff] {
  --diffs-selection-base: var(--diff-selection, var(--diffs-modified-base));
}

/* The file header sits outside the diff, so the code starts flush below it, as apps/web's. */
[data-diff] [data-code] {
  padding-top: 0 !important;
}

[data-file-info] {
  background-color: var(--code-background) !important;
  border-block-color: transparent !important;
  color: var(--code-foreground) !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) {
  height: 24px !important;
  margin-block: 0 !important;
  --diffs-bg-separator: color-mix(in srgb, var(--code-background) 97%, var(--code-foreground));
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) [data-separator-content] {
  color: color-mix(in srgb, var(--code-foreground) 50%, var(--code-background)) !important;
  font-family: var(--font-sans) !important;
  font-size: 11px !important;
  text-decoration: none !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) [data-expand-button] {
  color: color-mix(in srgb, var(--code-foreground) 50%, var(--code-background)) !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"])[data-expand-index]
  :is([data-separator-content], [data-expand-button]):hover {
  color: var(--code-foreground) !important;
  background-color: color-mix(in srgb, var(--code-background) 92%, var(--code-foreground)) !important;
}

[data-diff],
[data-file] {
  transition: opacity 200ms ease-out;
}

@starting-style {
  [data-diff],
  [data-file] {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  [data-diff],
  [data-file] {
    transition: none;
  }
}
`;

export const toLineRange = (range: {
  readonly start: number;
  readonly end: number;
  readonly side?: "additions" | "deletions" | undefined;
}): PierreLineRange => ({
  start: Math.min(range.start, range.end),
  end: Math.max(range.start, range.end),
  side: range.side ?? "additions",
});

/** Estimated height so unrendered diffs keep the scrollbar stable. */
export const estimateHeight = (text: string) => {
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1;
  }
  return Math.min(lines, 4000) * 20;
};

interface ReviewDiffArgs {
  readonly fileName: string;
  readonly diffStr: string;
  readonly theme: "dark" | "light";
  readonly diffStyle: "unified" | "split";
  readonly wrap: boolean;
  readonly commentable: boolean;
  readonly emptyLabel?: string;
  readonly contents?: PullRequestContentsSource | null;
  readonly annotations?: ReadonlyArray<DiffThreadAnnotation>;
  readonly reveal?: DiffRevealRange | null;
}

/** The pull request file a review diff expands its unchanged lines from. */
export const PullRequestContentsSource = Schema.Struct({
  ...PullRequestRef.fields,
  environmentId: EnvironmentId,
  commit: Schema.NullOr(Schema.String),
  previousPath: Schema.NullOr(Schema.String),
});
export type PullRequestContentsSource = typeof PullRequestContentsSource.Type;

type LoadContents = (
  source: PullRequestContentsSource,
  fileDiff: FileDiffMetadata,
  path: string,
) => Effect.Effect<
  { readonly oldContents: string; readonly newContents: string },
  SourceControlApi.SourceControlError
>;

/** apps/web's createPullRequestDiffFileContentsLoader, through the pull request's host. */
const pullRequestContents =
  (api: SourceControlApi.SourceControlApi["Service"]): LoadContents =>
  ({ commit, previousPath, ...reference }, fileDiff, path) =>
    api.pullRequestDiffFileContents({
      ...reference,
      ...(commit === null ? {} : { commit }),
      changeType: fileDiff.type,
      oldPath: previousPath ?? path,
      newPath: path,
    });

// Mirrors Pierre's splitFileContents so line counts match its hydration.
const splitLines = (contents: string): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  let start = 0;
  for (let end = contents.indexOf("\n"); end !== -1; end = contents.indexOf("\n", start)) {
    lines.push(contents.slice(start, end + 1));
    start = end + 1;
  }
  if (start < contents.length) lines.push(contents.slice(start));
  return lines;
};

// Only what `git diff -w` ignores: Unicode spaces and the byte-order mark are real changes.
const GIT_IGNORED_WHITESPACE = /[ \t\r\n]/g;

// Whitespace-insensitive: `git diff -w` prints context lines from only one side.
const sameLine = (patchLine: string | undefined, fileLine: string | undefined) =>
  patchLine !== undefined &&
  fileLine !== undefined &&
  (patchLine === fileLine ||
    patchLine.replace(GIT_IGNORED_WHITESPACE, "") === fileLine.replace(GIT_IGNORED_WHITESPACE, ""));

const hunkSideEnd = (start: number, count: number) => start - (count === 0 ? 0 : 1) + count;

function hunkSideMatches(
  patchLines: ReadonlyArray<string>,
  patchIndex: number,
  fileLines: ReadonlyArray<string>,
  start: number,
  count: number,
) {
  const fileIndex = hunkSideEnd(start, count) - count;
  for (let offset = 0; offset < count; offset++) {
    if (!sameLine(patchLines[patchIndex + offset], fileLines[fileIndex + offset])) return false;
  }
  return true;
}

/**
 * apps/web's reproducesPatch: Pierre hydrates a partial patch by trusting its hunk positions, so
 * contents that changed since the patch was read would render corrupt hunks or throw.
 */
function reproducesPatch(fileDiff: FileDiffMetadata, oldContents: string, newContents: string) {
  const lastHunk = fileDiff.hunks.at(-1);
  if (lastHunk === undefined) return true;
  const oldLines = splitLines(oldContents);
  const newLines = splitLines(newContents);
  return (
    fileDiff.hunks.every(
      (hunk) =>
        hunkSideMatches(
          fileDiff.deletionLines,
          hunk.deletionLineIndex,
          oldLines,
          hunk.deletionStart,
          hunk.deletionCount,
        ) &&
        hunkSideMatches(
          fileDiff.additionLines,
          hunk.additionLineIndex,
          newLines,
          hunk.additionStart,
          hunk.additionCount,
        ),
    ) &&
    oldLines.length - hunkSideEnd(lastHunk.deletionStart, lastHunk.deletionCount) ===
      newLines.length - hunkSideEnd(lastHunk.additionStart, lastHunk.additionCount)
  );
}

const REVIEW_DIFF_ARGS = {
  fileName: Schema.String,
  diffStr: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  diffStyle: Schema.Literals(["unified", "split"]),
  wrap: Schema.Boolean,
  commentable: Schema.Boolean,
  /** The translated empty-state text; English when the caller has no locale. */
  emptyLabel: Schema.optionalKey(Schema.String),
  /** apps/web's linked range: selected, and its unchanged lines opened so they show. */
  reveal: Schema.optionalKey(Schema.NullOr(DiffRevealRange)),
};

const viewerSelections = new WeakMap<
  HTMLElement,
  { readonly selection: DiffTextSelection; files: number; readonly stop: () => void }
>();

/**
 * apps/web's StyledDiffCodeView selection, shared by the files of one diff list: a selection in a
 * file outlives its rows, and the file itself, scrolling away, and Select All takes the file
 * pressed last. Each file holds it until its release.
 */
function holdDiffTextSelection(viewer: HTMLElement) {
  let held = viewerSelections.get(viewer);
  if (held === undefined) {
    const selection = new DiffTextSelection();
    // Dragging the list's scrollbar keeps the selection.
    const press = (event: PointerEvent) => {
      if (event.target !== viewer) selection.press(viewer, event);
    };
    const selectAll = (event: KeyboardEvent) => {
      if (!isScopedSelectAll(event, viewer) || isEditableOrSearchTarget(event)) return;
      if (selection.selectAll(viewer)) event.preventDefault();
    };
    viewer.addEventListener("pointerdown", press);
    viewer.addEventListener("keydown", selectAll);
    held = {
      selection,
      files: 0,
      stop: () => {
        viewer.removeEventListener("pointerdown", press);
        viewer.removeEventListener("keydown", selectAll);
        selection.stop();
      },
    };
    viewerSelections.set(viewer, held);
  }
  const entry = held;
  entry.files += 1;
  return {
    selection: entry.selection,
    release: () => {
      entry.files -= 1;
      if (entry.files > 0) return;
      // A jump, as End, unmounts every drawn file before the next ones mount: the selection is
      // the list's, as apps/web's code view's, so it ends once the list has left the page.
      setTimeout(() => {
        if (entry.files > 0 || viewer.isConnected) return;
        entry.stop();
        viewerSelections.delete(viewer);
      });
    },
  };
}

function reviewDiffStream<A extends ReviewDiffArgs>(
  node: HTMLElement,
  initial: A,
  changes: Stream.Stream<A>,
  loadContents: LoadContents | null,
  /**
   * Draw into `node`'s shadow root and leave its light DOM to the view: each annotation is a
   * `<slot>` its card is projected into (apps/web's component-managed annotations).
   */
  slotted = false,
): Stream.Stream<ReviewDiffEvent> {
  return Stream.callback<ReviewDiffEvent>((queue) =>
    Effect.gen(function* () {
      if (typeof window === "undefined" || !("innerHTML" in node)) return;
      const diffs = yield* loadDiffs;
      let args = initial;
      let instance: FileDiff<DiffThreadAnnotation> | null = null;
      let visible = false;
      let drawnTheme = "";
      // Pierre asks for both file sides with a Promise; reads still running end with the mount.
      const runPromise = yield* FiberSet.makeRuntimePromise();
      const viewer = node.closest<HTMLElement>("[data-diff-scroll]");
      const textSelection = viewer === null ? null : holdDiffTextSelection(viewer);
      if (textSelection !== null) {
        yield* Effect.addFinalizer(() => Effect.sync(textSelection.release));
      }
      // Its next instance draws the same file once it scrolls back.
      const fileKey = initial.fileName;

      const loadDiffFiles = (fileDiff: FileDiffMetadata) => {
        const source = args.contents;
        if (!source || !loadContents) return Promise.reject(new Error("No contents source"));
        return runPromise(loadContents(source, fileDiff, args.fileName)).then(
          ({ oldContents, newContents }) => {
            if (!reproducesPatch(fileDiff, oldContents, newContents)) {
              throw new Error(
                messagesFor(undefined)(
                  msg(
                    "This file changed since the diff was loaded. Refresh the diff to expand it.",
                  ),
                ),
              );
            }
            hydrated = true;
            return {
              oldFile:
                fileDiff.type === "rename-pure"
                  ? null
                  : { name: fileDiff.prevName ?? fileDiff.name, contents: oldContents },
              newFile: { name: fileDiff.name, contents: newContents },
            };
          },
        );
      };

      // apps/web's codeViewReveal: a patch-only diff opens a linked line's gap by loading the
      // file, after which the viewer's revealLine opens what is still folded.
      let hydrated = false;
      let revealing: "idle" | "loading" | "done" = "idle";
      let drawnDiff: FileDiffMetadata | null = null;
      let canExpand = false;
      const applyReveal = () => {
        const reveal = args.reveal;
        const current = instance;
        if (reveal == null || current === null || drawnDiff === null || revealing === "done")
          return;
        current.setSelectedLines({ ...reveal });
        if (!hydrated) {
          if (revealing === "loading") return;
          const diff = drawnDiff;
          const ends = [
            [reveal.start, reveal.side],
            [reveal.end, reveal.endSide],
          ] as const;
          const outside = [
            ...new Set(
              ends.flatMap(([line, side]) =>
                removesLine(diff, line, side) ? [] : [additionLineOf(diff, line, side)],
              ),
            ),
          ];
          const opened = canExpand
            ? outside.map((line) =>
                expandPartialDiffToLine(diff, line, (index, direction, count) =>
                  current.expandHunk(index, direction, count),
                ),
              )
            : [];
          if (opened.some(Boolean)) {
            revealing = "loading";
            return;
          }
        } else {
          const startOpened = current.revealLine(reveal.start, reveal.side);
          const endOpened = current.revealLine(reveal.end, reveal.endSide);
          if (startOpened || endOpened) return;
        }
        revealing = "done";
        Queue.offerUnsafe(queue, { _tag: "Revealed" });
      };

      const draw = () => {
        instance?.cleanUp();
        instance = null;
        hydrated = false;
        revealing = "idle";
        if (!slotted) node.innerHTML = "";
        node.style.minHeight = "";
        const fileDiff = buildFileDiffMetadata(diffs, { ...args, oldStr: "", newStr: "" });
        if (!fileDiff) {
          if (slotted) return;
          const empty = document.createElement("div");
          empty.className = "px-3 py-2 font-mono text-xs opacity-60";
          empty.textContent =
            args.emptyLabel ?? messagesFor(undefined)(msg("No patch available for this file."));
          node.appendChild(empty);
          return;
        }
        // apps/web: a withheld file's cut lines end in a note; its full contents would not match
        // them, and would bring back the lines just cut, so it does not expand.
        const cut = hasCutLines(args.diffStr);
        const expandable = Boolean(args.contents) && loadContents !== null && !cut;
        drawnDiff = fileDiff;
        canExpand = expandable;
        const { name, themes } = diffThemesFor(diffs, args.theme);
        drawnTheme = name;
        instance = new diffs.FileDiff({
          theme: themes,
          themeType: args.theme,
          diffStyle: args.diffStyle,
          disableFileHeader: true,
          overflow: args.wrap ? "wrap" : "scroll",
          lineDiffType: "word",
          preferredHighlighter: PREFERRED_HIGHLIGHTER,
          unsafeCSS: cut ? `${DIFF_SURFACE_CSS}\n${CUT_LINES_CSS}` : DIFF_SURFACE_CSS,
          onPostRender: (fileContainer, drawn, phase) => {
            if (cut) markCutLineNotes(fileContainer);
            markLongLineNotes(fileContainer);
            textSelection?.selection.onPostRender(fileContainer, drawn, phase, fileKey);
            // Out of the viewer's render, which an expansion or selection would re-enter.
            if (args.reveal != null && revealing !== "done") queueMicrotask(applyReveal);
          },
          enableGutterUtility: args.commentable,
          enableLineSelection: args.commentable,
          onGutterUtilityClick: (range) =>
            Queue.offerUnsafe(queue, { _tag: "Gutter", range: toLineRange(range) }),
          onLineSelectionEnd: (range) => {
            if (range !== null) {
              Queue.offerUnsafe(queue, { _tag: "Selected", range: toLineRange(range) });
            }
          },
          ...(slotted
            ? {}
            : {
                renderAnnotation: (annotation: { readonly metadata?: DiffThreadAnnotation }) =>
                  annotation.metadata === undefined
                    ? undefined
                    : annotationElement(annotation.metadata, (event) =>
                        Queue.offerUnsafe(queue, event),
                      ),
              }),
          ...(expandable ? { hunkSeparators: "line-info" as const, loadDiffFiles } : {}),
        });
        const lineAnnotations = (args.annotations ?? []).map((annotation) => ({
          side: annotation.side,
          lineNumber: annotation.lineNumber,
          metadata: annotation,
        }));
        instance.render(
          slotted
            ? { fileDiff, fileContainer: node, lineAnnotations }
            : { fileDiff, containerWrapper: node, lineAnnotations },
        );
      };

      node.style.minHeight = `${estimateHeight(args.diffStr)}px`;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const observer = new IntersectionObserver(
            (entries) => {
              if (visible || !entries.some((entry) => entry.isIntersecting)) return;
              visible = true;
              observer.disconnect();
              draw();
            },
            // The review list scrolls inside its own container, which clips the viewport root.
            { root: node.closest("[data-diff-scroll]"), rootMargin: "800px 0px" },
          );
          observer.observe(node);
          // A press inside a slotted card is not a line selection: Pierre listens inside the
          // shadow root, which a capture listener on its host runs before.
          const keepCardPresses = (event: Event) => {
            const target = event.composedPath()[0];
            if (target instanceof Node && target !== node && node.contains(target)) {
              event.stopPropagation();
            }
          };
          if (slotted) node.addEventListener("pointerdown", keepCardPresses, true);
          return { observer, keepCardPresses };
        }),
        ({ observer, keepCardPresses }) =>
          Effect.sync(() => {
            observer.disconnect();
            node.removeEventListener("pointerdown", keepCardPresses, true);
            instance?.cleanUp();
            instance = null;
          }),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          args = next;
          if (visible) draw();
        }),
      ).pipe(Effect.forkScoped);
      yield* onThemeSyntaxChange(() => {
        if (visible && diffThemesFor(diffs, args.theme).name !== drawnTheme) draw();
      });
    }),
  );
}

/**
 * Renders one file's patch once it scrolls near the viewport, so a long
 * stacked review only highlights what the user can see. Emits the lines of each gutter
 * "comment" press and finished line selection.
 */
export const RenderReviewDiff = Mount.makeStream(
  "RenderReviewDiff",
  { args: REVIEW_DIFF_ARGS },
  (node: HTMLDivElement, initial, changes) =>
    reviewDiffStream(node, initial, changes, null).pipe(Stream.filterMap(lineEvent)),
);

/** The pull request whose file expands unchanged lines; null leaves them folded. */
const PULL_REQUEST_CONTENTS_ARG = { contents: Schema.NullOr(PullRequestContentsSource) };

/**
 * `RenderReviewDiff` with review conversations drawn at their lines, as apps/web's Code tab
 * draws them; reports their buttons as well as gutter presses and line selections.
 */
export const RenderAnnotatedReviewDiff = Mount.makeStream(
  "RenderAnnotatedReviewDiff",
  {
    args: {
      ...REVIEW_DIFF_ARGS,
      ...PULL_REQUEST_CONTENTS_ARG,
      annotations: Schema.Array(DiffThreadAnnotation),
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.map(SourceControlApi.SourceControlApi, (api) =>
        reviewDiffStream(node, initial, changes, pullRequestContents(api)),
      ),
    ),
);

/** A gutter press or finished line selection; only a selection explains lines it can't use. */
export interface ReviewLineEvent {
  readonly range: PierreLineRange;
  readonly selected: boolean;
}

const lineEvent = (event: ReviewDiffEvent) =>
  event._tag === "ThreadAction" || event._tag === "LoadMoreComments" || event._tag === "Revealed"
    ? Result.failVoid
    : Result.succeed<ReviewLineEvent>({ range: event.range, selected: event._tag === "Selected" });

/** What a slotted review diff reports: its line presses and selections, and its linked range drawn. */
export type SlottedReviewDiffEvent = Extract<
  ReviewDiffEvent,
  { readonly _tag: "Gutter" | "Selected" | "Revealed" }
>;

const isSlottedEvent = (event: ReviewDiffEvent): event is SlottedReviewDiffEvent =>
  event._tag === "Gutter" || event._tag === "Selected" || event._tag === "Revealed";

/** Pierre's `diffs-container`: draws the diff in its shadow root and shows slotted children. */
export const DiffsContainer = Html.customElement({ tag: "diffs-container" });

/** A diff line that has a child under it; render that child with `diffAnnotationSlot` as `slot`. */
export const DiffAnnotationSlot = Schema.Struct({
  side: Schema.Literals(["additions", "deletions"]),
  lineNumber: Schema.Number,
});
export type DiffAnnotationSlot = typeof DiffAnnotationSlot.Type;

/**
 * `RenderReviewDiff` in a `DiffsContainer` whose children are the cards under the lines `slots`
 * names, as apps/web's Code tab draws review conversations: the cards are ordinary view
 * elements, so they reply, resolve and load more like the Summary tab's. Emits gutter presses
 * and line selections.
 */
export const RenderSlottedReviewDiff = Mount.makeStream(
  "RenderSlottedReviewDiff",
  {
    args: {
      ...REVIEW_DIFF_ARGS,
      ...PULL_REQUEST_CONTENTS_ARG,
      slots: Schema.Array(DiffAnnotationSlot),
    },
  },
  (node: HTMLElement, initial, changes) => {
    const withSlots = (args: typeof initial) => ({
      ...args,
      annotations: args.slots.map((slot) => ({
        side: slot.side,
        lineNumber: slot.lineNumber,
        threads: [],
      })),
    });
    return Stream.unwrap(
      Effect.map(SourceControlApi.SourceControlApi, (api) =>
        reviewDiffStream(
          node,
          withSlots(initial),
          Stream.map(changes, withSlots),
          pullRequestContents(api),
          true,
        ),
      ),
    ).pipe(Stream.filter(isSlottedEvent));
  },
);

/** Pierre's getLineAnnotationName: the slot a line's annotation is projected into. */
export const diffAnnotationSlot = ({ side, lineNumber }: DiffAnnotationSlot) =>
  `annotation-${side}-${lineNumber}`;

/** The slot the caller's empty-state child shows in when there is no patch to draw. */
export const DIFF_EMPTY_SLOT = "empty";

const SelectedRange = Schema.Struct({
  start: Schema.Number,
  side: Schema.Literals(["additions", "deletions"]),
  end: Schema.Number,
  endSide: Schema.Literals(["additions", "deletions"]),
});

/** What a commentable diff reports: a comment begun on lines, or comments its new patch moved. */
export type CommentableDiffEvent =
  | { readonly _tag: "Began"; readonly comment: ReviewCommentContext }
  | { readonly _tag: "Relocated"; readonly comments: ReadonlyArray<ReviewCommentContext> };

const sameLines = (a: ReviewCommentContext, b: ReviewCommentContext) =>
  a.diff === b.diff &&
  a.startIndex === b.startIndex &&
  a.endIndex === b.endIndex &&
  a.rangeLabel === b.rangeLabel &&
  JSON.stringify(a.selection ?? null) === JSON.stringify(b.selection ?? null);

/**
 * `RenderReviewDiff`, with hunk separators that expand unchanged lines, for a `DiffsContainer` whose children are the caller's line
 * annotations, as apps/web's AnnotatableCodeView: Pierre leaves its light DOM to the view
 * (component-managed), so the comments under the lines are ordinary view elements. A gutter
 * press or drag emits a new comment on those lines, with empty text.
 */
export const RenderCommentableReviewDiff = Mount.makeStream(
  "RenderCommentableReviewDiff",
  {
    args: {
      ...REVIEW_DIFF_ARGS,
      expand: Schema.NullOr(DiffContentsSource),
      sectionId: Schema.String,
      sectionTitle: Schema.String,
      slots: Schema.Array(DiffAnnotationSlot),
      /** The lines an open draft comments on; the gutter and line selection rest meanwhile. */
      drafting: Schema.NullOr(SelectedRange),
      /** The file's queued comments and draft, which a refreshed patch moves onto their lines. */
      comments: Schema.optionalKey(Schema.Array(ReviewCommentContext)),
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.unwrap(
      Effect.map(FilesApi.FilesApi, (files) =>
        Stream.callback<CommentableDiffEvent>((queue) =>
          Effect.gen(function* () {
            if (typeof window === "undefined" || !("attachShadow" in node)) return;
            const diffs = yield* loadDiffs;
            const runPromise = yield* FiberSet.makeRuntimePromise();
            let args = initial;
            let visible = false;
            let drawnTheme = "";
            let parsed: { readonly key: string; readonly diff: FileDiffMetadata | null } | null =
              null;
            let instance: FileDiff<undefined> | null = null;
            /** The user's own selection, as Pierre last reported it. */
            let selection: SelectedLineRange | null = null;
            let renderedOptionsKey = "";
            let emptySlot: HTMLSlotElement | null = null;
            let drawnDrafting = "null";
            let relocatedKey: string | null = null;
            const viewer = node.closest<HTMLElement>("[data-diff-scroll]");
            const textSelection = viewer === null ? null : holdDiffTextSelection(viewer);
            if (textSelection !== null)
              yield* Effect.addFinalizer(() => Effect.sync(textSelection.release));
            // Its next instance draws the same file once it scrolls back.
            const fileKey = `${args.sectionId}\u0000${args.fileName}`;

            const fileDiffOf = () => {
              const key = `${args.fileName}\u0000${args.diffStr}`;
              if (parsed?.key !== key) {
                parsed = {
                  key,
                  diff: buildFileDiffMetadata(diffs, { ...args, oldStr: "", newStr: "" }),
                };
              }
              return parsed.diff;
            };

            const loadDiffFiles = (fileDiff: FileDiffMetadata) => {
              const source = args.expand;
              if (!source) return Promise.reject(new Error("No contents source"));
              return runPromise(
                files.getDiffFileContents(source).pipe(
                  Effect.map(({ oldContents, newContents }) => ({
                    oldFile: { name: fileDiff.prevName ?? fileDiff.name, contents: oldContents },
                    newFile: { name: fileDiff.name, contents: newContents },
                  })),
                ),
              );
            };

            const beginComment = (range: SelectedLineRange) => {
              const fileDiff = fileDiffOf();
              if (fileDiff === null) return;
              const comment = buildDiffReviewComment({
                id: `diff-comment-${SecureRandom.uuidV4Unsafe()}`,
                sectionId: args.sectionId,
                sectionTitle: args.sectionTitle,
                filePath: args.fileName,
                fileDiff,
                range,
                text: "",
              });
              if (comment !== null) Queue.offerUnsafe(queue, { _tag: "Began", comment });
            };

            // A new patch can move the lines the file's comments quote; they follow them.
            const relocate = () => {
              const comments = args.comments ?? [];
              const key = `${args.fileName}\u0000${args.diffStr}`;
              if (comments.length === 0 || key === relocatedKey) return;
              const fileDiff = fileDiffOf();
              if (fileDiff === null) return;
              relocatedKey = key;
              const moved = comments.flatMap((comment) => {
                const relocated = relocateDiffReviewComment(fileDiff, comment);
                return relocated === null || sameLines(relocated, comment)
                  ? []
                  : [{ ...comment, ...relocated, text: comment.text }];
              });
              if (moved.length > 0)
                Queue.offerUnsafe(queue, { _tag: "Relocated", comments: moved });
            };

            const optionsOf = (): FileDiffOptions<undefined, undefined> => {
              const { themes } = diffThemesFor(diffs, args.theme);
              const open = args.commentable && args.drafting === null;
              return {
                theme: themes,
                themeType: args.theme,
                diffStyle: args.diffStyle,
                disableFileHeader: true,
                overflow: args.wrap ? "wrap" : "scroll",
                lineDiffType: "word",
                preferredHighlighter: PREFERRED_HIGHLIGHTER,
                unsafeCSS: DIFF_SURFACE_CSS,
                onPostRender: (container, drawn, phase) =>
                  textSelection?.selection.onPostRender(container, drawn, phase, fileKey),
                enableGutterUtility: open,
                enableLineSelection: open,
                onLineSelected: (range: SelectedLineRange | null) => {
                  selection = range;
                },
                onGutterUtilityClick: beginComment,
                ...(args.expand ? { hunkSeparators: "line-info" as const, loadDiffFiles } : {}),
              };
            };

            const showEmpty = (empty: boolean) => {
              const root = node.shadowRoot;
              if (root === null) return;
              if (empty && emptySlot === null) {
                emptySlot = document.createElement("slot");
                emptySlot.name = DIFF_EMPTY_SLOT;
                root.appendChild(emptySlot);
              } else if (!empty) {
                emptySlot?.remove();
                emptySlot = null;
              }
            };

            const renderInstance = (forceRender: boolean) => {
              const fileDiff = fileDiffOf();
              if (instance === null || fileDiff === null) return;
              instance.render({
                fileDiff,
                fileContainer: node,
                lineAnnotations: args.slots.map((slot) => ({ ...slot })),
                forceRender,
              });
            };

            const draw = () => {
              const fileDiff = fileDiffOf();
              node.style.minHeight = "";
              if (fileDiff === null) {
                instance?.cleanUp();
                instance = null;
                showEmpty(true);
                return;
              }
              showEmpty(false);
              const { name } = diffThemesFor(diffs, args.theme);
              drawnTheme = name;
              const optionsKey = JSON.stringify([
                name,
                args.theme,
                args.diffStyle,
                args.wrap,
                args.commentable,
                args.drafting === null,
                args.expand,
              ]);
              const options = optionsOf();
              const changed = optionsKey !== renderedOptionsKey;
              if (instance === null) {
                // Pierre asks its owner to draw again, as on a highlight or a theme load.
                instance = new diffs.FileDiff<undefined>(options, undefined, () =>
                  renderInstance(false),
                );
              } else if (changed) {
                instance.setOptions(options);
                // apps/web: a selection kept into stacked view that ends on a context row's
                // left side has no comment button there, so it is dropped.
                if (
                  args.diffStyle === "unified" &&
                  args.drafting === null &&
                  selection !== null &&
                  stackedSelectionHidesComment(fileDiff, selection)
                ) {
                  selection = null;
                  instance.setSelectedLines(null);
                }
              }
              renderedOptionsKey = optionsKey;
              renderInstance(changed);
              // The draft's lines stay selected while it is open; the user's own selection is
              // left alone otherwise.
              const drafting = JSON.stringify(args.drafting);
              if (drafting !== drawnDrafting) {
                drawnDrafting = drafting;
                instance.setSelectedLines(args.drafting === null ? null : { ...args.drafting });
              }
            };

            node.style.minHeight = `${estimateHeight(args.diffStr)}px`;
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const observer = new IntersectionObserver(
                  (entries) => {
                    if (visible || !entries.some((entry) => entry.isIntersecting)) return;
                    visible = true;
                    observer.disconnect();
                    draw();
                  },
                  { root: node.closest("[data-diff-scroll]"), rootMargin: "800px 0px" },
                );
                observer.observe(node);
                // A press inside a comment is not a line selection: Pierre listens inside the
                // shadow root, which a capture listener on its host runs before.
                const keepCommentPresses = (event: Event) => {
                  const target = event.composedPath()[0];
                  if (target instanceof Element && target.closest(COMMENT_ANNOTATION_SELECTOR)) {
                    event.stopPropagation();
                  }
                };
                node.addEventListener("pointerdown", keepCommentPresses, true);
                return { observer, keepCommentPresses };
              }),
              ({ observer, keepCommentPresses }) =>
                Effect.sync(() => {
                  observer.disconnect();
                  node.removeEventListener("pointerdown", keepCommentPresses, true);
                  instance?.cleanUp();
                  instance = null;
                }),
            );
            relocate();
            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => {
                args = next;
                relocate();
                if (visible) draw();
              }),
            ).pipe(Effect.forkScoped);
            yield* onThemeSyntaxChange(() => {
              if (visible && diffThemesFor(diffs, args.theme).name !== drawnTheme) draw();
            });
          }),
        ),
      ),
    ),
);

/** Marks a review comment drawn under a diff or file line, as apps/web's. */
export const COMMENT_ANNOTATION_ATTRIBUTE = "data-diff-comment-annotation";
const COMMENT_ANNOTATION_SELECTOR = `[${COMMENT_ANNOTATION_ATTRIBUTE}]`;

// A preview appears at once, as the editable view does, instead of fading in as a diff mounts.
const READ_ONLY_SOURCE_CSS = `${DIFF_SURFACE_CSS}
[data-file] {
  transition: none;
}
`;

const isEditableElement = (node: EventTarget) =>
  isElementOfAnyWindow(node) &&
  (node.matches("input, textarea") ||
    ("isContentEditable" in node && node.isContentEditable === true));

const isSearchElement = (node: EventTarget) =>
  isElementOfAnyWindow(node) && node.matches("[data-search-panel]");

/** apps/web's isScopedSelectAllEvent: Cmd/Ctrl+A pressed inside the surface. */
const isScopedSelectAll = (event: KeyboardEvent, surface: HTMLElement) =>
  !event.defaultPrevented &&
  !event.isComposing &&
  (isMacPlatform(currentPlatform())
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey) &&
  !event.shiftKey &&
  !event.altKey &&
  resolveEventKeys(event).has("a") &&
  event.target instanceof Node &&
  surface.contains(event.target);

/**
 * apps/web's ReadOnlySourcePreview selection: Select All takes the whole file and a selection
 * outlives the rows scrolled out of view, so copy returns all of it. Returns the cleanup.
 */
function keepSourceSelection(
  node: HTMLElement,
  selection: SourceSelection,
  rows: () => ReturnType<typeof fileRows>,
) {
  const root = () => node.querySelector("diffs-container")?.shadowRoot ?? null;
  const sync = () => {
    const shadowRoot = root();
    if (shadowRoot) selection.sync(shadowRoot, rows());
  };
  // A drag that autoscrolls is usually released outside the preview.
  const release = (event: PointerEvent) => {
    const shadowRoot = root();
    if (shadowRoot) selection.release(event, shadowRoot, rows());
  };
  const allowCopy = (event: Event) => selection.allowCopy(event);
  const copy = (event: ClipboardEvent) => {
    if (event.composedPath().some((target) => isEditableElement(target) || isSearchElement(target)))
      return;
    const shadowRoot =
      (isElementOfAnyWindow(event.target)
        ? event.target.closest("diffs-container")?.shadowRoot
        : undefined) ?? root();
    const copied = shadowRoot ? selection.copy(shadowRoot, rows()) : undefined;
    if (copied === undefined || event.clipboardData === null) return;
    event.clipboardData.setData("text/plain", copied);
    event.preventDefault();
  };
  const selectAll = (event: KeyboardEvent) => {
    if (!isScopedSelectAll(event, node) || event.composedPath().some(isEditableElement)) return;
    event.preventDefault();
    const shadowRoot = root();
    const pre = shadowRoot?.querySelector("pre");
    if (!shadowRoot || !pre || pre.childNodes.length === 0) return;
    selection.selectAll(shadowRoot, pre, rows());
  };
  const press = (event: PointerEvent) => {
    if (isElementOfAnyWindow(event.target) && event.target.closest("[data-search-panel]")) return;
    selection.press(event, root() ?? undefined, rows());
  };
  document.addEventListener("selectionchange", sync);
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", release, true);
  node.addEventListener("beforecopy", allowCopy);
  node.addEventListener("copy", copy);
  node.addEventListener("keydown", selectAll);
  node.addEventListener("pointerdown", press);
  // Scrolling unmounts rows, and a selection made in the same task has not been reported yet.
  node.addEventListener("scroll", sync, { capture: true, passive: true });
  return () => {
    document.removeEventListener("selectionchange", sync);
    window.removeEventListener("pointerup", release, true);
    window.removeEventListener("pointercancel", release, true);
    node.removeEventListener("beforecopy", allowCopy);
    node.removeEventListener("copy", copy);
    node.removeEventListener("keydown", selectAll);
    node.removeEventListener("pointerdown", press);
    node.removeEventListener("scroll", sync, { capture: true });
  };
}

export const PierreFileArgs = Schema.Struct({
  fileName: Schema.String,
  contents: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  wrap: Schema.Boolean,
  /** Files with more lines than this render without highlighting; omitted keeps Pierre's. */
  tokenizeMaxLength: Schema.optionalKey(Schema.Number),
  /** Shrinks the view to its rendered file, up to this height, as apps/web's notebook cells. */
  maxHeight: Schema.optionalKey(Schema.Number),
  /** A 1-based line to scroll to the middle of the view, as a chat file link's. */
  revealLine: Schema.optionalKey(Schema.Number),
  /** Names the file per environment and thread, so the view goes back to where it was read. */
  positionKey: Schema.optionalKey(Schema.String),
});
type PierreFileArgs = typeof PierreFileArgs.Type;

/**
 * apps/web's ReadOnlySourcePreview: a whole file in Pierre's virtualised CodeView, so only the
 * lines in view are in the DOM, with CodeView's own find. `node` is the scroll container. New
 * contents update the one item in place, so a file that grows as it downloads keeps its view and
 * scroll position. Runs until `changes` ends; `onChange` sees each change after it is drawn.
 */
export const drawPierreFile = Effect.fn("drawPierreFile")(function* <A extends PierreFileArgs>(
  node: HTMLElement,
  initial: A,
  changes: Stream.Stream<A>,
  selection: SourceSelection,
  onChange: (previous: A, next: A) => void = () => undefined,
) {
  const diffs = yield* loadDiffs;
  let current = initial;
  let drawnTheme = "";
  let version = 0;
  let rows = fileRows(initial.contents);
  const currentRows = () =>
    rows.text === current.contents ? rows : (rows = fileRows(current.contents));
  yield* Effect.acquireRelease(
    Effect.sync(() => keepSourceSelection(node, selection, currentRows)),
    (release) => Effect.sync(release),
  );

  const optionsOf = (args: A): CodeViewOptions<undefined, undefined> => {
    const { name, themes } = diffThemesFor(diffs, args.theme);
    drawnTheme = name;
    return {
      theme: themes,
      themeType: args.theme,
      disableFileHeader: true,
      overflow: args.wrap ? "wrap" : "scroll",
      preferredHighlighter: PREFERRED_HIGHLIGHTER,
      ...(args.tokenizeMaxLength === undefined
        ? {}
        : { tokenizeMaxLength: args.tokenizeMaxLength }),
      unsafeCSS: READ_ONLY_SOURCE_CSS,
      // apps/web's StyledDiffCodeView metrics: no gap above the file, Pierre's 8px below.
      itemMetrics: { spacing: 0, paddingTop: 0, paddingBottom: 8 },
      layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
      onPostRender: (fileNode: HTMLElement, _instance, phase) => {
        if (phase !== "unmount" && fileNode.shadowRoot) {
          selection.render(fileNode.shadowRoot, currentRows());
          markLongLineNotes(fileNode);
        }
        const max = current.maxHeight;
        if (max === undefined) return;
        node.style.height = `${Math.min(max, Math.ceil(fileNode.getBoundingClientRect().height))}px`;
      },
    };
  };
  const itemOf = (args: A): CodeViewItem<undefined> => ({
    id: "source",
    type: "file",
    version,
    file: { name: args.fileName, contents: args.contents },
  });

  if (initial.maxHeight !== undefined) {
    const lines = initial.contents.split("\n").length;
    node.style.height = `${Math.min(initial.maxHeight, lines * 20 + 16)}px`;
  }
  const view = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const instance = new diffs.CodeView<undefined, undefined>(optionsOf(initial));
      instance.setup(node);
      instance.setItems([itemOf(initial)]);
      instance.render(true);
      return instance;
    }),
    (instance) => Effect.sync(() => instance.cleanUp()),
  );
  const reveal = (line: number | undefined) => {
    if (line !== undefined && line > 0) {
      view.scrollTo({ type: "line", id: "source", lineNumber: line, align: "center" });
    }
  };
  const scroll = yield* keepFileScroll(node, initial.positionKey, initial.revealLine ?? 0, {
    root: () => node.querySelector("diffs-container")?.shadowRoot ?? null,
    scrollToLine: (lineNumber) =>
      view.scrollTo({ type: "line", id: "source", lineNumber, align: "start" }),
  });
  if (!scroll.restored) reveal(initial.revealLine);
  const redraw = () => {
    view.setOptions(optionsOf(current));
    view.render(true);
  };
  yield* onThemeSyntaxChange(() => {
    if (diffThemesFor(diffs, current.theme).name !== drawnTheme) redraw();
  });
  yield* Stream.runForEach(changes, (next) =>
    Effect.sync(() => {
      const previous = current;
      current = next;
      if (
        next.theme !== previous.theme ||
        next.wrap !== previous.wrap ||
        next.tokenizeMaxLength !== previous.tokenizeMaxLength
      ) {
        redraw();
      }
      if (next.contents !== previous.contents || next.fileName !== previous.fileName) {
        version += 1;
        view.updateItem(itemOf(next));
      }
      if (next.revealLine !== previous.revealLine) {
        scroll.revealed(next.revealLine ?? 0);
        reveal(next.revealLine);
      }
      onChange(previous, next);
    }),
  );
});

/** `drawPierreFile` as a mount on its scroll container. */
export const RenderPierreFile = Mount.make(
  "RenderPierreFile",
  { args: PierreFileArgs.fields },
  (node: HTMLDivElement, initial, changes) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (typeof window === "undefined" || !("innerHTML" in node)) return Component.noop;
        yield* drawPierreFile(node, initial, changes, new SourceSelection());
        return Component.noop;
      }),
    ),
);
