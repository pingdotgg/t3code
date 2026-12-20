import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { act, render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { isPrivacyModeEnabled, setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { ProjectLabel } from "../ProjectLabel";
import { SidebarChromeFooter } from "./SidebarChrome";
import { SIDEBAR_PREFERENCES_KEY } from "./sidebarPreferences";
import { SidebarProvider } from "../ui/sidebar";

vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useConnectedEnvironmentIds: () => [],
  usePullRequestsSupported: () => true,
}));
vi.mock("./SidebarHostPressureWarning", () => ({ SidebarHostPressureWarning: () => null }));
vi.mock("./SidebarProviderUpdatePill", () => ({ SidebarProviderUpdatePill: () => null }));
vi.mock("./SidebarThreadUndoNotice", () => ({ SidebarThreadUndoNotice: () => null }));
vi.mock("./SidebarUpdatePill", () => ({
  SidebarUpdateArchitectureWarning: () => null,
  SidebarUpdatePill: () => null,
}));

async function renderFooter() {
  return render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <div className="w-64">
          <SidebarChromeFooter />
        </div>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
}

function cleanup() {
  localStorage.removeItem(SIDEBAR_PREFERENCES_KEY);
  setPrivacyModeEnabled(false);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
}

/** Opens the ellipsis menu from the keyboard, as a keyboard-only user would. */
async function openShortcutsMenu(name = "More sidebar shortcuts", item = "Settings") {
  const trigger = page.getByRole("button", { name });
  trigger.element().focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitem", { name: item })).toBeVisible();
  return trigger;
}

async function closeMenu() {
  await userEvent.keyboard("{Escape}");
}

it("omits privacy mode from the shortcuts menu and shows an active exit icon when enabled", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  await using screen = await renderFooter();

  // Off by default: no standalone eye button and no entry inside the shortcuts menu.
  expect(screen.container.querySelector('button[aria-label="Turn off privacy mode"]')).toBeNull();
  const trigger = await openShortcutsMenu();
  expect(document.querySelector('[role="menuitemcheckbox"]')).toBeNull();
  await closeMenu();

  // Turning privacy mode on (e.g. via the command palette) mounts the active exit icon.
  await act(() => setPrivacyModeEnabled(true));
  const active = screen.getByRole("button", { name: "Turn off privacy mode" });
  await expect.element(active).toBeVisible();
  await expect.element(active).toHaveAttribute("aria-pressed", "true");
  // The CSS mask keys off the root attribute, not React state.
  expect(document.documentElement.dataset.privacyMode).toBe("on");

  // Exiting from the icon removes it and returns focus to the shortcuts menu trigger.
  await active.click();
  expect(screen.container.querySelector('button[aria-label="Turn off privacy mode"]')).toBeNull();
  expect(document.documentElement.dataset.privacyMode).toBeUndefined();
  await expect.element(trigger).toHaveFocus();
});

it("localizes the accessible exit label when privacy mode is active", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "zh-CN" });
  await using screen = await renderFooter();

  await act(() => setPrivacyModeEnabled(true));
  await expect.element(screen.getByRole("button", { name: "关闭隐私模式" })).toBeVisible();
  await screen.getByRole("button", { name: "关闭隐私模式" }).click();
  expect(screen.container.querySelector('button[aria-label="关闭隐私模式"]')).toBeNull();
});

it("tags the three masked regions, avoids nested double-blur, and leaves them mounted across toggles", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  await using screen = await render(
    <div>
      <ProjectLabel name="SENTINEL PROJECT" project={{ isScratch: false }} />
      <span data-privacy="title">SENTINEL TITLE</span>
      <div data-privacy="message">
        SENTINEL MESSAGE
        <span data-privacy="title">NESTED TITLE</span>
        <img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
      </div>
    </div>,
  );

  // Real components render the real text and only tag it; CSS does the masking.
  const projectName = screen.container.querySelector<HTMLElement>('[data-privacy="project"]');
  const title = screen.container.querySelector<HTMLElement>('div > [data-privacy="title"]');
  const message = screen.container.querySelector<HTMLElement>('[data-privacy="message"]');
  const nestedTitle = message?.querySelector<HTMLElement>('[data-privacy="title"]');
  const nestedImage = message?.querySelector<HTMLElement>("img");
  expect(projectName).not.toBeNull();
  expect(projectName?.textContent).toContain("SENTINEL PROJECT");

  await act(() => setPrivacyModeEnabled(true));
  expect(isPrivacyModeEnabled()).toBe(true);
  expect(document.documentElement.dataset.privacyMode).toBe("on");
  // The markers stay in the DOM, so an on/off toggle never remounts or reflows the text.
  expect(getComputedStyle(projectName!).filter).toContain("blur(");
  expect(getComputedStyle(title!).filter).toContain("blur(");
  expect(getComputedStyle(message!).filter).toContain("blur(");
  // Nested markers inherit the outer blur without compounding a second filter.
  expect(getComputedStyle(nestedTitle!).filter).toBe("none");
  expect(getComputedStyle(nestedImage!).filter).toContain("blur(");

  await act(() => setPrivacyModeEnabled(false));
  expect(document.documentElement.dataset.privacyMode).toBeUndefined();
  expect(getComputedStyle(projectName!).filter).toBe("none");
  expect(getComputedStyle(message!).filter).toBe("none");
});

it("navigates shortcut menu items one row per arrow key and toggles pin state without closing", async () => {
  using _cleanup = { [Symbol.dispose]: cleanup };
  await using screen = await renderFooter();

  await expect.element(screen.getByRole("list", { name: "Sidebar shortcuts" })).toBeVisible();
  await openShortcutsMenu();

  const menuItems = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  expect(menuItems.map((el) => el.textContent?.trim())).toEqual([
    "Settings",
    "Pull requests",
    "Requirements board",
    "Usage",
    "Archived",
  ]);
  expect(document.activeElement).toBe(menuItems[0]);

  await userEvent.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(menuItems[1]);

  const unpinSettings = page.getByRole("button", { name: "Unpin Settings" });
  await expect.element(unpinSettings).toHaveAttribute("aria-pressed", "true");
  expect(unpinSettings.element().querySelector("svg")?.getAttribute("class")).toContain(
    "text-primary",
  );
  await unpinSettings.click();

  const pinSettings = page.getByRole("button", { name: "Pin Settings" });
  await expect.element(pinSettings).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByRole("menu")).toBeVisible();
  await closeMenu();
});
