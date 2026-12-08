import { page, userEvent } from "vite-plus/test/browser";
import { useEffect } from "react";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { SidebarProvider, SidebarTrigger, useSidebar } from "./sidebar";

it("restores collapsed and expanded desktop state after remounting", async () => {
  await page.viewport(1280, 800);
  const storageKey = "sidebar_persistence_test";
  localStorage.removeItem(storageKey);
  const layout = () => (
    <SidebarProvider storageKey={storageKey}>
      <SidebarTrigger />
    </SidebarProvider>
  );
  {
    await using screen = await render(layout(), { router: false /* no routes involved */ });
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(trigger);
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  }
  {
    await using screen = await render(layout(), { router: false /* no routes involved */ });
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(trigger);
  }
  await using screen = await render(layout(), { router: false /* no routes involved */ });
  await expect
    .element(screen.getByRole("button", { name: "Toggle Sidebar" }))
    .toHaveAttribute("aria-pressed", "true");
  localStorage.removeItem(storageKey);
});

it("a temporary collapse keeps the saved state and yields to a toggle made meanwhile", async () => {
  await page.viewport(1280, 800);
  const storageKey = "sidebar_temporary_collapse_test";
  localStorage.removeItem(storageKey);
  function CollapsedWhileMounted() {
    const { collapseTemporarily } = useSidebar();
    useEffect(() => collapseTemporarily(), [collapseTemporarily]);
    return null;
  }
  const layout = (collapsed: boolean) => (
    <SidebarProvider storageKey={storageKey}>
      <SidebarTrigger />
      {collapsed ? <CollapsedWhileMounted /> : null}
    </SidebarProvider>
  );
  await using screen = await render(layout(true), { router: false /* no routes involved */ });
  const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
  await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  // A reload mid-collapse must still find the sidebar open.
  expect(localStorage.getItem(storageKey)).toBeNull();
  await screen.rerender(layout(false));
  await expect.element(trigger).toHaveAttribute("aria-pressed", "true");
  await screen.rerender(layout(true));
  await userEvent.click(trigger);
  await userEvent.click(trigger);
  await screen.rerender(layout(false));
  await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  localStorage.removeItem(storageKey);
});
