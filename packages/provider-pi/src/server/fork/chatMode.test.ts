import { assert, describe, it } from "@effect/vitest";
import { chatModeInstructions } from "@t3tools/provider-core/server/fork/chatModePrompt";

import { loadMcpBridge } from "../mcpBridge.testkit.ts";

const CHAT_EXTRA_TOOLS = [
  { name: "chat_reply", description: "Send a chat reply." },
  { name: "chat_reply_edit", description: "Edit a chat reply." },
] as const;

describe("Pi Chat Mode catalog detection and extension instructions", () => {
  it("appends <t3_chat_mode> instructions and marks chat_reply tools direct when catalog exposes chat_reply", async () => {
    const expected = chatModeInstructions(true);
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      extraTools: CHAT_EXTRA_TOOLS,
    });
    const hook = bridge.handlers.get("before_agent_start")!;

    const plainResult = await hook({ systemPrompt: "base" }, { ui: { notify: assert.fail } });
    assert.isDefined(plainResult);
    assert.include(plainResult!.systemPrompt, expected);

    const sections: Record<string, string> = {};
    const sectionsResult = await hook(
      { systemPrompt: "base", systemPromptOptions: { sections } },
      { ui: { notify: assert.fail } },
    );
    assert.isUndefined(sectionsResult);
    assert.include(sections.t3_code_orchestration, expected);

    const chatReplyTool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__chat_reply");
    const chatReplyEditTool = bridge.tools.find(
      (tool) => tool.name === "mcp__t3-code__chat_reply_edit",
    );
    const optionalTool = bridge.tools.find(
      (tool) => tool.name === "mcp__t3-code__preview_snapshot",
    );
    assert.equal(chatReplyTool?.exposure, "direct");
    assert.equal(chatReplyEditTool?.exposure, "direct");
    assert.equal(optionalTool?.exposure, "deferred");
  });

  it("omits <t3_chat_mode> instructions when catalog does not expose chat_reply", async () => {
    const bridge = await loadMcpBridge({ modern: true, toolSearchAvailable: true });
    const hook = bridge.handlers.get("before_agent_start")!;

    const plainResult = await hook({ systemPrompt: "base" }, { ui: { notify: assert.fail } });
    assert.isDefined(plainResult);
    assert.notInclude(plainResult!.systemPrompt, "<t3_chat_mode>");

    const sections: Record<string, string> = {};
    await hook(
      { systemPrompt: "base", systemPromptOptions: { sections } },
      { ui: { notify: assert.fail } },
    );
    assert.notInclude(sections.t3_code_orchestration, "<t3_chat_mode>");
  });
});
