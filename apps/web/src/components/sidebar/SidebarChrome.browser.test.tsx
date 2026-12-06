import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { useThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter, SidebarModeSwitch } from "./SidebarChrome";

const state = vi.hoisted(() => ({
  environmentIds: [] as ReadonlyArray<EnvironmentId>,
  updateControl: false,
}));
vi.mock("../workflows/useWorkflowEnvironmentIds", () => ({
  useWorkflowEnvironmentIds: () => state.environmentIds,
}));
vi.mock("../../state/environments", () => ({
  usePullRequestsSupported: () => true,
  useIssuesSupported: () => true,
}));
vi.mock("./SidebarHostPressureWarning", () => ({ SidebarHostPressureWarning: () => null }));
vi.mock("./SidebarProviderUpdatePill", () => ({ SidebarProviderUpdatePill: () => null }));
vi.mock("./SidebarUpdatePill", () => ({
  // The desktop update button's footprint: one more icon, pushed to the row's end.
  SidebarUpdatePill: () =>
    state.updateControl ? <li data-testid="update" className="ml-auto size-8 shrink-0" /> : null,
  SidebarUpdateArchitectureWarning: () => null,
}));

const footer = (
  <SharedTooltipProvider>
    <SidebarProvider>
      <SidebarChromeFooter />
    </SidebarProvider>
  </SharedTooltipProvider>
);

function setup(environments: number, updateControl = false) {
  state.updateControl = updateControl;
  state.environmentIds = Array.from({ length: environments }, (_, index) =>
    EnvironmentId.make(`environment-${index}`),
  );
}

const modeSwitch = (
  <SharedTooltipProvider>
    <SidebarProvider>
      <div className="flex w-64 flex-col">
        <SidebarModeSwitch />
      </div>
    </SidebarProvider>
  </SharedTooltipProvider>
);

describe("the sidebar chrome", () => {
  it("hides the workspace dropdown while no connected server has workflows on and keeps the footer row without a Workflows utility button", async () => {
    setup(0);
    await using alone = await render(modeSwitch);
    expect(alone.container.textContent).toBe("");
    expect(document.querySelector("[data-sidebar-mode-switch]")).toBeNull();

    setup(1);
    await using screen = await render(footer);
    await expect.element(screen.getByRole("button", { name: "Usage" })).toBeVisible();
    expect(
      screen.container.querySelector('[data-sidebar="menu"] [aria-label^="Workflows"]'),
    ).toBeNull();
  });

  it("keeps every icon and a pending undo inside a sidebar at its narrowest", async () => {
    setup(1, true);
    // A sidebar's footer row at its 13rem minimum, just above it, and at its 16rem default.
    for (const width of [208, 220, 256]) {
      useThreadUndoNotice.setState({ notice: null });
      // The sidebar's column, which the provider's flex row would otherwise shrink to its content.
      await using screen = await render(
        <SharedTooltipProvider>
          <SidebarProvider>
            <div data-testid="column" className="flex flex-col" style={{ width }}>
              <SidebarChromeFooter />
            </div>
          </SidebarProvider>
        </SharedTooltipProvider>,
      );
      const update = screen.getByTestId("update");
      await expect.element(update).toBeInTheDocument();
      const box = screen.getByTestId("column").element().getBoundingClientRect();
      expect(update.element().getBoundingClientRect().right).toBeLessThanOrEqual(box.right);
      const settings = screen.getByRole("button", { name: "Settings" }).element();
      const pullRequests = screen.getByRole("button", { name: "Pull requests" }).element();
      expect(
        pullRequests.getBoundingClientRect().left - settings.getBoundingClientRect().right,
      ).toBeCloseTo(4);

      useThreadUndoNotice.setState({
        notice: { action: "Archived", count: 1, undo: () => Promise.resolve() },
      });
      const undo = screen.getByRole("button", { name: /undo/i });
      await expect.element(undo).toBeVisible();
      const undoBox = undo.element().getBoundingClientRect();
      // Wider than the 1rem at which its glyph hides, and inside the sidebar.
      expect(undoBox.width).toBeGreaterThan(16);
      expect(undoBox.right).toBeLessThanOrEqual(box.right);
      expect(update.element().getBoundingClientRect().right).toBeLessThanOrEqual(box.right);
      useThreadUndoNotice.setState({ notice: null });
    }
  });
});
