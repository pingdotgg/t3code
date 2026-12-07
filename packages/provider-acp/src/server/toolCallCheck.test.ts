import { assert, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";

import { acpToolCallCheck } from "./toolCallCheck.ts";

const request = (toolCall: Record<string, unknown>) =>
  ({
    sessionId: "s1",
    toolCall: { toolCallId: "c1", ...toolCall },
    options: [],
  }) as unknown as EffectAcpSchema.RequestPermissionRequest;

const thread = { threadId: "t1", provider: "kiro", cwd: "/repo" };

it("maps an ACP shell call to Claude's Bash so the command guards read it", () => {
  const check = acpToolCallCheck(
    request({ kind: "execute", title: "Run", rawInput: { command: ["rm", "-rf", "*"] } }),
    thread,
  );
  assert.strictEqual(check.tool_name, "Bash");
  assert.deepStrictEqual(check.tool_input, { command: "rm -rf *" });
  assert.strictEqual(check.thread_id, "t1");
  assert.strictEqual(check.session_id, "s1");
});

it("maps edits to Edit with the first location as the file", () => {
  const check = acpToolCallCheck(
    request({ kind: "edit", locations: [{ path: "/repo/a.md" }], rawInput: { new_string: "x" } }),
    thread,
  );
  assert.strictEqual(check.tool_name, "Edit");
  assert.deepStrictEqual(check.tool_input, { new_string: "x", file_path: "/repo/a.md" });
});

it("keeps the agent's own tool name for a kind Claude has no tool for", () => {
  const check = acpToolCallCheck(
    request({ kind: "other", title: "mcp__browser__form_open", rawInput: { url: "u" } }),
    thread,
  );
  assert.strictEqual(check.tool_name, "mcp__browser__form_open");
  assert.deepStrictEqual(check.tool_input, { url: "u" });
});
