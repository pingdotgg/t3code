import { describe, expect, it } from "@effect/vitest";

import { androidFooterKey, buildPillLayout, hasAndroidComposeRow } from "./homeLayout.ts";

const phone = {
  android: true,
  bottomInset: 88,
  availableWidth: 428,
  floatingBottom: 100,
  noticeClearance: 0,
};

describe("Nitro home build indicator", () => {
  it("shares the native compose row without reserving another row", () => {
    expect(buildPillLayout(phone)).toEqual({ bottom: 26, side: 80, clearance: 0 });
    expect(buildPillLayout({ ...phone, availableWidth: 320 }).clearance).toBe(0);
    expect(hasAndroidComposeRow(87.5)).toBe(true);
  });

  it("stacks above Compose in a narrow column and clears notices", () => {
    expect(buildPillLayout({ ...phone, availableWidth: 280 })).toEqual({
      bottom: 100,
      side: 16,
      clearance: 144,
    });
    expect(buildPillLayout({ ...phone, noticeClearance: 156 })).toEqual({
      bottom: 156,
      side: 16,
      clearance: 200,
    });
  });

  it("leaves other insets and iOS floating placement alone", () => {
    for (const bottomInset of [0, 24, 48, 312]) {
      const floatingBottom = bottomInset + 12;
      expect(buildPillLayout({ ...phone, bottomInset, floatingBottom }).bottom).toBe(
        floatingBottom,
      );
    }
    expect(buildPillLayout({ ...phone, android: false })).toEqual({
      bottom: 100,
      side: 16,
      clearance: 144,
    });
  });
});

describe("Android home groups", () => {
  const working = { type: "list-working-shelf", key: "working", expanded: true };
  const thread = { type: "list-thread", key: "thread" };
  const snoozed = { type: "list-snoozed-shelf", key: "snoozed", expanded: false };
  const settled = { type: "list-settled-shelf", key: "settled", expanded: false };

  it("keeps Working at the top and anchors only trailing closed groups", () => {
    expect(androidFooterKey([working, thread, settled])).toBe("settled");
    expect(androidFooterKey([thread, snoozed, settled])).toBe("snoozed");
  });

  it("avoids a leading spacer and never splits an open group", () => {
    expect(androidFooterKey([snoozed, settled])).toBeUndefined();
    expect(androidFooterKey([working, thread])).toBeUndefined();
    expect(androidFooterKey([snoozed, { ...settled, expanded: true }, thread])).toBeUndefined();
    expect(androidFooterKey([])).toBeUndefined();
  });
});
