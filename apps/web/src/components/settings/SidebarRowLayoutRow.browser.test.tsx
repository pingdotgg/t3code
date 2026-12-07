import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { SidebarRowLayoutRow } from "./SidebarRowLayoutRow";

const PRIMARY_ENVIRONMENT_ID = EnvironmentId.make("env-preview-test");

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => PRIMARY_ENVIRONMENT_ID,
  useEnvironmentIdentities: () => [
    {
      environmentId: PRIMARY_ENVIRONMENT_ID,
      label: "Local",
      isLocal: true,
    } as never,
  ],
  useEnvironmentMachines: () => new Map([[PRIMARY_ENVIRONMENT_ID, "laptop" as const]]),
}));

function withClientSettings(overrides: Partial<ReturnType<typeof getClientSettings>>): Disposable {
  const previous = getClientSettings();
  __setClientSettingsForTests({ ...previous, ...overrides });
  return {
    [Symbol.dispose]() {
      __setClientSettingsForTests(previous);
    },
  };
}

describe("SidebarRowLayoutRow", () => {
  it("previews 3-line cards when boringSidebarEnabled is false", async () => {
    using _settings = withClientSettings({
      boringSidebarEnabled: false,
      boringSidebarMultilineRows: false,
    });
    await page.viewport(1000, 800);
    await using screen = await render(<SidebarRowLayoutRow />);

    await userEvent.click(screen.getByRole("button", { name: "Customize" }));

    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByTestId("sidebar-row-card").first()).toBeVisible();
    expect(dialog.getByTestId("sidebar-row-folder").elements()).toHaveLength(0);
    await expect.element(dialog.getByText(/Boring sidebar folder rows/)).not.toBeInTheDocument();
  });

  it("previews one-line folder rows and explains Labs multiline setting when boringSidebarEnabled is true and multiline is false", async () => {
    using _settings = withClientSettings({
      boringSidebarEnabled: true,
      boringSidebarMultilineRows: false,
    });
    await page.viewport(1000, 800);
    await using screen = await render(<SidebarRowLayoutRow />);

    await userEvent.click(screen.getByRole("button", { name: "Customize" }));

    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    await expect.element(dialog).toBeVisible();
    const folderRows = dialog.getByTestId("sidebar-row-folder");
    await expect.element(folderRows.first()).toBeVisible();
    expect(dialog.getByTestId("sidebar-row-card").elements()).toHaveLength(0);
    // One-line folder rows use `flex h-9 items-center` instead of `flex-col`.
    expect(folderRows.first().element().className).toContain("h-9");
    await expect
      .element(
        dialog.getByText(
          "Boring sidebar folder rows stay on one line with the title and time. Turn on Two-line folder rows in Labs to show the remaining items below.",
        ),
      )
      .toBeVisible();
  });

  it("previews two-line folder rows and explains folding when boringSidebarEnabled and boringSidebarMultilineRows are true", async () => {
    using _settings = withClientSettings({
      boringSidebarEnabled: true,
      boringSidebarMultilineRows: true,
    });
    await page.viewport(1000, 800);
    await using screen = await render(<SidebarRowLayoutRow />);

    await userEvent.click(screen.getByRole("button", { name: "Customize" }));

    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    await expect.element(dialog).toBeVisible();
    const folderRows = dialog.getByTestId("sidebar-row-folder");
    await expect.element(folderRows.first()).toBeVisible();
    expect(dialog.getByTestId("sidebar-row-card").elements()).toHaveLength(0);
    // Two-line folder rows use `flex-col` and render a second metadata line underneath.
    expect(folderRows.first().element().className).toContain("flex-col");
    expect(folderRows.elements().some((row) => row.children.length >= 2)).toBe(true);
    await expect
      .element(
        dialog.getByText(
          "Boring sidebar folder rows keep the title and time on the first line and fold the remaining items onto a second line below.",
        ),
      )
      .toBeVisible();
  });
});
