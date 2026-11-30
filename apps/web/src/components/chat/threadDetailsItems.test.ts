import { decodeMsg } from "gt-react";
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
const servers = THREAD_DETAILS_ITEMS.find((item) => item.id === "servers")!;

describe("thread details items", () => {
  it.each([
    { legacy: false, items: {}, usage: false, context: false, usageMeter: true },
    { legacy: true, items: {}, usage: true, context: true, usageMeter: true },
    { legacy: true, items: { usage: false }, usage: false, context: true, usageMeter: true },
    {
      legacy: false,
      items: { usage: true, retired: false },
      usage: true,
      context: false,
      usageMeter: true,
    },
    {
      legacy: false,
      items: { usageMeter: false },
      usage: false,
      context: false,
      usageMeter: false,
    },
    { legacy: true, items: { usageMeter: false }, usage: true, context: true, usageMeter: false },
    { legacy: false, items: { usageMeter: true }, usage: false, context: false, usageMeter: true },
  ])("resolves usage items from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: row.items,
      threadDetailsUsageEnabled: row.legacy,
    });
    expect(visibility.usage).toBe(row.usage);
    expect(visibility.context).toBe(row.context);
    expect(visibility).toMatchObject({ usageMeter: row.usageMeter });
    expect(visibility.servers).toBe(true);
    expect(visibility.initiative).toBe(true);
  });

  it("stores only choices that differ from the default", () => {
    const legacyOn = { threadDetailsItems: {}, threadDetailsUsageEnabled: true };
    expect(setThreadDetailsItem(legacyOn, usage, false)).toEqual({ usage: false });
    expect(setThreadDetailsItem(legacyOn, usage, true)).toEqual({});

    const hidden = { threadDetailsItems: { servers: false }, threadDetailsUsageEnabled: false };
    expect(setThreadDetailsItem(hidden, servers, true)).toEqual({});

    const meter = THREAD_DETAILS_ITEMS.find((item) => item.id === "usageMeter")!;
    expect(decodeMsg(meter.label)).toBe("Usage meter");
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
