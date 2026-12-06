import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import { type SettingsSearchItem } from "./settingsSearch";

const THEME_ITEM: SettingsSearchItem = { id: "theme", title: "Theme", to: "/settings/appearance" };
const settingsSearch = vi.hoisted(
  (): { items: ReadonlyArray<SettingsSearchItem>; cloudEnabled: boolean } => ({
    items: [],
    cloudEnabled: false,
  }),
);

function setup(items: ReadonlyArray<SettingsSearchItem> = [THEME_ITEM], cloudEnabled = false) {
  settingsSearch.items = items;
  settingsSearch.cloudEnabled = cloudEnabled;
}

vi.mock("./useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => settingsSearch.items,
  useHasSecretProvidersEnvironment: () => false,
  useHasMcpGatewayEnvironment: () => false,
}));
vi.mock(import("../../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => settingsSearch.cloudEnabled,
}));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

function renderNav() {
  return render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
}

it("ignores composing keys in the search", async () => {
  setup();
  await using screen = await renderNav();
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");
  await expect.element(page.getByRole("option", { name: /Theme/ })).toBeVisible();

  for (const composition of [
    { key: "Enter", isComposing: true, keyCode: 13 },
    { key: "Enter", isComposing: false, keyCode: 229 },
    { key: "Escape", isComposing: true, keyCode: 27 },
    { key: "Escape", isComposing: false, keyCode: 229 },
    { key: "ArrowDown", isComposing: true, keyCode: 40 },
    { key: "ArrowUp", isComposing: true, keyCode: 38 },
  ]) {
    const event = new KeyboardEvent("keydown", { ...composition, bubbles: true, cancelable: true });
    await act(() => search.element().dispatchEvent(event));
    expect(event.defaultPrevented, JSON.stringify(composition)).toBe(false);
    expect(screen.router?.state.location.pathname).toBe("/settings/general");
    await expect.element(search).toHaveValue("theme");
  }

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
});

it("shows Account in Connections only when cloud config is enabled", async () => {
  await page.viewport(1280, 800);
  setup([THEME_ITEM], false);
  await using withoutCloud = await renderNav();
  expect(
    withoutCloud.container.querySelector('[data-settings-section="/settings/account"]'),
  ).toBeNull();

  setup([THEME_ITEM], true);
  await using withCloud = await renderNav();
  const accountLink = withCloud.container.querySelector(
    '[data-settings-section="/settings/account"]',
  );
  expect(accountLink).not.toBeNull();
  expect(accountLink?.textContent).toBe("Account");
  await userEvent.click(accountLink!);
  await vi.waitFor(() =>
    expect(withCloud.router?.state.location.pathname).toBe("/settings/account"),
  );
});
