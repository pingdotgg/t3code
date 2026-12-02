import {
  DEFAULT_SNOOZE_PRESETS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { useSettingsRestore } from "./SettingsPanels";

const state = vi.hoisted(() => ({ settings: null as UnifiedSettings | null }));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useUpdateScopedSettings: (() => () => undefined) as never,
}));

function RestoreProbe() {
  const { changedSettingLabels } = useSettingsRestore();
  return <p>Restore: {changedSettingLabels.join(", ") || "nothing"}</p>;
}

describe("Restore device defaults", () => {
  it("does not list snooze options that only differ from the defaults in row order", async () => {
    // After 3 PM the row lists "Today 6 PM" before "In 3 hours" and saves in that order.
    const [oneHour, threeHours, today, ...later] = DEFAULT_SNOOZE_PRESETS;
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      snoozePresets: [oneHour!, today!, threeHours!, ...later],
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect.element(screen.getByText("Restore: nothing")).toBeVisible();
  });
});
