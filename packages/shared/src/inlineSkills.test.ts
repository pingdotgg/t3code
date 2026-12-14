import { describe, expect, it } from "vite-plus/test";
import { matchInlineSkills } from "./inlineSkills.ts";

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
      { start: 30, end: 38, skill: namespaced, rawText: "$pdf:pdf" },
      { start: 40, end: 48, skill: namespaced, rawText: "$pdf:pdf" },
      { start: 49, end: 56, skill: first, rawText: "$design" },
    ]);
    expect(matches[0]?.skill).toBe(first);
    expect(matches[1]?.skill).toBe(namespaced);
    expect(matches[2]?.skill).toBe(namespaced);
    expect(matches[3]?.skill).toBe(first);
  });

  it("matches a leading /skill invocation only when leadingSlash is enabled", () => {
    const review = { name: "ponytail-review", displayName: "Ponytail Review" };
    const design = { name: "design", displayName: "Design" };

    expect([...matchInlineSkills("/ponytail-review", [review])]).toEqual([]);
    expect([
      ...matchInlineSkills("  /Ponytail-Review and $design", [review, design], {
        leadingSlash: true,
      }),
    ]).toEqual([
      { start: 2, end: 18, skill: review, rawText: "/Ponytail-Review" },
      { start: 23, end: 30, skill: design, rawText: "$design" },
    ]);
    expect([
      ...matchInlineSkills("/ponytail-review/SKILL.md", [review], { leadingSlash: true }),
    ]).toEqual([]);
    expect([
      ...matchInlineSkills("See /ponytail-review", [review], { leadingSlash: true }),
    ]).toEqual([]);
  });

  it("matches leading /skill after 0-3 spaces but not 4 spaces or a leading tab", () => {
    const review = { name: "ponytail-review", displayName: "Ponytail Review" };
    const design = { name: "design", displayName: "Design" };

    expect([
      ...matchInlineSkills("   /ponytail-review check", [review], { leadingSlash: true }),
    ]).toEqual([{ start: 3, end: 19, skill: review, rawText: "/ponytail-review" }]);
    expect([
      ...matchInlineSkills("\n  /ponytail-review", [review], { leadingSlash: true }),
    ]).toEqual([{ start: 3, end: 19, skill: review, rawText: "/ponytail-review" }]);
    expect([
      ...matchInlineSkills("    /ponytail-review", [review], { leadingSlash: true }),
    ]).toEqual([]);
    expect([...matchInlineSkills("\t/ponytail-review", [review], { leadingSlash: true })]).toEqual(
      [],
    );

    for (const text of ["/design.ts", "/design@v2", "/design#top"]) {
      expect([...matchInlineSkills(text, [design], { leadingSlash: true })], text).toEqual([]);
    }
  });
});
