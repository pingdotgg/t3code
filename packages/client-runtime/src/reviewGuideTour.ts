import type { FileDiffMetadata } from "@pierre/diffs";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import type {
  PullRequestDiffResult,
  PullRequestReviewThread,
} from "@t3tools/contracts/pullRequest";
import type {
  PullRequestReviewGuideExcerpt,
  PullRequestReviewGuideResult,
  PullRequestReviewGuideStop,
} from "@t3tools/contracts/pullRequestReviewGuide";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

/** The read error of a guide whose run cannot be followed because its environment dropped. */
export const REVIEW_GUIDE_DISCONNECTED = msg("The environment is not connected.");

/** The saved guide, whether one is being written, and whether it predates the current head. */
export function reviewGuideState(
  data: PullRequestReviewGuideResult | null,
  {
    readError = null,
    starting = false,
    connected = true,
  }: {
    readonly readError?: string | null;
    readonly starting?: boolean;
    readonly connected?: boolean;
  } = {},
) {
  const guide = data?.guide ?? null;
  const lastRunning = data?.run?._tag === "Running";
  return {
    guide,
    // A failed read retains the last run. A pending local write still counts as progress.
    running: starting || (lastRunning && connected && readError === null),
    // Follows the last known run, so polling recovers after a failed read.
    polling: connected && (starting || lastRunning),
    // A disconnected query answers with its saved result instead of an error.
    disconnected: lastRunning && !connected && !starting,
    stale: guide !== null && data?.currentHeadSha != null && guide.headSha !== data.currentHeadSha,
    failure:
      data?.run?._tag === "Failed" && data.run.headSha === data.currentHeadSha
        ? data.run.detail
        : null,
  };
}

export type GuideDiffFocus = {
  readonly side: "old" | "new";
  readonly endSide?: "old" | "new";
  readonly start: number;
  readonly end: number;
};

/** Where a review thread sits in the current diff. An outdated thread's line is from an older one. */
export function reviewThreadDiffFocus(
  thread: Pick<PullRequestReviewThread, "line" | "side" | "isOutdated">,
): GuideDiffFocus | undefined {
  if (!thread.line || thread.isOutdated) return undefined;
  return { side: thread.side === "left" ? "old" : "new", start: thread.line, end: thread.line };
}

type FocusableDiffRow = {
  readonly kind: string;
  readonly fileId?: string | undefined;
  readonly oldLineNumber?: number | null | undefined;
  readonly newLineNumber?: number | null | undefined;
};

/** The line rows of `fileId` a guide excerpt covers, for a diff opened at the excerpt. */
export function guideFocusedRows<Row extends FocusableDiffRow>(
  rows: readonly Row[],
  fileId: string | undefined,
  focus: GuideDiffFocus | undefined,
): Row[] {
  if (!fileId || !focus) return [];
  if (focus.endSide && focus.endSide !== focus.side) {
    const start = rows.findIndex(
      (row) =>
        row.fileId === fileId &&
        (focus.side === "old" ? row.oldLineNumber : row.newLineNumber) === focus.start,
    );
    const end = rows.findIndex(
      (row) =>
        row.fileId === fileId &&
        (focus.endSide === "old" ? row.oldLineNumber : row.newLineNumber) === focus.end,
    );
    return start < 0 || end < 0
      ? []
      : rows
          .slice(Math.min(start, end), Math.max(start, end) + 1)
          .filter((row) => row.fileId === fileId && row.kind === "line");
  }
  return rows.filter((row) => {
    const line = focus.side === "old" ? row.oldLineNumber : row.newLineNumber;
    return (
      row.fileId === fileId &&
      row.kind === "line" &&
      line != null &&
      line >= focus.start &&
      line <= focus.end
    );
  });
}

export function stepTourPosition(current: number, delta: 1 | -1, stopCount: number): number {
  return Math.max(Math.min(current + delta, stopCount - 1), 0);
}

const diffPageFiles = new WeakMap<PullRequestDiffResult, ReadonlyArray<FileDiffMetadata>>();

function parseDiffPage(result: PullRequestDiffResult): ReadonlyArray<FileDiffMetadata> {
  let files = diffPageFiles.get(result);
  if (files === undefined) {
    try {
      files = parsePatchFiles(result.patch).flatMap((patch) => patch.files);
    } catch {
      // A page that does not parse leaves its excerpts on the "not in the loaded diff" note.
      files = [];
    }
    diffPageFiles.set(result, files);
  }
  return files;
}

/** The loaded files by path and former path. Each page is parsed once, however many follow it. */
export function guideDiffFiles(
  pages: ReadonlyArray<{ readonly result: PullRequestDiffResult }>,
): ReadonlyMap<string, FileDiffMetadata> {
  const files = new Map<string, FileDiffMetadata>();
  for (const page of pages) {
    for (const file of parseDiffPage(page.result)) {
      files.set(file.name, file);
      if (file.prevName) files.set(file.prevName, file);
    }
  }
  return files;
}

export function stopFilePaths(stop: PullRequestReviewGuideStop): ReadonlyArray<string> {
  return [
    ...new Set([
      ...stop.excerpts.map((excerpt) => excerpt.path),
      ...stop.files.map((file) => file.path),
    ]),
  ];
}

export function stopSubline(stop: PullRequestReviewGuideStop, resolve: M = mSource): string {
  const count = stopFilePaths(stop).length;
  if (count === 0) return resolve(msg("Context, no code"));
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} file`,
        other: part`${{ count }} files`,
      },
    )}`,
  );
}

function noteMarker(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

export interface DiffRow {
  readonly kind: "context" | "addition" | "deletion";
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly oldAt: number;
  readonly newAt: number;
  readonly text: string;
  readonly hunk: number;
}

export function fileDiffRows(file: FileDiffMetadata): ReadonlyArray<DiffRow> {
  return rowsForHunks(file, 0, file.hunks.length - 1);
}

function rowsForHunks(file: FileDiffMetadata, first: number, last: number) {
  const rows: DiffRow[] = [];
  for (let hunkIndex = first; hunkIndex <= last; hunkIndex += 1) {
    const hunk = file.hunks[hunkIndex]!;
    let oldAt = hunk.deletionStart;
    let newAt = hunk.additionStart;
    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        for (let offset = 0; offset < content.lines; offset += 1) {
          rows.push({
            kind: "context",
            oldLine: oldAt,
            newLine: newAt,
            oldAt,
            newAt,
            text: file.additionLines[content.additionLineIndex + offset] ?? "",
            hunk: hunkIndex,
          });
          oldAt += 1;
          newAt += 1;
        }
        continue;
      }
      for (let offset = 0; offset < content.deletions; offset += 1) {
        rows.push({
          kind: "deletion",
          oldLine: oldAt,
          newLine: null,
          oldAt,
          newAt,
          text: file.deletionLines[content.deletionLineIndex + offset] ?? "",
          hunk: hunkIndex,
        });
        oldAt += 1;
      }
      for (let offset = 0; offset < content.additions; offset += 1) {
        rows.push({
          kind: "addition",
          oldLine: null,
          newLine: newAt,
          oldAt,
          newAt,
          text: file.additionLines[content.additionLineIndex + offset] ?? "",
          hunk: hunkIndex,
        });
        newAt += 1;
      }
    }
  }
  return rows;
}

type ExcerptRange = Pick<PullRequestReviewGuideExcerpt, "side" | "start" | "end">;

/** Count all displayed rows, but only build the hunks needed for this excerpt. */
export function fileDiffExcerpt(file: FileDiffMetadata, excerpt: ExcerptRange) {
  let first = file.hunks.length;
  let last = -1;
  let total = 0;
  for (let index = 0; index < file.hunks.length; index += 1) {
    const hunk = file.hunks[index]!;
    total += hunk.unifiedLineCount;
    const start = excerpt.side === "new" ? hunk.additionStart : hunk.deletionStart;
    const count = excerpt.side === "new" ? hunk.additionCount : hunk.deletionCount;
    if (count > 0 && start <= excerpt.end && start + count > excerpt.start) {
      first = Math.min(first, index);
      last = index;
    }
  }
  // Keep intervening hunks even when they only contain lines on the opposite side.
  return { rows: excerptRows(rowsForHunks(file, first, last), excerpt), total };
}

export function excerptRows(
  rows: ReadonlyArray<DiffRow>,
  excerpt: ExcerptRange,
): ReadonlyArray<DiffRow> {
  const lineOf = (row: DiffRow) => (excerpt.side === "new" ? row.newLine : row.oldLine);
  const inRange = (row: DiffRow) => {
    const line = lineOf(row);
    return line !== null && line >= excerpt.start && line <= excerpt.end;
  };
  let first = rows.findIndex(inRange);
  if (first === -1) return [];
  let last = rows.findLastIndex(inRange);
  const sameHunk = (index: number, anchor: number) => rows[index]?.hunk === rows[anchor]?.hunk;
  if (excerpt.side === "new" && rows[first]?.kind === "addition") {
    while (first > 0 && rows[first - 1]?.kind === "deletion" && sameHunk(first - 1, first)) {
      first -= 1;
    }
  }
  if (excerpt.side === "old" && rows[last]?.kind === "deletion") {
    while (
      last < rows.length - 1 &&
      rows[last + 1]?.kind === "addition" &&
      sameHunk(last + 1, last)
    ) {
      last += 1;
    }
  }
  return rows.slice(first, last + 1);
}

const ROW_PREFIX = { context: " ", addition: "+", deletion: "-" } as const;

export function rowsToPatch(
  path: string,
  previousPath: string,
  rows: ReadonlyArray<DiffRow>,
): string {
  if (rows.length === 0) return "";
  const oldName = quoteGitPatchPath(`a/${previousPath}`);
  const newName = quoteGitPatchPath(`b/${path}`);
  const lines = [`diff --git ${oldName} ${newName}`, `--- ${oldName}`, `+++ ${newName}`];
  let start = 0;
  while (start < rows.length) {
    let end = start;
    while (end + 1 < rows.length && rows[end + 1]?.hunk === rows[start]?.hunk) end += 1;
    const group = rows.slice(start, end + 1);
    const head = group[0]!;
    const oldCount = group.filter((row) => row.oldLine !== null).length;
    const newCount = group.filter((row) => row.newLine !== null).length;
    // Git names the line before an empty side, so a pure insertion after line 9 is `-9,0`.
    const oldStart = oldCount === 0 ? Math.max(head.oldAt - 1, 0) : head.oldAt;
    const newStart = newCount === 0 ? Math.max(head.newAt - 1, 0) : head.newAt;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const row of group) {
      lines.push(`${ROW_PREFIX[row.kind]}${row.text.replace(/\n$/, "")}`);
      if (!row.text.endsWith("\n")) lines.push("\\ No newline at end of file");
    }
    start = end + 1;
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The renderer fills the code around a hunk from both files and needs them to agree
 * outside it, which the real old file does not wherever another hunk changed lines.
 */
export function excerptExpansionOldContents(
  newContents: string,
  rows: ReadonlyArray<DiffRow>,
): string | null {
  const head = rows[0];
  if (head === undefined || rows.some((row) => row.hunk !== head.hunk)) return null;
  const newLines = newContents.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const before = head.newAt - 1;
  const newCount = rows.filter((row) => row.newLine !== null).length;
  const oldBefore = head.oldAt - 1;
  const prefix = newLines.slice(0, before);
  const oldPrefix =
    oldBefore >= prefix.length
      ? [...Array.from({ length: oldBefore - prefix.length }, () => "\n"), ...prefix]
      : prefix.slice(prefix.length - oldBefore);
  const oldRows = rows.filter((row) => row.oldLine !== null).map((row) => row.text);
  const suffix = newLines.slice(before + newCount);
  // Synthetic context still needs its own line after an old EOF row.
  if (suffix.length > 0 && oldRows.at(-1)?.endsWith("\n") === false) oldRows.push("\n");
  return [...oldPrefix, ...oldRows, ...suffix].join("");
}

export function letterStopNotes(stop: PullRequestReviewGuideStop) {
  const lettered = stop.notes.map((note, index) => ({ marker: noteMarker(index), note }));
  const byExcerpt = stop.excerpts.map((excerpt) => {
    const lines = new Map<number, Array<{ marker: string; title: string }>>();
    for (const { marker, note } of lettered) {
      if (note.path !== excerpt.path || note.line < excerpt.start || note.line > excerpt.end) {
        continue;
      }
      const entry = { marker, title: note.title };
      const list = lines.get(note.line);
      if (list === undefined) lines.set(note.line, [entry]);
      else list.push(entry);
    }
    return [...lines].map(([line, markers]) => ({ line, markers }));
  });
  return { lettered, byExcerpt };
}
