import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  buildCodexComputerUseInstructions,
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

describe("Codex runtime context", () => {});

describe("Codex orchestration context", () => {});

describe("Codex device context", () => {});

it("keeps available and withdrawn native locators within the byte cap", () => {
  for (const availability of [
    { status: "available", skillPath: "/" + '界"'.repeat(350) + "/SKILL.md" },
    { status: "available", skillPath: "/" + "界".repeat(4_000) + "/SKILL.md" },
    { status: "unavailable" },
  ] as const) {
    NodeAssert.ok(
      Buffer.byteLength(buildCodexComputerUseInstructions(availability), "utf8") <=
        CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
    );
  }
});
