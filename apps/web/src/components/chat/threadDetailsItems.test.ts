import { mFallback, type Msg } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  legacyThreadDetailsOrder,
  moveThreadDetailsBlock,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  shouldShowComposerWorkspace,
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
      items: { usage: true, context: false, retired: false, gitActions: false },
      usage: true,
      context: false,
      gitActions: false,
    },
  ])("shows Usage and Context by default and preserves explicit choices: %o", (row) => {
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
      "environment",
      "openIn",
      "branch",
      "git",
      "repositories",
      "scripts",
      "usage",
      "context",
      "machineLoad",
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
        "scripts",
      ),
    ).toEqual([]);
    expect(moveThreadDetailsBlock(order, "environment", "openIn").slice(0, 2)).toEqual([
      "openIn",
      "environment",
    ]);
  });

  it("carries the card order saved under the old local key into the block order", () => {
    const english = (message: string | Msg) => mFallback(message);
    expect(
      legacyThreadDetailsOrder(["Lineage", "Servers", "Automations", "Side chats"], english)?.slice(
        -4,
      ),
    ).toEqual(["relationships", "servers", "automations", "tasks"]);
    const german = (message: string | Msg) =>
      mFallback(message) === "Automations" ? "Automationen" : mFallback(message);
    expect(legacyThreadDetailsOrder(["Automationen", "Servers"], german)?.slice(-4)).toEqual([
      "automations",
      "servers",
      "relationships",
      "tasks",
    ]);
    expect(
      legacyThreadDetailsOrder(["Servers", "Automations", "Lineage", "Side chats"], english),
    ).toEqual([]);
    expect(legacyThreadDetailsOrder(["Retired", 3], english)).toBeNull();
    expect(legacyThreadDetailsOrder({ Servers: 1 }, english)).toBeNull();
  });
});

it.each([
  { started: false, embedded: false, items: {}, show: true },
  { started: true, embedded: false, items: {}, show: false },
  { started: true, embedded: true, items: {}, show: true },
  { started: true, embedded: false, items: { branch: false }, show: true },
  { started: true, embedded: false, items: { environment: false }, show: true },
  { started: true, embedded: false, items: { branch: false, environment: false }, show: true },
])("keeps workspace actions reachable: %o", ({ started, embedded, items, show }) => {
  const visibility = resolveThreadDetailsVisibility({
    threadDetailsItems: items,
    threadDetailsUsageEnabled: false,
  });
  expect(shouldShowComposerWorkspace({ isServerThread: started, embedded, visibility })).toBe(show);
});
