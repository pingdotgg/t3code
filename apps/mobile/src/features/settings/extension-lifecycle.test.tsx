import type { ExtensionInfo } from "@t3tools/contracts";
import {
  currentExtensionPanelEntry,
  findExtensionSettingsPage,
} from "@t3tools/client-runtime/state/extensions";
import { expect, it } from "vite-plus/test";

function entry(): ExtensionInfo {
  return {
    manifest: {
      id: "test.lifecycle",
      description: "Lifecycle fixture",
      name: "Lifecycle",
      version: "1.0.0",
      apiVersion: 1,
      main: "main.mjs",
      settingsPages: [{ id: "page", title: "Lifecycle", panelId: "panel" }],
    },
    source: "/extension",
    sourceType: "local",
    enabled: true,
    status: "running",
    runtimeId: "first",
    settings: {},
  };
}
it("drops an open panel when the owning runtime stops, changes, or disappears", () => {
  const opened = entry();
  expect(currentExtensionPanelEntry([opened], opened)).toBe(opened);
  for (const entries of [
    [{ ...opened, enabled: false, status: "disabled" as const }],
    [{ ...opened, runtimeId: "second" }],
    [],
  ]) {
    expect(currentExtensionPanelEntry(entries, opened)).toBeUndefined();
  }
});

it("makes an open Settings page unavailable when the extension is disabled or uninstalled", () => {
  const opened = entry();
  const select = (entries: readonly ExtensionInfo[]) =>
    findExtensionSettingsPage(entries, opened.manifest.id, "page");
  expect(select([opened])).toEqual({ entry: opened, page: opened.manifest.settingsPages?.[0] });
  expect(select([{ ...opened, enabled: false, status: "disabled" }])).toBeUndefined();
  expect(select([])).toBeUndefined();
});
