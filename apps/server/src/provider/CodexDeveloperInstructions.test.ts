import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([
      { browser: true, device: true },
      { browser: true, device: true, stagehandBrowser: true },
    ])("keeps every entry within Codex's per-entry cap with tools %j", (availability) => {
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
    });

    it("uses the Stagehand instructions only when browser access is granted", () => {
      const native = buildCodexAdditionalContext(runtime, {
        browser: true,
        device: false,
        stagehandBrowser: true,
      });
      const stock = buildCodexAdditionalContext(runtime, {
        browser: true,
        device: false,
      });
      const denied = buildCodexAdditionalContext(runtime, {
        browser: false,
        device: false,
        stagehandBrowser: true,
      });

      NodeAssert.match(native.t3_code_tools?.value ?? "", /browser_run/);
      NodeAssert.doesNotMatch(native.t3_code_orchestration_03?.value ?? "", /preview_\*/);
      NodeAssert.match(stock.t3_code_tools?.value ?? "", /preview_open/);
      NodeAssert.equal(denied.t3_code_tools, undefined);
      NodeAssert.doesNotMatch(
        denied.t3_code_orchestration_03?.value ?? "",
        /Browser panel|preview_\*/,
      );
    });
  });
});
