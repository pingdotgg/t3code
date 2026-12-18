import type { ComposerShortcutEntry, ServerProviderSkill } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveComposerShortcutChips, sameComposerShortcuts } from "./composerShortcutChips.logic";

function makeSkill(
  name: string,
  overrides: Partial<ServerProviderSkill> = {},
): ServerProviderSkill {
  return {
    name,
    path: `/skills/${name}/SKILL.md`,
    enabled: true,
    ...overrides,
  };
}

describe("resolveComposerShortcutChips", () => {
  const skills = [
    makeSkill("catch-up", { shortDescription: "Summarize recent context" }),
    makeSkill("full-send", { shortDescription: "Execute end to end" }),
    makeSkill("council", { shortDescription: "Get multi-model review" }),
    makeSkill("file-pr", { shortDescription: "Open a clean PR" }),
    makeSkill("hidden-agent", { userInvocable: false }),
    makeSkill("disabled-skill", { enabled: false }),
  ];

  it("returns no chips when display is off or limited to new threads on an active thread", () => {
    expect(
      resolveComposerShortcutChips({
        display: "off",
        defaultAction: "send",
        limit: 4,
        pinned: [],
        availableSkills: skills,
        usage: {},
        isNewThread: true,
      }),
    ).toEqual([]);

    expect(
      resolveComposerShortcutChips({
        display: "new-thread",
        defaultAction: "send",
        limit: 4,
        pinned: [],
        availableSkills: skills,
        usage: {},
        isNewThread: false,
      }),
    ).toEqual([]);
  });

  it("ranks unpinned invocable skills by usage count, recency, then name", () => {
    const chips = resolveComposerShortcutChips({
      display: "always",
      defaultAction: "send",
      limit: 4,
      pinned: [],
      availableSkills: skills,
      usage: {
        "full-send": { count: 5, lastUsedAt: 100 },
        council: { count: 5, lastUsedAt: 200 },
        "catch-up": { count: 2, lastUsedAt: 300 },
      },
      isNewThread: true,
    });

    expect(chips.map((chip) => chip.skillName)).toEqual([
      "council",
      "full-send",
      "catch-up",
      "file-pr",
    ]);
    // Skills with prior usage inherit defaultAction ("send"); cold-start zero-usage skills default to "insert".
    expect(chips.map((chip) => chip.action)).toEqual(["send", "send", "send", "insert"]);
    expect(chips.every((chip) => !chip.pinned)).toBe(true);
  });

  it("places pinned skills and custom prompts first, respects scopes and per-chip actions", () => {
    const pinned: ComposerShortcutEntry[] = [
      {
        id: "pin-catch-up",
        kind: "skill",
        label: "Catch up",
        value: "catch-up",
        scope: "new-thread",
      },
      {
        id: "pin-full-send",
        kind: "skill",
        label: "Full send",
        value: "full-send",
        action: "insert",
        scope: "active-thread",
      },
      {
        id: "pin-missing",
        kind: "skill",
        label: "Missing",
        value: "not-installed",
      },
      {
        id: "pin-prompt",
        kind: "prompt",
        label: "Review diff",
        value: "Review my uncommitted changes for bugs.",
      },
    ];

    const newThreadChips = resolveComposerShortcutChips({
      display: "always",
      defaultAction: "send",
      limit: 3,
      pinned,
      availableSkills: skills,
      usage: { council: { count: 10, lastUsedAt: 500 } },
      isNewThread: true,
    });

    expect(newThreadChips.map((chip) => chip.label)).toEqual([
      "Catch up",
      "Review diff",
      "council",
    ]);
    expect(newThreadChips[0]).toMatchObject({
      kind: "skill",
      promptText: "$catch-up",
      insertText: "$catch-up ",
      action: "send",
      pinned: true,
    });
    expect(newThreadChips[1]).toMatchObject({
      kind: "prompt",
      promptText: "Review my uncommitted changes for bugs.",
      action: "send",
      pinned: true,
    });

    const activeThreadChips = resolveComposerShortcutChips({
      display: "always",
      defaultAction: "send",
      limit: 4,
      pinned,
      availableSkills: skills,
      usage: {
        "catch-up": { count: 99, lastUsedAt: 900 },
        council: { count: 10, lastUsedAt: 500 },
      },
      isNewThread: false,
    });

    // catch-up is pinned with scope="new-thread" and must not leak back as an auto chip on active threads.
    expect(activeThreadChips.map((chip) => chip.label)).toEqual([
      "Full send",
      "Review diff",
      "council",
      "file-pr",
    ]);
    expect(activeThreadChips[0]?.action).toBe("insert");
  });

  it("compares pinned shortcut arrays accurately", () => {
    const entry: ComposerShortcutEntry = {
      id: "1",
      kind: "skill",
      label: "catch-up",
      value: "catch-up",
    };
    expect(sameComposerShortcuts([entry], [{ ...entry }])).toBe(true);
    expect(sameComposerShortcuts([entry], [{ ...entry, action: "insert" }])).toBe(false);
  });
});
