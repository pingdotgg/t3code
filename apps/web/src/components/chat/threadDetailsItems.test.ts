import { describe, expect, it } from "vite-plus/test";

import {
  BOT_DETAILS_ITEMS,
  moveBotDetailsBlock,
  resolveBotDetailsOrder,
  resolveBotDetailsVisibility,
  setBotDetailsItem,
} from "../bot/botDetailsItems";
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
      items: { usage: false, repositories: false },
      usage: false,
      context: true,
      gitActions: true,
    },
    {
      legacy: false,
      items: { usage: true, retired: false, gitActions: false },
      usage: true,
      context: false,
      gitActions: false,
    },
  ])("resolves Usage and Context from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: row.items,
      threadDetailsUsageEnabled: row.legacy,
    });
    expect(visibility.usage).toBe(row.usage);
    expect(visibility.context).toBe(row.context);
    expect(visibility.servers).toBe(true);
    expect(visibility.gitActions).toBe(row.gitActions);
    expect(visibility.repositories).toBe(false);
  });

  it.each([{}, { gitActions: false }])(
    "keeps Repositories where it was when Git actions changes: %o",
    (items) => {
      const settings = { threadDetailsItems: items, threadDetailsUsageEnabled: false };
      const before = resolveThreadDetailsVisibility(settings);
      const gitActions = THREAD_DETAILS_ITEMS.find((item) => item.id === "gitActions")!;
      const after = resolveThreadDetailsVisibility({
        ...settings,
        threadDetailsItems: setThreadDetailsItem(settings, gitActions, !before.gitActions),
      });
      expect(after.gitActions).toBe(!before.gitActions);
      expect(after.repositories).toBe(before.repositories);
    },
  );

  it("orders blocks from the saved list, keeping unknown ids out and missing ones near their default neighbor", () => {
    expect(
      resolveThreadDetailsOrder({
        threadDetailsOrder: ["relationships", "retired", "environment", "branch", "relationships"],
      }),
    ).toEqual([
      "relationships",
      "tasks",
      "usage",
      "context",
      "machineLoad",
      "environment",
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
        "tasks",
      ),
    ).toEqual([]);
    expect(moveThreadDetailsBlock(order, "environment", "openIn").slice(0, 2)).toEqual([
      "openIn",
      "environment",
    ]);
  });
});

describe("bot details items", () => {
  it("resolves visibility and stores only non-default overrides", () => {
    const defaults = resolveBotDetailsVisibility({ botDetailsItems: {} });
    expect(defaults).toEqual({
      instructions: true,
      inbox: true,
      supervisedThreads: true,
      lineage: true,
      memory: true,
      tasks: true,
      machineLoad: true,
    });

    const machineLoadItem = BOT_DETAILS_ITEMS.find((item) => item.id === "machineLoad")!;
    const hidden = setBotDetailsItem({ botDetailsItems: {} }, machineLoadItem, false);
    expect(hidden).toEqual({ machineLoad: false });
    expect(resolveBotDetailsVisibility({ botDetailsItems: hidden }).machineLoad).toBe(false);
    expect(setBotDetailsItem({ botDetailsItems: hidden }, machineLoadItem, true)).toEqual({});
  });

  it("orders Bot blocks independently and saves default order as empty", () => {
    expect(
      resolveBotDetailsOrder({
        botDetailsOrder: ["machineLoad", "retired", "lineage", "machineLoad"],
      }),
    ).toEqual([
      "instructions",
      "inbox",
      "supervisedThreads",
      "machineLoad",
      "lineage",
      "memory",
      "tasks",
    ]);

    const order = resolveBotDetailsOrder({ botDetailsOrder: [] });
    const moved = moveBotDetailsBlock(order, "machineLoad", "instructions");
    expect(moved).toEqual([
      "machineLoad",
      "instructions",
      "inbox",
      "supervisedThreads",
      "lineage",
      "memory",
      "tasks",
    ]);
    expect(
      moveBotDetailsBlock(
        resolveBotDetailsOrder({ botDetailsOrder: moved }),
        "machineLoad",
        "tasks",
      ),
    ).toEqual([]);
  });
});
