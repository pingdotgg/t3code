import { OPENUI_MAX_NESTING, openUiMaxNesting } from "@t3tools/openui/expandedSize";
import type { ParseResult } from "@openuidev/react-lang";

export const OPENUI_MAX_SOURCE_LENGTH = 20_000;
export const OPENUI_MAX_STATEMENTS = 200;
export const OPENUI_MAX_DEPTH = OPENUI_MAX_NESTING;

export type OpenUiPlainReason =
  | "too-large"
  | "too-many-statements"
  | "too-deep"
  | "too-expanded"
  | "no-root"
  | "incomplete"
  | "unresolved"
  | "errors"
  | "tools";

const STATEMENT_START = /^[ \t]*[A-Za-z_$][\w$]*[ \t]*=(?!=)/gm;
const ROOT_STATEMENT = /^[ \t]*root[ \t]*=/m;

function nesting(code: string): number {
  try {
    return openUiMaxNesting(code);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Cheap checks that run before anything parses model text, on every streamed update. A program
 * past these limits is shown as the code block it arrived as.
 */
export function checkOpenUiSourceLimits(code: string): OpenUiPlainReason | null {
  if (code.length > OPENUI_MAX_SOURCE_LENGTH) return "too-large";
  if ((code.match(STATEMENT_START)?.length ?? 0) > OPENUI_MAX_STATEMENTS) {
    return "too-many-statements";
  }
  if (nesting(code) > OPENUI_MAX_DEPTH) return "too-deep";
  return null;
}

/** True once the program names its entry, which is when a half-streamed card can be drawn. */
export const hasOpenUiRootStatement = (code: string): boolean => ROOT_STATEMENT.test(code);

/**
 * Whether a finished program can be drawn as written. Anything that would be dropped or left
 * out (an unknown component, a missing prop, a name that was never defined) sends the whole block
 * back to code, so a card never silently shows less than the agent wrote.
 */
export function judgeFinishedOpenUiProgram(result: ParseResult): OpenUiPlainReason | null {
  if (result.root === null) return "no-root";
  if (result.queryStatements.length > 0 || result.mutationStatements.length > 0) return "tools";
  if (result.meta.statementCount > OPENUI_MAX_STATEMENTS) return "too-many-statements";
  if (result.meta.incomplete) return "incomplete";
  if (result.meta.errors.some((error) => error.severity !== "warning")) return "errors";
  if (result.meta.unresolved.length > 0) return "unresolved";
  return null;
}
