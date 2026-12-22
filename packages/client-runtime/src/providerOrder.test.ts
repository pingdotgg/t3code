import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  moveProviderOrder,
  pendingProviderOrderSaves,
  providerOrderKey,
  settleProviderOrderSave,
  type ProviderOrderSave,
} from "./providerOrder.ts";

const id = (value: string) => ProviderInstanceId.make(value);

describe("moveProviderOrder", () => {
  it("moves visible providers while keeping hidden slots in place across consecutive moves", () => {
    const all = [id("codex"), id("claudeAgent"), id("opencode"), id("antigravity")];
    const visible = [id("claudeAgent"), id("opencode"), id("antigravity")];

    const first = moveProviderOrder(all, visible, 2, 1);
    expect(first).toEqual([id("codex"), id("claudeAgent"), id("antigravity"), id("opencode")]);

    const second = moveProviderOrder(
      first,
      [id("claudeAgent"), id("antigravity"), id("opencode")],
      1,
      0,
    );
    expect(second).toEqual([id("codex"), id("antigravity"), id("claudeAgent"), id("opencode")]);
  });

  it("keeps a newer optimistic save when an earlier save echoes and drops raced saves", () => {
    const firstOrder = [id("claudeAgent"), id("antigravity"), id("opencode")];
    const secondOrder = [id("antigravity"), id("claudeAgent"), id("opencode")];
    const first: ProviderOrderSave = { order: firstOrder, key: providerOrderKey(firstOrder) };
    const second: ProviderOrderSave = { order: secondOrder, key: providerOrderKey(secondOrder) };

    let queue: ReadonlyArray<ProviderOrderSave> = [first, second];
    queue = settleProviderOrderSave(queue, first, true);
    // First echo arrives while second save is still in flight -> keep second save active.
    queue = pendingProviderOrderSaves(queue, first.key);
    expect(queue).toEqual([second]);

    // Unrelated remote write arrives while second save is in flight -> mark raced, drop on settle.
    queue = pendingProviderOrderSaves(queue, providerOrderKey(["opencode", "claudeAgent"]));
    expect(queue[0]?.raced).toBe(true);
    queue = settleProviderOrderSave(queue, second, true);
    expect(queue).toEqual([]);
  });
});
