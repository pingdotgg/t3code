import { splitsSurrogatePair } from "./assistantCitations.ts";

export interface GrepOutputResult {
  readonly fileName: string;
  readonly line?: number;
  readonly preview?: string;
}

// Search results ride the timeline wire, so matched text shares one budget; later matches keep
// their file and line without the text.
const PREVIEW_BUDGET_CHARS = 8_000;
const NOTE_MAX_CHARS = 500;

// The word must end the summary's first clause, so files such as `Found 2 files.txt` stay matches.
const SUMMARY_LINE =
  /^(?:Found \d+ (?:match(?:es)?|files?)|No (?:files|matches) found)(?=$|[\s:(]|[.!]+$)/i;
const GEMINI_SUMMARY =
  /^(?:Found \d+ (?:files with )?match(?:es)?|No matches found) for pattern ".*"(?: |[.:]$)/i;
const NOTE_LINE = /^\(.*\)$/;
const FILE_HEADING = /^File: (.+)$/;
// OpenCode and Gemini put a space after the colon; ripgrep's `--heading` lines start right after it.
const NUMBERED_LINE = /^\s*(?:(?:Line |L)(\d+): ?|(\d+):)(.*)$/;
const CONTEXT_LINE = /^\s*\d+-/;
// A file name may start with spaces, which ripgrep prints as they are.
const PATH_LINE_TEXT = /^(\s*\S.*?):(\d+):(.*)$/;
const PATH_POSITIVE_LINE_TEXT = /^(\s*\S.*?):(0*[1-9]\d*):(.*)$/;
// `.` stops at these, so such a line never matches; without this check the regex retries from
// every `:N:` first, which is quadratic in the line's length.
const STRAY_LINE_BREAK = /[\r\u2028\u2029]/;
const COLON_HEADING = /^(\S.*):$/;
const OPENCODE_NUMBERED_LINE = /^\s+Line \d+:/;
const RIPGREP_NUMBERED_LINE = /^\d+:/;

function inlineMatch(line: string, searchedFile: string | undefined) {
  // `-H` repeats the searched file's name, which may itself hold `:N:`.
  if (searchedFile !== undefined && line.startsWith(`${searchedFile}:`)) {
    const named = /^(\d+):(.*)$/.exec(line.slice(searchedFile.length + 1));
    if (named) return { fileName: searchedFile, line: Number(named[1]), text: named[2] ?? "" };
  }
  const inline = STRAY_LINE_BREAK.test(line) ? null : PATH_LINE_TEXT.exec(line);
  if (!inline) return undefined;
  const match = Number(inline[2]) === 0 ? (PATH_POSITIVE_LINE_TEXT.exec(line) ?? inline) : inline;
  return { fileName: match[1] ?? "", line: Number(match[2]), text: match[3] ?? "" };
}

/**
 * Grep tool text as one result per matched line, from ripgrep's `path:line:text` and `--heading`
 * forms, OpenCode's `path:` / `Line N: text`, and Gemini's `File: path` / `LN: text`. Returns
 * undefined unless every line fits, so listings, errors, and prose stay as the provider wrote them.
 * Parenthesized notes such as truncation warnings stay, as one line-less result on `root`.
 */
export function parseGrepOutput(
  output: string,
  root: string,
  options?: { readonly searchedFile?: boolean },
): ReadonlyArray<GrepOutputResult> | undefined {
  const matches: Array<{ fileName: string; line: number; text: string }> = [];
  const notes: string[] = [];
  let file: string | undefined;
  let ripgrepFormat: "heading" | "inline" | undefined;
  const lines = output.split(/\r?\n/);
  // `searchedFile`: `root` is one file, which ripgrep prints no name for unless `-H` repeats `root`.
  // Recognize leading context so it reaches the raw fallback below instead of becoming a heading.
  if (
    options?.searchedFile === true &&
    lines.every(
      (line) =>
        !line.trim() ||
        ((RIPGREP_NUMBERED_LINE.test(line) || CONTEXT_LINE.test(line) || line === "--") &&
          line !== root &&
          !line.startsWith(`${root}:`)),
    )
  ) {
    file = root;
  }
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) {
      // ripgrep separates file groups with a blank line. OpenCode also uses blanks within a group.
      if (ripgrepFormat === "heading") file = undefined;
      continue;
    }
    if (trimmed === "--" || trimmed === "---") continue;
    const heading = FILE_HEADING.exec(trimmed);
    // A searched file named `File: …` is ripgrep's `-H` name, not a Gemini heading.
    const namesSearchedFile =
      options?.searchedFile === true &&
      (line === root ||
        (line.startsWith(`${root}:`) && RIPGREP_NUMBERED_LINE.test(line.slice(root.length + 1))));
    if (heading && !namesSearchedFile) {
      file = heading[1];
      ripgrepFormat = undefined;
      continue;
    }
    const nextLine = lines[index + 1] ?? "";
    const inline = inlineMatch(line, options?.searchedFile === true ? root : undefined);
    // A path may start like a summary, but Gemini's quoted pattern or path can itself contain :N:.
    if (SUMMARY_LINE.test(trimmed) && (!inline || GEMINI_SUMMARY.test(trimmed))) continue;
    // Check for path-N-text context before a numeric filename can be read as a line number.
    if (
      inline &&
      ((inline.line > 1 &&
        lines[index - 1]?.startsWith(`${inline.fileName}-${inline.line - 1}-`)) ||
        nextLine.startsWith(`${inline.fileName}-${inline.line + 1}-`))
    ) {
      return undefined;
    }
    const numbered = file === undefined ? null : NUMBERED_LINE.exec(line);
    if (file !== undefined && numbered) {
      const lineNumber = numbered[1] ?? numbered[2];
      matches.push({ fileName: file, line: Number(lineNumber), text: numbered[3] ?? "" });
      continue;
    }
    // ripgrep context lines (`N-text`) can't be told apart from a file named like one.
    if (file !== undefined && CONTEXT_LINE.test(line)) return undefined;
    // `dir/a:12:b.txt:` is both an inline match and an OpenCode heading; an indented `Line N:` next decides.
    const colonHeading = COLON_HEADING.exec(line.trimEnd());
    if (ripgrepFormat !== "inline" && RIPGREP_NUMBERED_LINE.test(nextLine)) {
      // Two inline rows can also look like a bare heading and its numbered match.
      if (
        ripgrepFormat === undefined &&
        (options?.searchedFile !== true || line !== root) &&
        PATH_LINE_TEXT.test(nextLine) &&
        PATH_LINE_TEXT.test(trimmed)
      ) {
        return undefined;
      }
      file = line;
      ripgrepFormat = "heading";
      continue;
    }
    if (inline && !(colonHeading && OPENCODE_NUMBERED_LINE.test(nextLine))) {
      ripgrepFormat = "inline";
      matches.push(inline);
      continue;
    }
    if (colonHeading) {
      file = colonHeading[1];
      ripgrepFormat = undefined;
      continue;
    }
    if (NOTE_LINE.test(trimmed)) {
      notes.push(trimmed);
      continue;
    }
    // With no numbered match after it, only a space-free bare path can be a heading.
    if (!/\s/.test(line.trimEnd())) {
      file = line;
      ripgrepFormat = undefined;
      continue;
    }
    return undefined;
  }
  if (matches.length === 0 || matches.some((match) => match.line < 1 || !match.fileName.trim())) {
    return undefined;
  }
  const joinedNotes = notes.join("\n");
  const note = joinedNotes.slice(
    0,
    splitsSurrogatePair(joinedNotes, NOTE_MAX_CHARS) ? NOTE_MAX_CHARS - 1 : NOTE_MAX_CHARS,
  );
  let budget = PREVIEW_BUDGET_CHARS - note.length;
  const results: GrepOutputResult[] = matches.map((match) => {
    const fits = match.text.length <= budget;
    if (fits) budget -= match.text.length;
    return { fileName: match.fileName, line: match.line, ...(fits ? { preview: match.text } : {}) };
  });
  return note ? [...results, { fileName: root, preview: note }] : results;
}
