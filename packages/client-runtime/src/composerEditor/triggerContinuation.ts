import {
  detectComposerTrigger,
  isLineReferenceQuery,
  type ComposerTrigger,
} from "@t3tools/shared/composerTrigger";

export interface ComposerTriggerSnapshot {
  /** Null when only the active trigger's range is known, before the first tracked edit. */
  readonly text: string | null;
  readonly cursor: number;
  readonly trigger: ComposerTrigger | null;
}

// A continued `@` search stays on one line and ends at a tab, chip placeholder, or another `@`.
// A space right after the `@` is prose, as in `meet @ 5pm`.
const PATH_CONTINUATION_BOUNDARY = /^\s|[\n\r\t\uFFFC@]/u;

function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

export function sameComposerTrigger(
  left: ComposerTrigger | null,
  right: ComposerTrigger | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.kind === right.kind &&
      left.query === right.query &&
      left.rangeStart === right.rangeStart &&
      left.rangeEnd === right.rangeEnd)
  );
}

/** The open trigger when it still sits at `cursor` in `text`, including a continued `@` search. */
export function resolveActiveComposerTrigger(
  active: ComposerTrigger | null,
  text: string,
  cursor: number,
): ComposerTrigger | null {
  if (active === null) return null;
  const clampedCursor = clampCursor(text, cursor);
  const direct = detectComposerTrigger(text, clampedCursor);
  if (direct !== null && direct.kind === active.kind && direct.rangeStart === active.rangeStart) {
    return direct;
  }
  return active.kind === "path" &&
    clampedCursor === active.rangeEnd &&
    text.slice(active.rangeStart, active.rangeEnd) === `@${active.query}`
    ? active
    : null;
}

/**
 * Detects the trigger at `cursor`, keeping an already-active `@` search open across spaces while the
 * user edits at its end. Never scans backward through prose to reopen an `@`.
 */
export function continueComposerTrigger(input: {
  readonly previous: ComposerTriggerSnapshot | null;
  readonly text: string;
  readonly cursor: number;
}): ComposerTrigger | null {
  const cursor = clampCursor(input.text, input.cursor);
  const direct = detectComposerTrigger(input.text, cursor);
  if (direct !== null) {
    return direct.kind === "path" && direct.query.includes("\uFFFC") ? null : direct;
  }

  const previous = input.previous;
  const active = previous?.trigger ?? null;
  if (previous === null || active?.kind !== "path") return null;

  if (input.text === previous.text) {
    return cursor === active.rangeEnd &&
      input.text.slice(active.rangeStart, active.rangeEnd) === `@${active.query}`
      ? active
      : null;
  }

  const prefixIntact =
    previous.text === null
      ? cursor >= active.rangeEnd &&
        input.text.slice(active.rangeStart, active.rangeEnd) === `@${active.query}`
      : clampCursor(previous.text, previous.cursor) === active.rangeEnd &&
        input.text.startsWith(previous.text.slice(0, active.rangeStart + 1));
  if (!prefixIntact || cursor <= active.rangeStart) return null;

  const query = input.text.slice(active.rangeStart + 1, cursor);
  if (
    PATH_CONTINUATION_BOUNDARY.test(query) ||
    isLineReferenceQuery(query) ||
    (input.text[active.rangeStart - 1] === "(" && query.split(")").length > query.split("(").length)
  ) {
    return null;
  }

  return {
    kind: "path",
    query,
    rangeStart: active.rangeStart,
    rangeEnd: cursor,
  };
}
