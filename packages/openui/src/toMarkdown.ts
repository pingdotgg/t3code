import { createParser, type ParseResult } from "@openuidev/lang-core";

import { isOpenUiFenceLanguage } from "./blocks.ts";
import { hubOpenUiPromptLibrary } from "./library.ts";
import { programMarkdown } from "./programMarkdown.ts";
import { OPENUI_MAX_STATEMENTS, openUiSourceWithinLimits } from "./sourceLimits.ts";

const MAX_CACHED_PROGRAMS = 32;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LEADING_SPACES = /^ */;

let parser: ReturnType<typeof createParser> | undefined;

function finished(result: ParseResult): boolean {
  return (
    result.root !== null &&
    result.queryStatements.length === 0 &&
    result.mutationStatements.length === 0 &&
    result.meta.statementCount <= OPENUI_MAX_STATEMENTS &&
    !result.meta.incomplete &&
    result.meta.errors.every((error) => error.severity === "warning") &&
    result.meta.unresolved.length === 0
  );
}

function parseAndConvert(code: string): string | null {
  try {
    if (!openUiSourceWithinLimits(code)) return null;
    parser ??= createParser(hubOpenUiPromptLibrary.toJSONSchema(), hubOpenUiPromptLibrary.root);
    const result = parser.parse(code);
    return finished(result) && result.root !== null ? programMarkdown(result.root) : null;
  } catch {
    return null;
  }
}

// A reply streams on after its block is closed, and every update converts the whole reply again.
const converted = new Map<string, string | null>();

function convertProgram(code: string): string | null {
  const known = converted.get(code);
  if (known !== undefined) return known;
  const result = parseAndConvert(code);
  if (converted.size >= MAX_CACHED_PROGRAMS) converted.delete(converted.keys().next().value!);
  converted.set(code, result);
  return result;
}

interface OpenFence {
  readonly char: string;
  readonly size: number;
  readonly indent: number;
  readonly start: number;
  readonly openUi: boolean;
}

function openingFence(line: string, start: number): OpenFence | null {
  const match = FENCE_LINE.exec(line);
  if (match === null) return null;
  const marker = match[1]!;
  const info = match[2]!;
  if (marker[0] === "`" && info.includes("`")) return null;
  const language = info.trim().split(/\s+/, 1)[0] ?? "";
  return {
    char: marker[0]!,
    size: marker.length,
    indent: LEADING_SPACES.exec(line)![0].length,
    start,
    openUi: isOpenUiFenceLanguage(language),
  };
}

const closesFence = (line: string, fence: OpenFence): boolean => {
  const match = FENCE_LINE.exec(line);
  return (
    match !== null &&
    match[1]![0] === fence.char &&
    match[1]!.length >= fence.size &&
    match[2]!.trim() === ""
  );
};

/**
 * Rewrites each closed `openui-lang` fence as escaped plain markdown for clients that cannot draw
 * it. A fence it cannot convert with certainty, or one still streaming, is left as written.
 */
export function openUiFencesToMarkdown(markdown: string): string {
  try {
    if (!/openui/i.test(markdown)) return markdown;
    const lines = markdown.split("\n");
    const out: string[] = [];
    let open: OpenFence | null = null;
    let blankBeforeNext = false;
    let count = 0;
    const push = (line: string) => {
      if (blankBeforeNext && line.trim() !== "") out.push("");
      blankBeforeNext = false;
      out.push(line);
    };
    for (let index = 0; index < lines.length; index++) {
      const raw = lines[index]!;
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (open === null) {
        open = openingFence(line, index);
        push(raw);
        continue;
      }
      if (!closesFence(line, open)) {
        push(raw);
        continue;
      }
      const fence: OpenFence = open;
      open = null;
      const body = lines.slice(fence.start + 1, index).map((entry) => {
        const spaces = LEADING_SPACES.exec(entry)![0].length;
        return entry.slice(Math.min(spaces, fence.indent));
      });
      const result = fence.openUi ? convertProgram(body.join("\n")) : null;
      if (result === null) {
        push(raw);
        continue;
      }
      count++;
      out.length = out.length - (index - fence.start);
      const before = out.length > 0 ? out[out.length - 1]! : "";
      if (before.trim() !== "") out.push("");
      out.push(...result.split("\n"));
      blankBeforeNext = true;
    }
    return count === 0 ? markdown : out.join("\n");
  } catch {
    return markdown;
  }
}
