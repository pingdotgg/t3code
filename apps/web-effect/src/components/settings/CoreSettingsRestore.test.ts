import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type ClientSettings,
} from "@t3tools/contracts/settings";
import { assert, describe, it } from "@effect/vitest";
import { msg } from "gt-i18n";

import { DEFAULT_CORE_DEVICE_PREFERENCES } from "../../domain/settings/CoreSettingsDomain.ts";
import { changedDeviceSettingLabels, deviceDefaultsPatches } from "./CoreSettingsRestore.ts";

const labels = (sources: Partial<Parameters<typeof changedDeviceSettingLabels>[0]>) =>
  changedDeviceSettingLabels({
    client: DEFAULT_CLIENT_SETTINGS,
    server: DEFAULT_SERVER_SETTINGS,
    theme: null,
    device: null,
    ...sources,
  });

describe("Restore device defaults", () => {
  it("lists and resets image attachment resizing after the send shortcut, as apps/web (#52130)", () => {
    const device = { ...DEFAULT_CORE_DEVICE_PREFERENCES, resizeImageAttachments: false };
    const client: ClientSettings = { ...DEFAULT_CLIENT_SETTINGS, sendShortcut: "mod-enter" };
    assert.deepStrictEqual(labels({ client, device }), [
      msg("Send shortcut"),
      msg("Resize image attachments"),
    ]);
    assert.notInclude(
      labels({ device: DEFAULT_CORE_DEVICE_PREFERENCES }),
      msg("Resize image attachments"),
    );
    assert.isTrue(deviceDefaultsPatches().device.resizeImageAttachments);
  });
});
