/** A hook's passive systemMessage, which Claude Code relays as "<Hook> says: <text>". */
export interface HookNote {
  readonly id: string;
  /** The hook event and matcher, such as "SessionStart:compact". */
  readonly hook: string;
  /** The leading "[name]" tag a plugin's hook puts on its text, without brackets. */
  readonly source: string | null;
  readonly text: string;
}

const HOOK_NOTE_PATTERN = /^([A-Z][A-Za-z]+(?::\S+)?) says: ([\s\S]*\S[\s\S]*)$/;
const SOURCE_TAG_PATTERN = /^\[([^\]\n]{1,64})\]\s+([\s\S]+)$/;
// The server hides non-blocking Stop notices, so a stored one without a level stopped the turn.
const BLOCKING_HOOK_EVENTS = new Set(["Stop", "SubagentStop"]);

/**
 * Reads a system notice as an informational hook note. Warnings, errors and
 * blocking hook messages return null so they keep their warning row.
 */
export function parseHookNote(
  id: string,
  message: string,
  level: "info" | "warning" | "error" | undefined,
): HookNote | null {
  if (level === "warning" || level === "error") return null;
  const match = HOOK_NOTE_PATTERN.exec(message);
  if (!match) return null;
  const hook = match[1]!;
  if (level === undefined && BLOCKING_HOOK_EVENTS.has(hook.split(":")[0]!)) return null;
  const body = match[2]!.trim();
  const tagged = SOURCE_TAG_PATTERN.exec(body);
  return {
    id,
    hook,
    source: tagged ? tagged[1]!.trim() : null,
    text: tagged ? tagged[2]!.trim() : body,
  };
}

/** Hook notes that belong with the compaction divider they follow. */
export function hookNoteFollowsCompaction(note: HookNote): boolean {
  return note.hook === "SessionStart:compact" || note.hook.startsWith("PostCompact");
}
