import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { moveProviderOrder, pendingProviderOrder } from "./providerOrder.ts";

const id = (value: string) => ProviderInstanceId.make(value);

describe("moveProviderOrder", () => {
  it("moves visible providers while keeping hidden slots in place", () => {
    const all = [id("codex"), id("claudeAgent"), id("opencode"), id("antigravity")];
    const visible = [id("claudeAgent"), id("opencode"), id("antigravity")];

    expect(moveProviderOrder(all, visible, 2, 1)).toEqual([
      id("codex"),
      id("claudeAgent"),
      id("antigravity"),
      id("opencode"),
    ]);
  });

  it("drops pendingProviderOrder once saved order catches up or membership changes", () => {
    expect(
      pendingProviderOrder(
        ["claudeAgent", "antigravity", "opencode"],
        ["claudeAgent", "opencode", "antigravity"],
      ),
    ).toEqual(["claudeAgent", "antigravity", "opencode"]);
    expect(
      pendingProviderOrder(["claudeAgent", "antigravity"], ["claudeAgent", "antigravity"]),
    ).toBeNull();
    expect(
      pendingProviderOrder(["claudeAgent", "antigravity"], ["claudeAgent", "opencode"]),
    ).toBeNull();
  });
});
