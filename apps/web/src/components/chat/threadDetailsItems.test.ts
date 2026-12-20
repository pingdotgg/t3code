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
        "tasks",
      ),
    ).toEqual([]);
    expect(moveThreadDetailsBlock(order, "environment", "workspace").slice(0, 2)).toEqual([
      "workspace",
      "environment",
    ]);
  });
});

describe("bot details items", () => {
  it("resolves visibility and stores only non-default overrides", () => {
    const defaults = resolveBotDetailsVisibility({ botDetailsItems: {} });
    expect(defaults).toEqual({
      inbox: true,
      supervisedThreads: true,
      memory: true,
      instructions: false,
      lineage: false,
      tasks: false,
      machineLoad: false,
    });

    const inboxItem = BOT_DETAILS_ITEMS.find((item) => item.id === "inbox")!;
    const hidden = setBotDetailsItem({ botDetailsItems: {} }, inboxItem, false);
    expect(hidden).toEqual({ inbox: false });
    expect(resolveBotDetailsVisibility({ botDetailsItems: hidden }).inbox).toBe(false);
    expect(setBotDetailsItem({ botDetailsItems: hidden }, inboxItem, true)).toEqual({});
  });

  it("orders Bot blocks independently and saves default order as empty", () => {
    expect(
      resolveBotDetailsOrder({
        botDetailsOrder: ["machineLoad", "retired", "lineage", "machineLoad"],
      }),
    ).toEqual([
      "inbox",
      "supervisedThreads",
      "memory",
      "instructions",
      "machineLoad",
      "lineage",
      "tasks",
    ]);

    const order = resolveBotDetailsOrder({ botDetailsOrder: [] });
    const moved = moveBotDetailsBlock(order, "machineLoad", "instructions");
    expect(moved).toEqual([
      "inbox",
      "supervisedThreads",
      "memory",
      "machineLoad",
      "instructions",
      "lineage",
      "tasks",
    ]);
    expect(
      moveBotDetailsBlock(
        resolveBotDetailsOrder({ botDetailsOrder: moved }),
        "machineLoad",
        "tasks",
      ),
    ).toEqual([]);

    const missionGroup = ["inbox", "supervisedThreads"] as const;
    const movedDown = moveBotDetailsBlock(order, "inbox", "machineLoad", missionGroup);
    expect(movedDown).toEqual([
      "memory",
      "instructions",
      "lineage",
      "tasks",
      "machineLoad",
      "inbox",
      "supervisedThreads",
    ]);
    const movedUp = moveBotDetailsBlock(
      resolveBotDetailsOrder({ botDetailsOrder: movedDown }),
      "inbox",
      "memory",
      missionGroup,
    );
    expect(movedUp).toEqual([]);
    const crossedDown = moveBotDetailsBlock(
      ["machineLoad", "inbox", "supervisedThreads", "memory", "instructions", "lineage", "tasks"],
      "machineLoad",
      "inbox",
      missionGroup,
    );
    expect(crossedDown).toEqual([
      "inbox",
      "supervisedThreads",
      "machineLoad",
      "memory",
      "instructions",
      "lineage",
      "tasks",
    ]);

    const crossedSplit = moveBotDetailsBlock(
      ["lineage", "inbox", "memory", "instructions", "tasks", "machineLoad", "supervisedThreads"],
      "lineage",
      "inbox",
      missionGroup,
    );
    expect(crossedSplit).toEqual([
      "inbox",
      "supervisedThreads",
      "lineage",
      "memory",
      "instructions",
      "tasks",
      "machineLoad",
    ]);
  });
});
