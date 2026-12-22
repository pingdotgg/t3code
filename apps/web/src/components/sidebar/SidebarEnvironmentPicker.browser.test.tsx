import { DEFAULT_CLIENT_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { SidebarEnvironmentPicker } from "./SidebarChrome";

vi.mock("../../state/environments", { spy: true });

it("updates environment connectivity while the picker is open and keeps offline environments selectable", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const environments = [
    { environmentId: laptop, label: "Laptop" },
    { environmentId: server, label: "Server" },
  ];
  const select = vi.fn();
  const view = () => (
    <SidebarEnvironmentPicker environments={environments} selectedId={null} onSelect={select} />
  );
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([laptop]);
  await using screen = await render(view());
  await screen.getByRole("button", { name: "Filter by environment: All environments" }).click();
  await expect.element(page.getByRole("menuitemradio", { name: "Laptop Connected" })).toBeVisible();
  await expect.element(page.getByRole("menuitemradio", { name: "Server Offline" })).toBeVisible();

  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([server]);
  await screen.rerender(view());
  await expect.element(page.getByRole("menuitemradio", { name: "Server Connected" })).toBeVisible();
  await page.getByRole("menuitemradio", { name: "Laptop Offline" }).click();
  expect(select).toHaveBeenCalledWith(laptop);
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
});

it("shows the filtered environment summary without checking All environments when multi-filtering", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const environments = [
    { environmentId: laptop, label: "Laptop" },
    { environmentId: server, label: "Server" },
  ];
  const select = vi.fn();
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([laptop, server]);
  await using screen = await render(
    <SidebarEnvironmentPicker
      environments={environments}
      selectedId={null}
      excludedEnvironmentIds={new Set([server])}
      onSelect={select}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Filter by environment: Laptop" });
  await expect.element(trigger).toBeInTheDocument();
  await trigger.click();
  const allItem = page.getByRole("menuitemradio", { name: "All environments" });
  await expect.element(allItem).toHaveAttribute("aria-checked", "false");
  await allItem.click();
  expect(select).toHaveBeenCalledWith(null);
});
