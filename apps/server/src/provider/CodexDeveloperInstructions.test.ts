import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  buildExtraSystemPromptAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("buildExtraSystemPromptAdditionalContext", () => {
  it("chunks long UTF-8 system prompts under Codex's 4 KB per-entry cap", () => {
    const paragraph = "Fastighetsanalys för Södertälje åäö. ".repeat(120);
    const longPrompt = `${paragraph}\n\n${paragraph}`;
    const entries = buildExtraSystemPromptAdditionalContext(longPrompt);
    NodeAssert.ok(entries !== undefined);
    const keys = Object.keys(entries);
    NodeAssert.ok(keys.length >= 2);
    NodeAssert.equal(keys[0], "t3_code_system_prompt_01");
    NodeAssert.equal(keys[1], "t3_code_system_prompt_02");
    for (const entry of Object.values(entries)) {
      NodeAssert.equal(entry.kind, "application");
      NodeAssert.ok(
        Buffer.byteLength(entry.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      );
    }
    NodeAssert.equal(buildExtraSystemPromptAdditionalContext("   "), undefined);
  });
});
