import { createParser } from "@openuidev/react-lang";

import { hubOpenUiLibrary } from "./hubOpenUiLibrary";
import {
  checkOpenUiSourceLimits,
  judgeFinishedOpenUiProgram,
  type OpenUiPlainReason,
} from "./openUiSource";

const MAX_CACHED_PROGRAMS = 64;

const parser = createParser(hubOpenUiLibrary.toJSONSchema(), hubOpenUiLibrary.root);

// A long thread remounts its blocks as they scroll in and out, and each one asks again.
const verdicts = new Map<string, OpenUiPlainReason | null>();

/** Why a finished program must stay a code block, or null when it can be drawn. */
export function judgeOpenUiProgram(code: string): OpenUiPlainReason | null {
  const known = verdicts.get(code);
  if (known !== undefined) return known;
  const verdict = checkOpenUiSourceLimits(code) ?? parseAndJudge(code);
  if (verdicts.size >= MAX_CACHED_PROGRAMS) {
    const oldest = verdicts.keys().next();
    if (!oldest.done) verdicts.delete(oldest.value);
  }
  verdicts.set(code, verdict);
  return verdict;
}

function parseAndJudge(code: string): OpenUiPlainReason | null {
  try {
    return judgeFinishedOpenUiProgram(parser.parse(code));
  } catch {
    return "errors";
  }
}
