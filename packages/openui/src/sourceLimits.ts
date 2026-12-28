import {
  OPENUI_MAX_EXPANDED_SIZE,
  OPENUI_MAX_NESTING,
  openUiExpandedSize,
  openUiMaxNesting,
} from "./expandedSize.ts";

const OPENUI_MAX_SOURCE_LENGTH = 20_000;
export const OPENUI_MAX_STATEMENTS = 200;

const STATEMENT_START = /^[ \t]*[A-Za-z_$][\w$]*[ \t]*=(?!=)/gm;

/**
 * Whether a program is small enough to parse at all, checked before anything parses model text.
 * lang-core's own parse is exponential on shared references, so the expanded size is counted first.
 */
export function openUiSourceWithinLimits(code: string): boolean {
  if (code.length > OPENUI_MAX_SOURCE_LENGTH) return false;
  if ((code.match(STATEMENT_START)?.length ?? 0) > OPENUI_MAX_STATEMENTS) return false;
  try {
    return (
      openUiMaxNesting(code) <= OPENUI_MAX_NESTING &&
      openUiExpandedSize(code) <= OPENUI_MAX_EXPANDED_SIZE
    );
  } catch {
    return false;
  }
}
