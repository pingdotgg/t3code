import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeHeader } from "./SidebarChrome";

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "alt+left", command: "navigation.back" },
    { key: "alt+right", command: "navigation.forward" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

vi.mock(import("../../navigationHistory"), async (original) => ({
  ...(await original()),
  useCanNavigateHistory: () => false,
}));

it("shows the configured shortcut on each disabled desktop history button", async () => {
  await page.viewport(1280, 800);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  await using screen = await render(
    <SharedTooltipProvider>
      <SidebarProvider>
        <SidebarChromeHeader isElectron />
      </SidebarProvider>
    </SharedTooltipProvider>,
  );

  for (const [label, shortcut] of [
    ["Go back", "Alt+Left"],
    ["Go forward", "Alt+Right"],
  ] as const) {
    const button = screen.getByRole("button", { name: label });
    await expect.element(button).toBeDisabled();
    await userEvent.hover(button, { force: true });
    await expect.element(page.getByText(`${label} (${shortcut})`, { exact: true })).toBeVisible();
  }
});
