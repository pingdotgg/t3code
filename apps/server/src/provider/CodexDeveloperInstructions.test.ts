import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import { setUserInstructions } from "@t3tools/provider-core/server/userInstructions";
import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  CODEX_T3_MCP_SERVER,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  it("keeps every entry within Codex's per-entry cap with browser and device tools", () => {
    const context = buildCodexAdditionalContext(
      { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
      { browser: true, device: true },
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
});
describe("Codex tool call hints", () => {
  const runtime = { model: "gpt-5.3-codex", reasoningEffort: "high" };

  it("names hinted tools as code mode exposes the t3-code server's tools", () => {
    // Codex replaces the server name's `-` with `_` (checked against Codex 0.162 rollouts).
    NodeAssert.equal(CODEX_T3_MCP_SERVER, "t3-code");
    const context = buildCodexAdditionalContext(runtime, {
      browser: false,
      device: false,
      toolCallHints: [
        { name: "task_get", args: "{id}" },
        { name: "task_search", args: "{status?}" },
      ],
    });
    NodeAssert.equal(
      context.t3_code_tool_calls?.value,
      "In Codex code mode, call these Cue tools in exec directly, without an ALL_TOOLS lookup: `tools.mcp__t3_code__task_get({id})`, `tools.mcp__t3_code__task_search({status?})`.",
    );
  });

  it("adds nothing without hints", () => {
    NodeAssert.equal(
      buildCodexAdditionalContext(runtime, { browser: true, device: false, toolCallHints: [] })
        .t3_code_tool_calls,
      undefined,
    );
    NodeAssert.equal(buildCodexAdditionalContext(runtime, true).t3_code_tool_calls, undefined);
  });

  it("splits user_instructions over 4,000 bytes into ordered chunks within Codex's cap", () => {
    const longInstructions = Array.from(
      { length: 80 },
      (_, index) => `- Rule ${index + 1}: keep every line intact without silent truncation.`,
    ).join("\n");
    setUserInstructions(longInstructions);
    try {
      const context = buildCodexAdditionalContext(runtime, false);
      const keys = Object.keys(context).filter((key) => key.startsWith("user_instructions_"));
      NodeAssert.ok(keys.length >= 2, `expected multiple chunks, got ${keys.length}`);
      NodeAssert.equal(context.user_instructions, undefined);
      for (const key of keys) {
        NodeAssert.ok(
          Buffer.byteLength(context[key]!.value, "utf8") <=
            CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
          `${key} exceeded Codex cap`,
        );
      }
      const joined = keys.map((key) => context[key]!.value).join("");
      NodeAssert.ok(joined.includes("- Rule 1:"));
      NodeAssert.ok(joined.includes("- Rule 80:"));
    } finally {
      setUserInstructions("");
    }
  });
});
