import { expect, it } from "vite-plus/test";
import {
  UsageLimitSourceId,
  ProviderDriverKind,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { filterUsageSource } from "./filterLimits";
const limits = { checkedAt: "2026-12-04T00:00:00.000Z", windows: [] };
const base: UsageLimitSourceSnapshot = {
  id: UsageLimitSourceId.make("test"),
  kind: "cliproxy",
  label: "Test",
  checkedAt: limits.checkedAt,
  accounts: [],
};
it("hides own agy and off/error hub rows as well as readable accounts, without hiding the remaining provider", () => {
  expect(
    filterUsageSource({ ...base, kind: "agy", ownAgyUsage: limits }, new Set(["antigravity"])),
  ).toBeNull();
  const hub: UsageLimitSourceSnapshot = {
    ...base,
    accounts: [
      { id: "claude", driver: ProviderDriverKind.make("claudeAgent"), usageLimits: limits },
    ],
    hubAccountStates: [
      {
        id: "claude",
        driver: "claudeAgent",
        disabled: false,
        unavailable: true,
        priority: 1,
        windows: [],
      },
      {
        id: "codex",
        driver: "codex",
        disabled: true,
        unavailable: false,
        priority: 2,
        windows: [],
      },
    ],
  };
  const visible = filterUsageSource(hub, new Set(["claudeAgent"]));
  expect(visible?.accounts).toEqual([]);
  expect(visible?.hubAccountStates?.map((state) => state.id)).toEqual(["codex"]);
  expect(filterUsageSource(hub, new Set(["claudeAgent", "codex"]))).toBeNull();
  expect(
    filterUsageSource(
      { ...base, hubAccountStates: [hub.hubAccountStates![0]!] },
      new Set(["claudeAgent"]),
    ),
  ).toBeNull();
});
