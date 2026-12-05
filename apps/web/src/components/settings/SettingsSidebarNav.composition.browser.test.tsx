import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import appCss from "~/index.css?inline";
import { dismissContextMenu, showContextMenuFallback } from "../../contextMenuFallback";
import { act, render } from "../../../test/render";
import { AppRouteModal } from "../AppRouteModal";
import { SidebarProvider } from "../ui/sidebar";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import {
  settingsNavGroups,
  SETTINGS_SECTION_LABELS,
  type SettingsSearchItem,
} from "./settingsSearch";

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

it("ignores composing keys in the search", async () => {
  setup();
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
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

it("Esc clears a search of spaces and a held Esc keeps Settings open", async () => {
  setup();
  await using _screen = await render(
    <AppRouteModal label="Settings">
      <SidebarProvider defaultOpen>
        <SettingsSidebarNav pathname="/settings/general" />
      </SidebarProvider>
    </AppRouteModal>,
    { router: "/settings/general" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const search = page.getByRole("combobox", { name: "Search settings" });
  await expect.element(settings).toHaveFocus();

  for (const text of ["theme", "   "]) {
    await search.fill(text);
    await userEvent.keyboard("{Escape}");
    await expect.element(search).toHaveValue("");
    await expect.element(search).toHaveFocus();
    await act(() =>
      search.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await expect.element(settings).toHaveAttribute("data-open");
  }

  await userEvent.keyboard("{Escape}");
  await expect.element(settings).not.toBeInTheDocument();
});

function renderNav() {
  return render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
}

it("does not scroll the results when the pointer lands on a partly hidden row", async () => {
  setup(
    Array.from({ length: 12 }, (_, index) => ({
      id: `theme-${index}`,
      title: `Theme ${index + 1}`,
      to: "/settings/appearance",
    })),
  );
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };

  await page.viewport(1280, 800);
  await using screen = await render(
    <SidebarProvider defaultOpen className="h-52 min-h-0" data-testid="search-host">
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const host = screen.getByTestId("search-host");
  const search = screen.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");

  const viewport = host.element().querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
  if (!viewport) throw new Error("Expected scroll-area-viewport");
  expect(viewport.scrollTop).toBe(0);

  const rows = Array.from(viewport.querySelectorAll<HTMLElement>('[role="option"]'));
  const viewportBottom = viewport.getBoundingClientRect().bottom;
  const clippedIndex = rows.findIndex((row) => {
    const rect = row.getBoundingClientRect();
    return rect.top < viewportBottom - 4 && rect.bottom > viewportBottom;
  });
  expect(clippedIndex).toBeGreaterThan(0);
  expect(clippedIndex).toBeLessThan(rows.length - 1);

  const clippedRow = rows[clippedIndex]!;
  const clippedRect = clippedRow.getBoundingClientRect();
  const hostRect = host.element().getBoundingClientRect();
  await userEvent.hover(host, {
    position: {
      x: Math.floor(clippedRect.left - hostRect.left + 24),
      y: Math.floor((clippedRect.top + viewportBottom) / 2 - hostRect.top),
    },
  });
  expect(clippedRow.getAttribute("aria-selected")).toBe("true");
  expect(viewport.scrollTop).toBe(0);

  await userEvent.hover(search);
  await userEvent.keyboard("{ArrowDown}");
  expect(rows[clippedIndex + 1]!.getAttribute("aria-selected")).toBe("true");
  expect(viewport.scrollTop).toBeGreaterThan(0);
});

it("opens search from the physical Slash and F keys on non-US layouts", async () => {
  setup();
  await using _screen = await renderNav();
  const search = page.getByRole("combobox", { name: "Search settings" });

  for (const { init, opens } of [
    { init: { key: "/", code: "Digit7", shiftKey: true }, opens: true }, // German Shift+7
    { init: { key: ".", code: "Slash" }, opens: true }, // Russian Slash key
    { init: { key: "а", code: "KeyF", ctrlKey: true }, opens: true }, // Russian Ctrl+F
    { init: { key: "?", code: "Slash", shiftKey: true }, opens: false },
  ]) {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
    await act(() => document.body.dispatchEvent(event));
    expect(event.defaultPrevented, JSON.stringify(init)).toBe(opens);
    if (opens) await expect.element(search).toHaveFocus();
  }
});

it("ignores / and Mod+F while a fallback context menu is open", async () => {
  setup();
  await using _screen = await renderNav();
  using _menuCleanup = { [Symbol.dispose]: () => dismissContextMenu() };
  const contextMenu = page.getByRole("menu", { name: "Context menu" });
  const search = page.getByRole("combobox", { name: "Search settings" });

  void showContextMenuFallback([{ id: "unarchive", label: "Unarchive" }]);
  await expect.element(contextMenu).toHaveFocus();

  await userEvent.keyboard("/");
  const modF = new KeyboardEvent("keydown", {
    key: "f",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(() => contextMenu.element().dispatchEvent(modF));

  expect(modF.defaultPrevented).toBe(false);
  await expect.element(contextMenu).toHaveFocus();
  await expect.element(search).not.toHaveFocus();
});

it("moves Tab through every settings section", async () => {
  setup();
  await page.viewport(1280, 800);
  await using _screen = await renderNav();
  await userEvent.click(page.getByRole("combobox", { name: "Search settings" }));

  const sections = settingsNavGroups(false, false)
    .flatMap((group) => group.paths)
    .map((to) => SETTINGS_SECTION_LABELS[to]);
  const tabbed: string[] = [];
  for (let step = 0; step < sections.length; step += 1) {
    await userEvent.tab();
    const section = document.activeElement?.closest("[data-settings-section]");
    if (!section) break;
    tabbed.push(section.textContent ?? "");
  }
  expect(tabbed).toEqual(sections);
});

it.each([1280, 390])("names each group by a heading outside it at %ipx wide", async (width) => {
  await page.viewport(width, 800);
  await using _screen = await renderNav();

  for (const name of ["Agents", "Code", "Connections"]) {
    const heading = page.getByRole("heading", { name, level: 3 });
    await expect.element(heading).toBeInTheDocument();
    const group = page.getByRole("group", { name }).element();
    expect(group.getAttribute("aria-labelledby")).toBe(heading.element().id);
    expect(group.contains(heading.element()), `the ${name} heading is inside its group`).toBe(
      false,
    );
  }
  const groups = page.getByRole("group").elements();
  expect(groups).toHaveLength(settingsNavGroups(false, false).length);
  for (const group of groups) {
    const first = group.querySelector("[data-settings-section]")?.textContent;
    const heading = document.getElementById(group.getAttribute("aria-labelledby") ?? "");
    expect(heading?.tagName, `the group starting at ${first} has no heading`).toBe("H3");
  }
  expect(page.getByRole("tree").query()).toBeNull();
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
