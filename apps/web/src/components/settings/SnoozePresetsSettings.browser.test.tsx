import { render } from "../../../test/render";
import {
  DEFAULT_SNOOZE_PRESETS,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_SNOOZE_PRESETS,
  type SnoozePresetSetting,
} from "@t3tools/contracts/settings";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { initializeI18n } from "~/i18n/initializeI18n";

import "../../index.css";
import type { ScopedSettingsPatch } from "./scopedSettings";

const state = vi.hoisted(() => ({
  presets: [] as ReadonlyArray<SnoozePresetSetting>,
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    snoozePresets: state.presets,
  })) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ children }) => <div>{children}</div>,
}));

import { SnoozePresetsRow } from "./SnoozePresetsSettings";

describe("SnoozePresetsRow", () => {
  it("keeps the option that fills the list at the bottom until focus leaves", async () => {
    // One short of the limit; the next option offered is "In 30 minutes", which sorts first.
    state.presets = [
      ...DEFAULT_SNOOZE_PRESETS,
      { kind: "at", day: "saturday", time: "09:00" },
      { kind: "after", minutes: 24 * 60 },
    ];
    expect(state.presets).toHaveLength(MAX_SNOOZE_PRESETS - 1);
    // The row reads no route state.
    await using screen = await render(<SnoozePresetsRow />, { router: false });
    state.updateSettings.mockReset().mockImplementation((patch) => {
      state.presets = patch.snoozePresets ?? state.presets;
      void screen.rerender(<SnoozePresetsRow />);
    });

    const add = page.getByRole("button", { name: "Add option" });
    await userEvent.click(add);

    // A disabled button drops focus, which the list reads as leaving it and sorts mid-edit.
    await expect.element(add).toHaveFocus();
    await expect.element(add).toHaveAttribute("aria-disabled", "true");
    const added = page.getByRole("group", { name: `Snooze option ${MAX_SNOOZE_PRESETS}` });
    await expect.element(added.getByRole("textbox", { name: "Amount" })).toHaveValue("30");
  });

  it.each([
    { locale: "ru", minutes: 1, unit: "минуту", preview: "Через 1 минуту" },
    { locale: "pl", minutes: 1, unit: "minutę", preview: "Za 1 minutę" },
    { locale: "pl", minutes: 60, unit: "godzinę", preview: "Za 1 godzinę" },
  ])("labels $preview in the case its preview uses", async ({ locale, minutes, unit, preview }) => {
    // GTProvider leaves its locale in a cookie; this sets it back to English.
    initializeI18n(() => {});
    state.presets = [{ kind: "after", minutes }];
    const translations = await getTranslationsSnapshot(locale);
    await using screen = await render(
      <GTProvider locale={locale} translations={translations}>
        <SnoozePresetsRow />
      </GTProvider>,
      { router: false },
    );

    await expect.element(page.getByText(preview, { exact: true })).toBeVisible();
    const selects = Array.from(screen.container.querySelectorAll('[role="combobox"]'));
    expect(selects.map((select) => select.textContent)).toContain(unit);
  });
});
