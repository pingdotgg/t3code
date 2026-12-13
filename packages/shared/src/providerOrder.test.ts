import { ProviderDriverKind, ProviderInstanceId, type UsageProviderKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveProviderDriverOrder,
  deriveUsageProviderOrder,
  normalizeProviderInstanceOrder,
  reorderProviderInstanceOrder,
  sortByProviderInstanceOrder,
} from "./providerOrder.ts";

const id = (value: string) => ProviderInstanceId.make(value);
const driver = (value: string) => ProviderDriverKind.make(value);

describe("providerOrder", () => {
  it("normalizes order by deduplicating first occurrences and dropping blank entries", () => {
    expect(normalizeProviderInstanceOrder(undefined)).toEqual([]);
    expect(
      normalizeProviderInstanceOrder([
        "" as ProviderInstanceId,
        id("codex"),
        "   " as ProviderInstanceId,
        id("claudeAgent"),
        id("codex"),
        id("antigravity"),
        id("claudeAgent"),
      ]),
    ).toEqual([id("codex"), id("claudeAgent"), id("antigravity")]);
  });

  it("sorts ranked items first and keeps unranked items in original relative order", () => {
    const items = [
      { instanceId: id("codex"), label: "Codex" },
      { instanceId: id("cursor"), label: "Cursor" },
      { instanceId: id("claudeAgent"), label: "Claude" },
      { instanceId: id("antigravity"), label: "Antigravity" },
    ];
    const sorted = sortByProviderInstanceOrder(items, [
      id("antigravity"),
      id("missing"),
      id("claudeAgent"),
      id("antigravity"),
    ]);
    expect(sorted.map((item) => item.instanceId)).toEqual([
      id("antigravity"),
      id("claudeAgent"),
      id("codex"),
      id("cursor"),
    ]);
    expect(sorted).not.toBe(items);
  });

  it("reorders visible items up and down while preserving hidden or disabled IDs in place", () => {
    const current = [id("codex"), id("hidden-disabled"), id("claudeAgent"), id("antigravity")];
    const visible = [id("codex"), id("claudeAgent"), id("antigravity")];

    expect(reorderProviderInstanceOrder(current, visible, 0, 1)).toEqual([
      id("hidden-disabled"),
      id("claudeAgent"),
      id("codex"),
      id("antigravity"),
    ]);

    expect(reorderProviderInstanceOrder(current, visible, 2, 1)).toEqual([
      id("codex"),
      id("hidden-disabled"),
      id("antigravity"),
      id("claudeAgent"),
    ]);

    expect(reorderProviderInstanceOrder(current, visible, 1, 1)).toEqual(current);
    expect(reorderProviderInstanceOrder(current, visible, -1, 1)).toEqual(current);
    expect(reorderProviderInstanceOrder(current, visible, 0, 5)).toEqual(current);
  });

  it("derives driver order across multiple environments and falls back to default drivers", () => {
    const order = deriveProviderDriverOrder(
      [
        {
          providerInstanceOrder: [id("work-cursor"), id("claudeAgent")],
          providers: [
            { instanceId: id("work-cursor"), driver: driver("cursor") },
            { instanceId: id("codex"), driver: driver("codex") },
          ],
          providerInstances: {
            [id("local-pi")]: { driver: driver("pi") },
          },
        },
        {
          providerInstanceOrder: [id("antigravity")],
          providers: [{ instanceId: id("opencode"), driver: driver("opencode") }],
        },
      ],
      [driver("codex"), driver("muse"), driver("grok")],
    );

    expect(order).toEqual([
      driver("cursor"),
      driver("claudeAgent"),
      driver("codex"),
      driver("pi"),
      driver("antigravity"),
      driver("opencode"),
      driver("muse"),
      driver("grok"),
    ]);
  });

  it("maps claudeAgent to claude and appends remaining usage providers", () => {
    const fallback: readonly UsageProviderKind[] = ["codex", "claude", "cursor", "antigravity"];
    const order = deriveUsageProviderOrder(
      [
        {
          providerInstanceOrder: [id("claudeAgent"), id("work-cursor")],
          providerInstances: {
            [id("work-cursor")]: { driver: driver("cursor") },
          },
        },
      ],
      fallback,
    );

    expect(order).toEqual(["claude", "cursor", "codex", "antigravity"]);
  });
});
