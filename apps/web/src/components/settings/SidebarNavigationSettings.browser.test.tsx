import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarWorkspaceNav } from "../sidebar/SidebarWorkspaceNav";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";

function withCleanHiddenEntries(): Disposable {
  localStorage.removeItem(STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

describe("SidebarNavigationSettings", () => {
  it("toggles entries from the menu and resets hidden entries", async () => {
    using _cleanup = withCleanHiddenEntries();
    await page.viewport(900, 600);
    await using screen = await render(
      <SidebarProvider>
        <SidebarWorkspaceNav
          scopedProjectName={null}
          pullRequestsScoped={false}
          issuesScoped={false}
          onOpenPullRequests={() => {}}
          onOpenIssues={() => {}}
        />
        <SidebarNavigationSettings />
      </SidebarProvider>,
    );

    const sidebarEntry = screen.getByRole("button", { name: "Automations", exact: true });
    await expect.element(sidebarEntry).toBeVisible();
    const trigger = screen.getByRole("button", { name: "Navigation entries: 4 of 4 on" });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);

    const automationsItem = page.getByRole("menuitemcheckbox", { name: "Automations" });
    await expect.element(automationsItem).toHaveAttribute("aria-checked", "true");
    await userEvent.click(automationsItem);
    await expect.element(automationsItem).toHaveAttribute("aria-checked", "false");

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 3 of 4 on" }))
      .toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(sidebarEntry).not.toBeInTheDocument();
    const resetButton = screen.getByRole("button", { name: "Show all navigation entries" });
    await expect.element(resetButton).toBeVisible();
    await userEvent.click(resetButton);

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 4 of 4 on" }))
      .toBeVisible();
    await expect.element(resetButton).not.toBeInTheDocument();
    await expect.element(sidebarEntry).toBeVisible();
    await userEvent.click(sidebarEntry);
    expect(screen.router?.history.location.pathname).toBe("/settings/scheduled-tasks");
  });
});
