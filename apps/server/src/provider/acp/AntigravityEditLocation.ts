// oxlint-disable effecttsgo/node-builtin-import -- the tool-call normalizer is synchronous
import * as NodeFS from "node:fs";

import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch, type StructuredPatchHunk } from "diff";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const PRE_EDIT_FILE_LIMIT = 1024 * 1024;
// The live preview runs synchronously. One budget covers every chunk in a call: the generic
// ACP formatter's edit-distance limit, plus a size limit that skips diffing entirely.
const EDIT_DIFF_BUDGET = 1_000;
const EDIT_TEXT_BUDGET = 256 * 1024;

/** The edit is too large to preview cheaply; the turn's checkpoint diff still shows it. */
export const ANTIGRAVITY_EDIT_DIFF_OMITTED = Symbol("AntigravityEditDiffOmitted");
const SNIPPET_LABEL = " snippet, line unknown";

/** True when no chunk could be placed; a patch never mixes placed and unplaced chunks. */
export function isAntigravitySnippetPatch(patch: string): boolean {
  return /^@@ .* @@.*$/m.exec(patch)?.[0].endsWith(SNIPPET_LABEL) === true;
}

// The runtime reads a missing, 0 or invalid line as unspecified.
const Line = Schema.optional(Schema.Unknown);
const decodeLine = Schema.decodeUnknownOption(PositiveInt);
const lineOf = (value: unknown) => Option.getOrUndefined(decodeLine(value));
const ReplacementChunk = Schema.Struct({
  TargetContent: Schema.String,
  ReplacementContent: Schema.String,
  StartLine: Line,
  EndLine: Line,
});
// replace_file_content sends one chunk at the top level; multi_replace_file_content sends a list.
const decodeEditInput = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ ReplacementChunks: Schema.NonEmptyArray(ReplacementChunk) }),
    ReplacementChunk,
  ]),
);
const decodeLocations = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ line: Line })));
// The runtime accepts edit arguments in either casing.
const PASCAL_KEYS: Readonly<Record<string, string>> = {
  replacement_chunks: "ReplacementChunks",
  target_content: "TargetContent",
  replacement_content: "ReplacementContent",
  start_line: "StartLine",
  end_line: "EndLine",
};
const pascalKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(pascalKeys);
  if (typeof value !== "object" || value === null) return value;
  const fields: Record<string, unknown> = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(fields)) {
    const pascal = PASCAL_KEYS[key];
    // Like the runtime, a present PascalCase value wins over its snake_case alias.
    if (pascal === undefined) result[key] ??= pascalKeys(entry);
    else if (fields[pascal] == null) result[pascal] = pascalKeys(entry);
  }
  return result;
};

/** Reads a small file for snippet matching; edits to large or unreadable files stay unlocated. */
export function readAntigravityPreEditFile(path: string): string | undefined {
  try {
    const stat = NodeFS.statSync(path);
    return stat.isFile() && stat.size <= PRE_EDIT_FILE_LIMIT
      ? NodeFS.readFileSync(path, "utf8")
      : undefined;
  } catch {
    return undefined;
  }
}

/** The line of the snippet's only match starting within `from`..`to`, if it spans whole lines. */
function uniqueStartLine(
  text: string | undefined,
  snippet: string,
  from = 1,
  to = Number.POSITIVE_INFINITY,
): number | undefined {
  if (text === undefined || snippet === "") return undefined;
  let found: { readonly line: number; readonly whole: boolean } | undefined;
  let line = 1;
  let lineStart = 0;
  let nextBreak = text.indexOf("\n");
  for (let index = text.indexOf(snippet); index !== -1; index = text.indexOf(snippet, index + 1)) {
    while (nextBreak !== -1 && nextBreak < index) {
      line++;
      lineStart = nextBreak + 1;
      nextBreak = text.indexOf("\n", lineStart);
    }
    if (line > to) break;
    if (line < from) continue;
    if (found !== undefined) return undefined;
    const end = index + snippet.length;
    // A hunk replaces whole lines.
    const whole =
      index === lineStart && (end === text.length || snippet.endsWith("\n") || text[end] === "\n");
    found = { line, whole };
  }
  return found?.whole === true ? found.line : undefined;
}

function snippetHunks(
  oldText: string,
  newText: string,
  maxEditLength: number,
): StructuredPatchHunk[] | undefined {
  const before = oldText.replaceAll("\r\n", "\n");
  const after = newText.replaceAll("\r\n", "\n");
  // A target without its newline keeps the line's own newline, on both sides.
  const eol = before.endsWith("\n") ? "" : "\n";
  return structuredPatch("", "", before + eol, after + eol, undefined, undefined, {
    maxEditLength,
  })?.hunks;
}

const changedLines = (hunks: ReadonlyArray<StructuredPatchHunk>) =>
  hunks.reduce(
    (total, hunk) =>
      total + hunk.lines.filter((line) => line.startsWith("+") || line.startsWith("-")).length,
    0,
  );

/**
 * Antigravity reports replacements as bare old/new snippets. `StartLine` only starts the
 * runtime's search range, so a chunk is placed at its unique match in the pre-edit file within
 * that range. All-unplaced chunks get hunks labeled as snippets; a mix is omitted.
 */
export function antigravityEditPatch(input: {
  readonly path: string;
  readonly rawInput: unknown;
  readonly locations?: unknown;
  /** Pass only while the edit is pending, when the file still holds the old text. */
  readonly readPreEditFile?: ((path: string) => string | undefined) | undefined;
}): string | typeof ANTIGRAVITY_EDIT_DIFF_OMITTED | undefined {
  const edit = Option.getOrUndefined(decodeEditInput(pascalKeys(input.rawInput)));
  if (edit === undefined) return undefined;
  const announced = lineOf(Option.getOrUndefined(decodeLocations(input.locations))?.[0]?.line);
  const listed = "ReplacementChunks" in edit ? edit.ReplacementChunks : [edit];
  const chunks = listed.map((chunk) => ({
    ...chunk,
    StartLine: lineOf(chunk.StartLine) ?? (listed.length === 1 ? announced : undefined),
    EndLine: lineOf(chunk.EndLine),
  }));
  let file: string | undefined;
  let fileRead = false;
  const textSize = chunks.reduce(
    (total, chunk) => total + chunk.TargetContent.length + chunk.ReplacementContent.length,
    0,
  );
  if (textSize > EDIT_TEXT_BUDGET) return ANTIGRAVITY_EDIT_DIFF_OMITTED;
  let budget = EDIT_DIFF_BUDGET;
  const placed: Array<{ readonly start: number; readonly hunks: StructuredPatchHunk[] }> = [];
  const snippets: StructuredPatchHunk[] = [];
  for (const chunk of chunks) {
    // Whether a changed final line break, or a cleared line, splits, joins or removes lines
    // depends on what follows the match. Only a whole-line delete is certain.
    const targetEndsLine = chunk.TargetContent.endsWith("\n");
    if (
      chunk.ReplacementContent === ""
        ? !targetEndsLine
        : targetEndsLine !== chunk.ReplacementContent.endsWith("\n")
    )
      return ANTIGRAVITY_EDIT_DIFF_OMITTED;
    const hunks = snippetHunks(chunk.TargetContent, chunk.ReplacementContent, budget);
    // A change to the line ending alone leaves no LF hunk to show.
    if (
      hunks === undefined ||
      (hunks.length === 0 && chunk.TargetContent !== chunk.ReplacementContent)
    )
      return ANTIGRAVITY_EDIT_DIFF_OMITTED;
    budget -= changedLines(hunks);
    if (budget < 0) return ANTIGRAVITY_EDIT_DIFF_OMITTED;
    let start: number | undefined;
    if (input.readPreEditFile !== undefined) {
      // Line numbers do not depend on CRLF, so search with LF on both sides.
      if (!fileRead) file = input.readPreEditFile(input.path)?.replaceAll("\r\n", "\n");
      fileRead = true;
      start = uniqueStartLine(
        file,
        chunk.TargetContent.replaceAll("\r\n", "\n"),
        chunk.StartLine,
        chunk.EndLine,
      );
    }
    if (start === undefined) snippets.push(...hunks);
    else placed.push({ start, hunks });
  }
  // A placed hunk beside an unplaced one would still number the unplaced one from line 1.
  if (placed.length > 0 && snippets.length > 0) return ANTIGRAVITY_EDIT_DIFF_OMITTED;
  let shift = 0;
  const placedHunks = placed
    .toSorted((left, right) => left.start - right.start)
    .flatMap(({ start, hunks }) => {
      const shifted = hunks.map((hunk) => ({
        ...hunk,
        oldStart: hunk.oldStart + start - 1,
        newStart: hunk.newStart + start - 1 + shift,
      }));
      for (const hunk of hunks) shift += hunk.newLines - hunk.oldLines;
      return shifted;
    });
  const section = (hunks: StructuredPatchHunk[]) =>
    hunks.length === 0
      ? ""
      : formatPatch(
          {
            oldFileName: input.path,
            newFileName: input.path,
            oldHeader: undefined,
            newHeader: undefined,
            hunks,
          },
          FILE_HEADERS_ONLY,
        );
  const patch = [
    section(placedHunks),
    section(snippets).replace(/^@@ .* @@$/gm, `$&${SNIPPET_LABEL}`),
  ]
    .filter(Boolean)
    .join("\n");
  return patch || undefined;
}

const WHOLE_FILE_CONTEXT = 3;
// Past this many changed lines the search is abandoned and the changed span shown as one block.
const WHOLE_FILE_DIFF_BUDGET = 100;
const SCAN_CHUNK = 4096;
const linesOf = (text: string) => (text === "" ? [] : text.split(/(?<=\n)/));
const patchLines = (sign: string, lines: ReadonlyArray<string>) =>
  lines.flatMap((line) =>
    line.endsWith("\n")
      ? [sign + line.slice(0, -1)]
      : [sign + line, "\\ No newline at end of file"],
  );

/** One hunk that replaces everything between the lines the two texts share at each end. */
function blockHunk(before: string, after: string): StructuredPatchHunk {
  const oldLines = linesOf(before);
  const newLines = linesOf(after);
  const shared = Math.min(oldLines.length, newLines.length);
  let head = 0;
  while (head < shared && oldLines[head] === newLines[head]) head++;
  let tail = 0;
  while (
    tail < shared - head &&
    oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  )
    tail++;
  return {
    oldStart: 1,
    oldLines: oldLines.length,
    newStart: 1,
    newLines: newLines.length,
    lines: [
      ...patchLines(" ", oldLines.slice(0, head)),
      ...patchLines("-", oldLines.slice(head, oldLines.length - tail)),
      ...patchLines("+", newLines.slice(head, newLines.length - tail)),
      ...patchLines(" ", oldLines.slice(oldLines.length - tail)),
    ],
  };
}

/**
 * The hunks between a file's whole text before and after an edit or write. Only the lines from
 * the first difference to the last are diffed, so the work follows the size of the edit; the
 * rest of the file costs one comparison pass. Undefined when the texts are equal or the hunks
 * would not fit `limit`.
 */
export function antigravityWholeFileHunks(input: {
  /** Absent for a new file; an empty string is an existing empty file. */
  readonly oldText: string | null | undefined;
  readonly newText: string;
  readonly limit: number;
}): string | undefined {
  const { newText, limit } = input;
  const created = typeof input.oldText !== "string";
  const oldText = input.oldText ?? "";
  const shared = Math.min(oldText.length, newText.length);
  // Equal chunks compare natively; only the chunk holding a difference is walked.
  let prefix = 0;
  while (
    prefix + SCAN_CHUNK <= shared &&
    oldText.slice(prefix, prefix + SCAN_CHUNK) === newText.slice(prefix, prefix + SCAN_CHUNK)
  )
    prefix += SCAN_CHUNK;
  while (prefix < shared && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix + SCAN_CHUNK <= shared - prefix &&
    oldText.slice(oldText.length - suffix - SCAN_CHUNK, oldText.length - suffix) ===
      newText.slice(newText.length - suffix - SCAN_CHUNK, newText.length - suffix)
  )
    suffix += SCAN_CHUNK;
  while (
    suffix < shared - prefix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) ===
      newText.charCodeAt(newText.length - 1 - suffix)
  )
    suffix++;
  // Widen the changed span to whole lines plus context; both ends lie in text the two share.
  let start = prefix === 0 ? 0 : oldText.lastIndexOf("\n", prefix - 1) + 1;
  for (let line = 0; line < WHOLE_FILE_CONTEXT && start > 0; line++)
    start = start < 2 ? 0 : oldText.lastIndexOf("\n", start - 2) + 1;
  let end = oldText.length - suffix;
  for (let line = 0; line <= WHOLE_FILE_CONTEXT && end < oldText.length; line++) {
    const lineBreak = oldText.indexOf("\n", end);
    end = lineBreak === -1 ? oldText.length : lineBreak + 1;
  }
  const before = oldText.slice(start, end);
  const after = newText.slice(start, newText.length - (oldText.length - end));
  // A span this large is not searched: its patch would not fit.
  if (before.length + after.length > limit * 2) return undefined;
  const hunks = structuredPatch("", "", before, after, undefined, undefined, {
    context: WHOLE_FILE_CONTEXT,
    maxEditLength: created ? Number.POSITIVE_INFINITY : WHOLE_FILE_DIFF_BUDGET,
  })?.hunks ?? [blockHunk(before, after)];
  if (hunks.length === 0) return undefined;
  let skipped = 0;
  for (let at = oldText.indexOf("\n"); at !== -1 && at < start; at = oldText.indexOf("\n", at + 1))
    skipped++;
  const patch = hunks
    .map((hunk) => {
      // A side without lines is numbered from the line before it.
      const oldStart = hunk.oldStart + skipped - (hunk.oldLines === 0 ? 1 : 0);
      const newStart = hunk.newStart + skipped - (hunk.newLines === 0 ? 1 : 0);
      return `@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@\n${hunk.lines.join("\n")}\n`;
    })
    .join("");
  return patch.length > limit ? undefined : patch;
}
