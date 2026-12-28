import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  it("keeps every entry within Codex's per-entry cap with every routing tool", () => {
    const context = buildCodexAdditionalContext(
      { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
      { browser: true, device: true, homeWidgets: true, studio: true, openUi: true },
    );

    for (const [key, entry] of Object.entries(context)) {
      // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
      const bytes = Buffer.byteLength(entry.value, "utf8");
      const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
      NodeAssert.ok(
        bytes <= limit,
        `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
      );
    }
  });

  it("adds the rich-answer entries only when the setting is on", () => {
    const runtime = { model: "custom-model" };
    const off = buildCodexAdditionalContext(runtime, { browser: true, device: false });
    const on = buildCodexAdditionalContext(runtime, {
      browser: true,
      device: false,
      openUi: true,
    });
    const orchestrationKeys = (context: typeof off) =>
      Object.keys(context).filter((key) => key.startsWith("t3_code_orchestration_"));
    NodeAssert.deepEqual(
      buildCodexAdditionalContext(runtime, { browser: true, device: false, openUi: false }),
      off,
    );
    NodeAssert.equal(orchestrationKeys(on).length, orchestrationKeys(off).length + 2);
    NodeAssert.ok(Object.values(on).some((entry) => entry.value.includes("```openui-lang")));
    NodeAssert.ok(!Object.values(off).some((entry) => entry.value.includes("openui-lang")));
  });
});
