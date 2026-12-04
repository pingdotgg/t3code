import { describe, expect, it } from "vite-plus/test";
import {
  formatProviderSkillDisplayName,
  matchInlineCodeSkill,
  matchInlineSkills,
} from "./inlineSkills.ts";

describe("formatProviderSkillDisplayName", () => {
  it.each([
    ["mca_lab_status", "mca_lab_status"],
    ["frontend-design:frontend-design", "frontend-design:frontend-design"],
    ["superpowers:brainstorming", "superpowers:brainstorming"],
    ["DesignSync", "DesignSync"],
  ])("shows %s as its skill name when the provider sets no display name", (name, label) => {
    expect(formatProviderSkillDisplayName({ name })).toBe(label);
  });

  it("prefers the provider display name", () => {
    expect(formatProviderSkillDisplayName({ name: "gh-fix-ci", displayName: " Fix CI " })).toBe(
      "Fix CI",
    );
  });
});

describe("matchInlineSkills", () => {
  it("preserves offsets, skill identity, first-name precedence, and unknown tokens", () => {
    const first = { name: "design", displayName: "Design" };
    const duplicate = { name: "design", displayName: "Other design" };
    const namespaced = { name: "pdf:pdf" };
    const matches = [
      ...matchInlineSkills("Use $design then $missing and $pdf:pdf, $pdf:pdf $design", [
        first,
        duplicate,
        namespaced,
      ]),
    ];
    expect(matches).toEqual([
      { start: 4, end: 11, skill: first, rawText: "$design" },
      { start: 40, end: 48, skill: namespaced, rawText: "$pdf:pdf" },
      { start: 49, end: 56, skill: first, rawText: "$design" },
    ]);
    expect(matches[0]?.skill).toBe(first);
    expect(matches[1]?.skill).toBe(namespaced);
    expect(matches[2]?.skill).toBe(first);
  });
});

describe("matchInlineCodeSkill", () => {
  const battlePlan = { name: "battle-plan", displayName: "Battle Plan" };
  const namespaced = { name: "pdf:pdf" };
  const moneyCollision = { name: "20k" };
  const skills = [battlePlan, namespaced, moneyCollision];

  it("matches an inline code span whose entire content is a known skill token", () => {
    expect(matchInlineCodeSkill("$battle-plan", skills)).toBe(battlePlan);
    expect(matchInlineCodeSkill(" $battle-plan ", skills)).toBe(battlePlan);
    expect(matchInlineCodeSkill("€battle-plan", skills)).toBe(battlePlan);
    expect(matchInlineCodeSkill("$pdf:pdf", skills)).toBe(namespaced);
  });

  it("rejects multi-token spans, unknown names, bare or slash names, and money", () => {
    for (const code of [
      "echo $battle-plan",
      "$battle-plan --dry",
      "$HOME",
      "battle-plan",
      "/battle-plan",
      "$20k",
      "",
    ]) {
      expect(matchInlineCodeSkill(code, skills), code).toBeUndefined();
    }
    expect(matchInlineCodeSkill("$battle-plan", [])).toBeUndefined();
  });
});
