import {
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { SidebarProjectGroupingMenu } from "./SidebarProjectGroupingMenu";

const mocks = vi.hoisted(() => ({
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
}));

vi.mock(import("~/localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    ensureLocalApi: () => ({
      ...actual.ensureLocalApi(),
      persistence: {
        getClientSettings: async () => null,
        setClientSettings: mocks.setClientSettings,
      } as never,
    }),
  };
});

const LABELS: Record<SidebarProjectGroupingMode, string> = {
  separate: "Keep separate",
  repository: "Group by repository",
  repository_path: "Group by repository path",
};

function seedGroupingMode(mode: SidebarProjectGroupingMode) {
  __resetClientSettingsPersistenceForTests();
  mocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarProjectGroupingMode: mode });
  return {
    [Symbol.dispose]() {
      __resetClientSettingsPersistenceForTests();
    },
  };
}

describe("SidebarProjectGroupingMenu", () => {
  it.each([
    { picked: "separate", starting: "repository" },
    { picked: "repository", starting: "repository_path" },
    { picked: "repository_path", starting: "separate" },
  ] satisfies ReadonlyArray<{
    picked: SidebarProjectGroupingMode;
    starting: SidebarProjectGroupingMode;
  }>)("saves $picked picked from $starting and marks it checked", async ({ picked, starting }) => {
    using _settings = seedGroupingMode(starting);
    await using _screen = await render(
      <SidebarProvider>
        <SidebarProjectGroupingMenu />
      </SidebarProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Project grouping" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: LABELS[picked] }));

    expect(mocks.setClientSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ sidebarProjectGroupingMode: picked }),
    );

    await userEvent.click(page.getByRole("button", { name: "Project grouping" }));
    await expect
      .element(page.getByRole("menuitemradio", { name: LABELS[picked] }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("menuitemradio", { name: LABELS[starting] }))
      .toHaveAttribute("aria-checked", "false");
  });
});
