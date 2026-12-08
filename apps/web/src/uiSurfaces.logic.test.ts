import { UiSurface } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveUiSurfaces } from "./uiSurfaces.logic";

describe("resolveUiSurfaces", () => {
  it("shows every surface when no policy is set", () => {
    const ui = resolveUiSurfaces(undefined);
    for (const surface of UiSurface.literals) {
      expect(ui.visible(surface)).toBe(true);
    }
  });

  it("hides nothing for the Plana shell alone; the policy lists what it hides", () => {
    const ui = resolveUiSurfaces({ shell: "plana" });
    for (const surface of UiSurface.literals) {
      expect(ui.visible(surface)).toBe(true);
    }
    expect(ui.settingsSectionVisible("/settings/providers")).toBe(true);
  });

  it("hides the Settings rows of the settings a policy hides", () => {
    const ui = resolveUiSurfaces({ hiddenSettings: ["chatWidth", "defaultRuntimeMode"] });
    expect(ui.settingRowVisible("chat-width")).toBe(false);
    expect(ui.settingRowVisible("default-permissions")).toBe(false);
    expect(ui.settingRowVisible("language")).toBe(true);
    expect(ui.settingRowVisible(undefined)).toBe(true);
  });

  it("hides only the listed surfaces and Settings pages", () => {
    const ui = resolveUiSurfaces({
      shell: "plana",
      hidden: ["modelPicker"],
      settingsSections: ["/settings/appearance"],
    });
    expect(ui.visible("modelPicker")).toBe(false);
    expect(ui.visible("git")).toBe(true);
    expect(ui.visible("accessControls")).toBe(true);
    expect(ui.settingsSectionVisible("/settings/appearance")).toBe(true);
    expect(ui.settingsSectionVisible("/settings/providers")).toBe(false);
  });
});
