import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { msg } from "gt-i18n";

import { changedDeviceSettingLabels, deviceDefaultsPatches } from "./CoreSettingsRestore.ts";

const labels = (sources: Partial<Parameters<typeof changedDeviceSettingLabels>[0]>) =>
  changedDeviceSettingLabels({
    client: DEFAULT_CLIENT_SETTINGS,
    server: DEFAULT_SERVER_SETTINGS,
    theme: null,
    ...sources,
  });

describe("Restore device defaults", () => {
  it("lists and resets sidebar thread rows and thread details", () => {
    const client = {
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["status"] },
      threadDetailsOrder: ["git", "environment"],
    };
    assert.includeMembers(
      [...labels({ client })],
      [msg("Sidebar thread rows"), msg("Thread details")],
    );
    assert.deepInclude(deviceDefaultsPatches().client, {
      sidebarRowLayout: {},
      threadDetailsItems: {},
      threadDetailsOrder: [],
      threadDetailsUsageEnabled: false,
    });
  });

  it("ignores snooze option row order", () => {
    const server = {
      ...DEFAULT_SERVER_SETTINGS,
      snoozePresets: DEFAULT_SERVER_SETTINGS.snoozePresets.toReversed(),
    };
    assert.notInclude(labels({ server }), msg("Snooze options"));
  });
});
