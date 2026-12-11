import { mFallback } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  isDefaultThreadDetailsVisibility,
  moveThreadDetailsBlock,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

const usage = THREAD_DETAILS_ITEMS.find((item) => item.id === "usage")!;
const machineLoad = THREAD_DETAILS_ITEMS.find((item) => item.id === "machineLoad")!;
const noChoices = { threadDetailsItems: {}, threadDetailsUsageEnabled: false };

describe("thread details items", () => {
  it.each([
    {
      legacy: true,
      items: { usage: false, repositories: false },
      usage: false,
      context: true,
      usageMeter: true,
      gitActions: true,
      repositories: false,
    },
    {
      legacy: false,
      items: { usage: true, retired: false, gitActions: false },
      usage: true,
      context: false,
      usageMeter: true,
      gitActions: false,
      repositories: false,
    },
    {
      legacy: false,
      items: { usageMeter: false },
      usage: false,
      context: false,
      usageMeter: false,
      gitActions: true,
      repositories: true,
    },
    {
      legacy: true,
      items: { usageMeter: false },
      usage: true,
      context: true,
      usageMeter: false,
      gitActions: true,
      repositories: true,
    },
    {
      legacy: false,
      items: { usageMeter: true },
      usage: false,
      context: false,
      usageMeter: true,
      gitActions: true,
      repositories: true,
    },
  ])("resolves Usage and Context from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: row.items,
      threadDetailsUsageEnabled: row.legacy,
    });
    expect(visibility.usage).toBe(row.usage);
    expect(visibility.context).toBe(row.context);
    expect(visibility).toMatchObject({ usageMeter: row.usageMeter });
    expect(visibility.servers).toBe(true);
    expect(visibility.initiative).toBe(true);
    expect(visibility.gitActions).toBe(row.gitActions);
    expect(visibility.repositories).toBe(row.repositories);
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

  it("keeps the usage meter beside Usage and stores its visibility override", () => {
    const hidden = { threadDetailsItems: { servers: false }, threadDetailsUsageEnabled: false };

    const meter = THREAD_DETAILS_ITEMS.find((item) => item.id === "usageMeter")!;
    expect(mFallback(meter.label)).toBe("Usage meter");
    expect(meter.defaultVisible).toBe(true);
    expect(THREAD_DETAILS_ITEMS[THREAD_DETAILS_ITEMS.indexOf(usage) + 1]).toBe(meter);
    const meterHidden = { ...hidden, threadDetailsItems: { servers: false, usageMeter: false } };
    expect(setThreadDetailsItem(hidden, meter, false)).toEqual(meterHidden.threadDetailsItems);
    expect(setThreadDetailsItem(meterHidden, meter, true)).toEqual({ servers: false });
    expect(
      isDefaultThreadDetailsVisibility(
        resolveThreadDetailsVisibility({
          ...RESET_THREAD_DETAILS_ITEMS,
          threadDetailsItems: { usageMeter: false },
        }),
      ),
    ).toBe(false);
    const reset = resolveThreadDetailsVisibility(RESET_THREAD_DETAILS_ITEMS);
    expect(reset).toMatchObject({ usageMeter: true, usage: false, context: false });
    expect(isDefaultThreadDetailsVisibility(reset)).toBe(true);
  });

  describe("while a pair runs", () => {
    it("shows Machine load when the person never chose", () => {
      expect(resolveThreadDetailsVisibility(noChoices, { pairRunning: true }).machineLoad).toBe(
        true,
      );
    });

    it.each([
      ["no context", undefined],
      ["an empty context", {}],
      ["no pair running", { pairRunning: false }],
    ])("keeps Machine load hidden with %s", (_name, context) => {
      expect(resolveThreadDetailsVisibility(noChoices, context).machineLoad).toBe(false);
    });

    it("lets a saved choice win in both directions", () => {
      const off = { ...noChoices, threadDetailsItems: { machineLoad: false } };
      const on = { ...noChoices, threadDetailsItems: { machineLoad: true } };
      expect(resolveThreadDetailsVisibility(off, { pairRunning: true }).machineLoad).toBe(false);
      expect(resolveThreadDetailsVisibility(on, { pairRunning: false }).machineLoad).toBe(true);
      expect(resolveThreadDetailsVisibility(on, { pairRunning: true }).machineLoad).toBe(true);
    });

    it("changes no other item's default", () => {
      const quiet = resolveThreadDetailsVisibility(noChoices);
      const running = resolveThreadDetailsVisibility(noChoices, { pairRunning: true });
      expect({ ...running, machineLoad: false }).toEqual(quiet);
    });

    it("stores a choice only when it differs from the default in force", () => {
      const running = { pairRunning: true };
      expect(setThreadDetailsItem(noChoices, machineLoad, true, running)).toEqual({});
      expect(setThreadDetailsItem(noChoices, machineLoad, false, running)).toEqual({
        machineLoad: false,
      });
      expect(setThreadDetailsItem(noChoices, machineLoad, true)).toEqual({ machineLoad: true });
      expect(setThreadDetailsItem(noChoices, machineLoad, false)).toEqual({});
      const off = { ...noChoices, threadDetailsItems: { machineLoad: false } };
      expect(setThreadDetailsItem(off, machineLoad, true, running)).toEqual({});
    });
  });

  it("counts the default in force as the reset state", () => {
    const running = resolveThreadDetailsVisibility(noChoices, { pairRunning: true });
    expect(isDefaultThreadDetailsVisibility(running, { pairRunning: true })).toBe(true);
    expect(isDefaultThreadDetailsVisibility(running)).toBe(false);
    const off = resolveThreadDetailsVisibility(
      { ...noChoices, threadDetailsItems: { machineLoad: false } },
      { pairRunning: true },
    );
    expect(isDefaultThreadDetailsVisibility(off, { pairRunning: true })).toBe(false);
  });

  it("orders blocks from the saved list, keeping unknown ids out and missing ones near their default neighbor", () => {
    expect(
      resolveThreadDetailsOrder({
        threadDetailsOrder: ["relationships", "retired", "environment", "branch", "relationships"],
      }),
    ).toEqual([
      "relationships",
      "initiative",
      "tasks",
      "usage",
      "usageMeter",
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
    expect(order).toEqual([
      "environment",
      "openIn",
      "scripts",
      "branch",
      "git",
      "repositories",
      "servers",
      "automations",
      "relationships",
      "initiative",
      "tasks",
      "usage",
      "usageMeter",
      "context",
      "machineLoad",
    ]);
    const moved = moveThreadDetailsBlock(order, "usage", "usageMeter");
    expect(moved.slice(moved.indexOf("usageMeter"), moved.indexOf("context"))).toEqual([
      "usageMeter",
      "usage",
    ]);
    expect(
      moveThreadDetailsBlock(
        resolveThreadDetailsOrder({ threadDetailsOrder: moved }),
        "usage",
        "usageMeter",
      ),
    ).toEqual([]);
    expect(moveThreadDetailsBlock(order, "environment", "openIn").slice(0, 3)).toEqual([
      "openIn",
      "environment",
      "scripts",
    ]);
  });
});
