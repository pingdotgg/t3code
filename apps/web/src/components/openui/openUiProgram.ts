import { createParser } from "@openuidev/react-lang";
import { OPENUI_MAX_EXPANDED_SIZE, openUiExpandedSize } from "@t3tools/openui/expandedSize";

import { hubOpenUiLibrary } from "./hubOpenUiLibrary";
import {
  checkOpenUiSourceLimits,
  judgeFinishedOpenUiProgram,
  type OpenUiPlainReason,
} from "./openUiSource";

const MAX_CACHED_PROGRAMS = 64;

const parser = createParser(hubOpenUiLibrary.toJSONSchema(), hubOpenUiLibrary.root);

function remember<T>(cache: Map<string, T>, code: string, value: T): T {
  if (cache.size >= MAX_CACHED_PROGRAMS) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(code, value);
  return value;
}

// A long thread remounts its blocks as they scroll in and out, and each one asks again.
const verdicts = new Map<string, OpenUiPlainReason | null>();
const expansions = new Map<string, OpenUiPlainReason | null>();

/**
 * Whether the renderer would walk more than a bounded amount of values. lang-core expands shared
 * references as a tree, so this runs on every update, streaming included, before anything
 * parses or renders model text.
 */
export function checkOpenUiExpansion(code: string): OpenUiPlainReason | null {
  const known = expansions.get(code);
  if (known !== undefined) return known;
  return remember(
    expansions,
    code,
    openUiExpandedSize(code) > OPENUI_MAX_EXPANDED_SIZE ? "too-expanded" : null,
  );
}

/** Why a finished program must stay a code block, or null when it can be drawn. */
export function judgeOpenUiProgram(code: string): OpenUiPlainReason | null {
  const known = verdicts.get(code);
  if (known !== undefined) return known;
  const verdict =
    checkOpenUiSourceLimits(code) ?? checkOpenUiExpansion(code) ?? parseAndJudge(code);
  return remember(verdicts, code, verdict);
}

function parseAndJudge(code: string): OpenUiPlainReason | null {
  try {
    return judgeFinishedOpenUiProgram(parser.parse(code));
  } catch {
    return "errors";
  }
}
