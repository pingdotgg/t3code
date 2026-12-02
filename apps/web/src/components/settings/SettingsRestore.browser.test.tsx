import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { useSettingsRestore } from "./SettingsPanels";

const state = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.settings ?? DEFAULT_UNIFIED_SETTINGS,
    )) as never,
  useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
    state.settings = { ...(state.settings ?? DEFAULT_UNIFIED_SETTINGS), ...patch };
    for (const listener of state.listeners) listener();
  }) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({ dialogs: { confirm: async () => true } })) as never,
}));

function RestoreProbe() {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore();
  return (
    <button type="button" onClick={() => void restoreDefaults()}>
      Restore: {changedSettingLabels.join(", ") || "nothing"}
    </button>
  );
}

describe("Restore device defaults", () => {
  it("lists and resets the Appearance rows that have their own reset button", async () => {
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      sidebarRowLayout: { top: ["time", "projectName"], middle: ["title"] },
      threadDetailsOrder: ["git", "branch"],
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect
      .element(screen.getByRole("button", { name: /Sidebar thread rows/ }))
      .toBeInTheDocument();
    await screen.getByRole("button").click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.settings?.sidebarRowLayout).toEqual({});
    expect(state.settings?.threadDetailsOrder).toEqual([]);
  });
});
