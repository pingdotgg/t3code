import { render } from "../../../test/render";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import type { LabServantSnapshot } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import type { ScopedSettingsPatch } from "../settings/scopedSettings";

const state = vi.hoisted(() => ({
  enabled: false,
  snapshot: null as LabServantSnapshot | null,
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
}));

vi.mock(import("../settings/useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    labservant: { ...DEFAULT_UNIFIED_SETTINGS.labservant, enabled: state.enabled },
  })) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("../settings/settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ control, status }: { control?: ReactNode; status?: ReactNode }) => (
    <div>
      {control}
      {status}
    </div>
  ),
}));
vi.mock(import("../settings/SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({ target: { environmentId: "env-1" } })) as never,
}));
vi.mock(import("./labservantState"), async (original) => ({
  ...(await original()),
  useLabServantSnapshot: (() => ({ data: state.snapshot })) as never,
}));

import { LabServantSettingsRows } from "./LabServantSettingsRows";

describe("LabServantSettingsRows", () => {
  it("turns LabServant on, then saves its folders and shows why they can't be used", async () => {
    state.enabled = false;
    state.snapshot = null;
    state.updateSettings.mockReset();
    {
      await using _off = await render(<LabServantSettingsRows />, { router: false });
      expect(page.getByRole("textbox", { name: "Source checkout" }).query()).toBeNull();
      await userEvent.click(page.getByRole("switch", { name: "LabServant" }));
      expect(state.updateSettings).toHaveBeenCalledWith({ labservant: { enabled: true } });
    }

    state.enabled = true;
    state.snapshot = {
      enabled: true,
      configured: { ok: false, problem: "The environments folder doesn't exist." },
      capabilities: {
        platform: "linux",
        herd: false,
        tablePlus: false,
        finder: false,
        mysqlClient: true,
        clone: "reflink",
      },
      importNeeded: false,
      source: { path: "", ready: false, siteUrl: null },
      environments: [],
      jobs: [],
      tasks: [],
    };
    await using _on = await render(<LabServantSettingsRows />, { router: false });
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("The environments folder doesn't exist.");
    await userEvent.type(
      page.getByRole("textbox", { name: "Source checkout" }),
      "/code/labservant",
    );
    await userEvent.tab();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      labservant: { sourcePath: "/code/labservant" },
    });
    await userEvent.type(page.getByRole("textbox", { name: "Environments folder" }), "/code");
    await userEvent.keyboard("{Enter}");
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      labservant: { environmentsRoot: "/code" },
    });
  });
});
