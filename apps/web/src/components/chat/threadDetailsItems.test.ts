import { describe, expect, it } from "vite-plus/test";

import {
  isDefaultThreadDetailsVisibility,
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
  });

  it("stores only choices that differ from the default", () => {
    const legacyOn = { threadDetailsItems: {}, threadDetailsUsageEnabled: true };
    expect(setThreadDetailsItem(legacyOn, usage, false)).toEqual({ usage: false });
    expect(setThreadDetailsItem(legacyOn, usage, true)).toEqual({});

    const hidden = { threadDetailsItems: { servers: false }, threadDetailsUsageEnabled: false };
    expect(setThreadDetailsItem(hidden, servers, true)).toEqual({});

    const meter = THREAD_DETAILS_ITEMS[0];
    expect(meter).toEqual({ id: "usageMeter", label: "Usage meter", defaultVisible: true });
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
});
