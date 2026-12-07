import { assert, describe, it } from "@effect/vitest";

import { formatUserInstructions, userInstructionSections } from "./userInstructions.ts";

const bytes = (value: string) => new TextEncoder().encode(value).length;

describe("user instruction files", () => {
  it("split into capped sections that keep every line in order", () => {
    const lines = Array.from({ length: 900 }, (_, index) => `- Rule ${index}: größer für alle`);
    const files = [
      { path: "/rules/general.md", text: lines.join("\n") },
      { path: "/rules/personal.md", text: "One short rule." },
    ];
    const sections = userInstructionSections(files, 4_000);

    assert.isAbove(sections.length, 2);
    for (const section of sections) assert.isAtMost(bytes(section), 4_000);
    const general = sections
      .filter((section) => section.includes('path="/rules/general.md"'))
      .map((section) =>
        section
          .replace(/^The user's own instruction files.*\n/, "")
          .split("\n")
          .slice(1, -1)
          .join("\n"),
      );
    assert.strictEqual(general.join("\n"), lines.join("\n"));
    assert.include(sections.at(-1)!, "One short rule.");
    assert.include(sections[0]!, 'part="1/');
  });

  it("splits a line longer than the cap without breaking characters", () => {
    const text = "ä".repeat(5_000);
    const sections = userInstructionSections([{ path: "/a.md", text }], 4_000);
    for (const section of sections) assert.isAtMost(bytes(section), 4_000);
    assert.strictEqual(
      sections.map((section) => section.split("\n").slice(-2, -1)[0]).join(""),
      text,
    );
  });

  it("keeps the spaces where a long line is cut", () => {
    const text = "word ".repeat(2_000);
    const sections = userInstructionSections([{ path: "/a.md", text }], 4_000);
    assert.isAbove(sections.length, 2);
    assert.strictEqual(
      sections.map((section) => section.split("\n").slice(-2, -1)[0]).join(""),
      text.trimEnd(),
    );
  });

  it("formats nothing when no file applies", () => {
    assert.strictEqual(formatUserInstructions([]), "");
    assert.include(
      formatUserInstructions([{ path: "/a.md", text: "Rule\n" }]),
      '<user_instruction_file path="/a.md">\nRule\n</user_instruction_file>',
    );
  });
});
