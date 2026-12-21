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

describe("Codex orchestration context", () => {
  it("switches to role-only delegation when a target is configured", () => {
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: false, configuredDelegationTarget: true },
    );
    const orchestration = Object.values(context)
      .filter((entry) => entry.value.includes("delegate_task({ task, title, role })"))
      .map((entry) => entry.value)
      .join("\n");
    NodeAssert.ok(orchestration.includes("delegate_task({ task, title, role })"));
    NodeAssert.ok(orchestration.includes("Prefer `role` over an explicit `target`"));
    NodeAssert.ok(orchestration.includes("Never use built-in/native subagent tools"));
    NodeAssert.ok(Object.values(context).some((entry) => entry.value.includes("`t3_theme_read`")));
    for (const [key, entry] of Object.entries(context)) {
      NodeAssert.ok(
        Buffer.byteLength(entry.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key} exceeds Codex's per-entry cap`,
      );
    }
  });

  it("keeps native subagent guidance when allowed and forces T3 delegation when disabled", () => {
    const orchestration = (nativeSubagents: boolean) =>
      Object.values(
        buildCodexAdditionalContext(
          { model: "gpt-6.1-sol" },
          { browser: false, device: false, nativeSubagents },
        ),
      )
        .map((entry) => entry.value)
        .join("\n");

    const native = orchestration(true);
    NodeAssert.ok(native.includes("use your native tool"));
    NodeAssert.ok(native.includes("`t3_theme_read`"));
    NodeAssert.ok(!native.includes("Never use built-in/native subagent tools"));

    const delegated = orchestration(false);
    NodeAssert.ok(delegated.includes("Never use built-in/native subagent tools"));
    NodeAssert.ok(!delegated.includes("use your native tool"));
    NodeAssert.ok(delegated.includes("`t3_theme_read`"));
  });

  it("caps long custom role lists within Codex's per-entry byte limit", () => {
    const delegateRoles = Array.from({ length: 60 }, (_, index) => ({
      id: `custom-role-slug-${String(index).padStart(2, "0")}-${"x".repeat(40)}`,
      description: `Use for custom task ${index} with extra description detail.`,
    }));
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true, configuredDelegationTarget: true, delegateRoles },
    );
    for (const [key, entry] of Object.entries(context)) {
      NodeAssert.ok(
        Buffer.byteLength(entry.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key} exceeds Codex's per-entry cap`,
      );
    }
    NodeAssert.ok(context.t3_code_orchestration_01?.value.includes("more)"));

    const oversized = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      {
        browser: true,
        device: true,
        configuredDelegationTarget: true,
        delegateRoles: [{ id: "🦊".repeat(1200), description: "🦊".repeat(400) }],
      },
    );
    for (const [key, entry] of Object.entries(oversized)) {
      NodeAssert.ok(
        Buffer.byteLength(entry.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key} exceeds Codex's per-entry cap`,
      );
    }
  });
});
