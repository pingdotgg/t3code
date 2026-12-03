import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationInstructions,
  t3OrchestrationSections,
} from "../orchestrationInstructions.ts";
import { PLAYWRIGHT_VERIFY_LINE } from "./playwrightVerify.ts";

const UPSTREAM_PREVIEW_LINE =
  "- Never use `preview_*` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.";
// Codex truncates a section over this many bytes.
const SECTION_MAX_BYTES = 4_000;

const visualsSection = (sections: ReadonlyArray<string>) => {
  const section = sections.find((candidate) => candidate.startsWith("### Visuals and preview"));
  assert.isDefined(section);
  return section!;
};

describe("Playwright verification rule", () => {
  it.each([true, false])(
    "keep upstream's preview bullet and end with the rule (nativeSubagents %s)",
    (nativeSubagents) => {
      const section = visualsSection(t3CodeOrchestrationSections(nativeSubagents));
      const lines = section.split("\n");
      assert.equal(lines.filter((line) => line === PLAYWRIGHT_VERIFY_LINE).length, 1);
      assert.equal(lines.filter((line) => line === UPSTREAM_PREVIEW_LINE).length, 1);
      assert.equal(lines.at(-1), PLAYWRIGHT_VERIFY_LINE);
      assert.isAtMost(new TextEncoder().encode(section).length, SECTION_MAX_BYTES);
    },
  );

  it.each(["claudeAgent", "codex", "antigravity", "cursor", "opencode", "grok", "pi", undefined])(
    "reach every provider's text (%s)",
    (provider) => {
      const sections = t3OrchestrationSections(provider);
      const lines = visualsSection(sections).split("\n");
      assert.include(lines, UPSTREAM_PREVIEW_LINE);
      assert.equal(lines.at(-1), PLAYWRIGHT_VERIFY_LINE);
      for (const section of sections) {
        assert.isAtMost(new TextEncoder().encode(section).length, SECTION_MAX_BYTES);
      }
      assert.include(t3OrchestrationInstructions(provider), PLAYWRIGHT_VERIFY_LINE);
    },
  );

  it("reach the shared system prompt and ACP prompt text", () => {
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, PLAYWRIGHT_VERIFY_LINE);
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, UPSTREAM_PREVIEW_LINE);
    const prompt = t3AcpPromptWithInstructions({
      prompt: "Fix the button.",
      state: { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false },
      provider: "antigravity",
    });
    assert.include(prompt, PLAYWRIGHT_VERIFY_LINE);
    assert.include(prompt, UPSTREAM_PREVIEW_LINE);
  });
});
