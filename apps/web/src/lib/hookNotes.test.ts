import { describe, expect, it } from "vite-plus/test";

import { hookNoteFollowsCompaction, parseHookNote } from "./hookNotes";

describe("parseHookNote", () => {
  it("reads the hook, the plugin tag and the text of a passive hook message", () => {
    expect(
      parseHookNote(
        "n1",
        "SessionStart:compact says: [agentic-sdlc] Alone: research.\nThen PR.",
        undefined,
      ),
    ).toEqual({
      id: "n1",
      hook: "SessionStart:compact",
      source: "agentic-sdlc",
      text: "Alone: research.\nThen PR.",
    });
    expect(parseHookNote("n2", "PostToolUse:Bash says: lint ran", "info")).toEqual({
      id: "n2",
      hook: "PostToolUse:Bash",
      source: null,
      text: "lint ran",
    });
  });

  it.each([
    ["a warning", "SessionStart:compact says: disk is full", "warning"],
    ["an error", "SessionStart:startup says: hook crashed", "error"],
    [
      "a stored Stop notice, which only blocking ones are",
      "Stop says: 2 checks failing",
      undefined,
    ],
    ["a stored SubagentStop notice", "SubagentStop says: keep going", undefined],
    ["a notice that is not a hook's", "Auto mode is unavailable", undefined],
    ["an empty hook message", "SessionStart:compact says:  ", undefined],
  ] as const)("leaves %s as a notice", (_name, message, level) => {
    expect(parseHookNote("n", message, level)).toBeNull();
  });

  it("joins only the compact hooks to a compaction divider", () => {
    const note = (hook: string) => parseHookNote("n", `${hook} says: hi`, undefined)!;
    expect(hookNoteFollowsCompaction(note("SessionStart:compact"))).toBe(true);
    expect(hookNoteFollowsCompaction(note("PostCompact"))).toBe(true);
    expect(hookNoteFollowsCompaction(note("SessionStart:startup"))).toBe(false);
  });
});
