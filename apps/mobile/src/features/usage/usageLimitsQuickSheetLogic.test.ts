import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { UsageLimitSection } from "./usageLimitsPreferences";
import {
  isUsageRecentlyUpdated,
  RECENT_USAGE_REFRESH_MS,
  usageLimitsQuickSheetBottomPadding,
} from "./usageLimitsQuickSheetLogic";

function makeHttpSection(checkedAt: string): UsageLimitSection {
  return {
    kind: "http",
    key: "http:antigravity",
    providerKey: "http:antigravity",
    label: "Antigravity",
    isAntigravity: true,
    source: {
      key: "env-1:antigravity",
      id: "antigravity",
      label: "Antigravity",
      checkedAt,
      quotaAccounts: [],
    } as unknown as Extract<UsageLimitSection, { readonly kind: "http" }>["source"],
  };
}

function makePoolSection(checkedAt: string): UsageLimitSection {
  return {
    kind: "pool",
    key: "pool:codex",
    providerKey: "driver:codex",
    label: "Codex",
    driver: ProviderDriverKind.make("codex"),
    pool: {} as Extract<UsageLimitSection, { readonly kind: "pool" }>["pool"],
    windows: [
      {
        members: [{ account: { limits: { checkedAt } } }],
      },
    ] as unknown as Extract<UsageLimitSection, { readonly kind: "pool" }>["windows"],
  };
}

describe("isUsageRecentlyUpdated", () => {
  const now = Date.parse("2026-12-06T19:35:00.000Z");

  it("returns false when there are no sections", () => {
    expect(isUsageRecentlyUpdated([], now)).toBe(false);
  });

  it("returns true when an http or pool section updated within 2 minutes", () => {
    const withinWindow = new Date(now - (RECENT_USAGE_REFRESH_MS - 10_000)).toISOString();
    expect(isUsageRecentlyUpdated([makeHttpSection(withinWindow)], now)).toBe(true);
    expect(isUsageRecentlyUpdated([makePoolSection(withinWindow)], now)).toBe(true);
  });

  it("returns true at the 2-minute boundary and false after 2 minutes", () => {
    const exactBoundary = new Date(now - RECENT_USAGE_REFRESH_MS).toISOString();
    const stale = new Date(now - (RECENT_USAGE_REFRESH_MS + 1)).toISOString();
    expect(isUsageRecentlyUpdated([makePoolSection(exactBoundary)], now)).toBe(true);
    expect(isUsageRecentlyUpdated([makePoolSection(stale)], now)).toBe(false);
  });

  it("uses the newest valid timestamp across sections", () => {
    const stale = new Date(now - 10 * 60_000).toISOString();
    const fresh = new Date(now - 30_000).toISOString();
    expect(isUsageRecentlyUpdated([makeHttpSection(stale), makePoolSection(fresh)], now)).toBe(
      true,
    );
  });

  it("ignores invalid or far-future timestamps", () => {
    const farFuture = new Date(now + 10 * 60_000).toISOString();
    expect(isUsageRecentlyUpdated([makeHttpSection("not-a-date")], now)).toBe(false);
    expect(isUsageRecentlyUpdated([makePoolSection(farFuture)], now)).toBe(false);
  });
});

describe("usageLimitsQuickSheetBottomPadding", () => {
  it("avoids double-counting safe-area bottom inset on iOS", () => {
    expect(usageLimitsQuickSheetBottomPadding("ios", 34)).toBe(0);
    expect(usageLimitsQuickSheetBottomPadding("ios", 0)).toBe(8);
  });

  it("keeps safe-area bottom clearance on Android", () => {
    expect(usageLimitsQuickSheetBottomPadding("android", 24)).toBe(32);
    expect(usageLimitsQuickSheetBottomPadding("android", 0)).toBe(20);
  });
});
