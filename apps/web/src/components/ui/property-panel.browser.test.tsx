import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { PropertyPanel } from "./property-panel";

describe("PropertyPanel", () => {
  it("renders rows with hints and collapses a collapsible section", async () => {
    await using screen = await render(
      <PropertyPanel.Sections
        density="compact"
        sections={[
          {
            id: "general",
            title: "General",
            collapsible: true,
            rows: [
              { label: "Owner", value: "Ann", hint: "Since March" },
              { label: "Status", value: "Open" },
            ],
          },
          { id: "static", title: "Static", rows: [{ label: "Kind", value: "Fruit" }] },
        ]}
      />,
    );
    await expect.element(screen.getByText("Ann")).toBeVisible();
    await expect.element(screen.getByText("Since March")).toBeVisible();
    const header = screen.getByRole("button", { name: "General" });
    await expect.element(header).toHaveAttribute("aria-expanded", "true");
    await header.click();
    await expect.element(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toContain("Ann");
    await expect.element(screen.getByText("Fruit")).toBeVisible();
  });
});
