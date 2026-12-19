import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { planAutoSettleSettingsSync } from "@t3tools/client-runtime/state/shared-settings";

const reference = {
  environment: {
    label: "Local",
    serverConfig: { environment: { capabilities: { threadAutoSettlePinnedOnMerge: true } } },
  },
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    sidebarAutoSettleAfterDays: 7,
    sidebarAutoSettleOnMerge: true,
    newWorktreesStartFromOrigin: false,
    continueThreadsAfterServerUpdate: false,
  },
};

describe("auto-settle settings sync", () => {
  it("applies only auto-settle defaults when another environment differs", () => {
    const target = {
      environment: { ...reference.environment, label: "Remote" },
      settings: {
        ...reference.settings,
        sidebarAutoSettleAfterDays: null,
        sidebarAutoSettleOnMerge: false,
        newWorktreesStartFromOrigin: true,
        continueThreadsAfterServerUpdate: true,
        sourceControlWritingStyle: {
          ...reference.settings.sourceControlWritingStyle,
          customInstructions: "Preserve these instructions.",
        },
      },
    };

    const pinned = {
      environment: { ...reference.environment, label: "Pinned" },
      settings: { ...reference.settings, sidebarAutoSettlePinnedOnMerge: true },
    };
    const plan = planAutoSettleSettingsSync(reference.settings, [reference, target, pinned]);
    const updated = { ...target.settings, ...plan.patch };

    expect(plan.mismatches).toEqual([target, pinned]);
    expect(updated.sidebarAutoSettleAfterDays).toBe(7);
    expect(updated.sidebarAutoSettleOnMerge).toBe(true);
    expect(plan.patch.sidebarAutoSettlePinnedOnMerge).toBe(false);
    expect(updated.newWorktreesStartFromOrigin).toBe(true);
    expect(updated.continueThreadsAfterServerUpdate).toBe(true);
    expect(updated.sourceControlWritingStyle).toEqual(target.settings.sourceControlWritingStyle);
  });
});
