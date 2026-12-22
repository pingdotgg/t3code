import { describe, expect, it } from "vite-plus/test";

import {
  moveThreadDetailsBlock,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

describe("thread details items", () => {
  it.each([
    {
      legacy: true,
      items: { usage: false },
      usage: false,
      context: true,
      repositories: true,
    },
    {
      legacy: false,
      items: { retired: false, gitActions: false },
      usage: true,
      context: false,
      repositories: false,
    },
  ])("resolves items from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: row.items,
      threadDetailsUsageEnabled: row.legacy,
    });
    expect(visibility.usage).toBe(row.usage);
    expect(visibility.threadUsage).toBe(true);
    expect(visibility.context).toBe(row.context);
    expect(visibility.servers).toBe(true);
    expect(visibility.mcp).toBe(true);
    expect(visibility.gitActions).toBe(false);
    expect(visibility.branch).toBe(true);
    expect(visibility.changes).toBe(true);
    expect(visibility.repositories).toBe(row.repositories);
  });

  it.each([
    { id: "gitActions", split: "repositories", items: {} },
    { id: "gitActions", split: "repositories", items: { gitActions: false } },
    { id: "gitActions", split: "repositories", items: { gitActions: true, repositories: false } },
    { id: "environment", split: "workspace", items: {} },
    { id: "environment", split: "workspace", items: { environment: true } },
  ] as const)("changes $id without its split-off $split: $items", ({ id, split, items }) => {
    const settings = { threadDetailsItems: items, threadDetailsUsageEnabled: false };
    const before = resolveThreadDetailsVisibility(settings);
    const after = resolveThreadDetailsVisibility({
      ...settings,
      threadDetailsItems: setThreadDetailsItem(
        settings,
        THREAD_DETAILS_ITEMS.find((item) => item.id === id)!,
        !before[id],
      ),
    });
    expect(after[id]).toBe(!before[id]);
    expect(after[split]).toBe(before[split]);
  });

  it("orders blocks from the saved list, keeping unknown ids out and missing ones near their default neighbor", () => {
    expect(
      resolveThreadDetailsOrder({
        threadDetailsOrder: ["relationships", "retired", "environment", "branch", "relationships"],
      }),
    ).toEqual([
      "relationships",
      "threadUsage",
      "usage",
      "mcp",
      "tasks",
      "context",
      "machineLoad",
      "environment",
      "workspace",
      "openIn",
      "scripts",
      "branch",
      "git",
      "repositories",
      "servers",
      "automations",
    ]);
  });

  it("saves an order equal to the default as empty", () => {
    const order = resolveThreadDetailsOrder({ threadDetailsOrder: [] });
    const moved = moveThreadDetailsBlock(order, "usage", "environment");
    expect(moved[0]).toBe("usage");
    expect(
      moveThreadDetailsBlock(
        resolveThreadDetailsOrder({ threadDetailsOrder: moved }),
        "usage",
        "threadUsage",
      ),
    ).toEqual([]);
    expect(moveThreadDetailsBlock(order, "environment", "workspace").slice(0, 2)).toEqual([
      "workspace",
      "environment",
    ]);
  });
});
