import { describe, expect, it } from "vite-plus/test";

import { museApprovalChoices } from "./protocol.ts";

describe("Muse approval choices", () => {
  it("keeps denied and abort separate when Muse offers both", () => {
    const choices = museApprovalChoices({
      availableChoices: [
        { choiceId: "deny", label: "Deny", decision: "denied", scope: "once" },
        { choiceId: "abort", label: "Stop", decision: "abort", scope: "once" },
      ],
    });
    expect(choices.get("decline")?.choiceId).toBe("deny");
    expect(choices.get("cancel")?.choiceId).toBe("abort");
  });

  it("offers only one-time choices for the T3 tool proxy, whatever Muse calls it", () => {
    const once = { choiceId: "once", label: "Once", decision: "approved", scope: "once" };
    const session = {
      choiceId: "all",
      label: "All",
      decision: "approvedForSession",
      scope: "session",
    };
    const offered = (toolName: string) =>
      museApprovalChoices({ toolName, availableChoices: [once, session] }).size;
    expect(
      ["tool_call", "t3-code.tool_call", "mcp/t3-code/Tool_Call", "Bash"].map(offered),
    ).toEqual([1, 1, 1, 2]);
  });
});
