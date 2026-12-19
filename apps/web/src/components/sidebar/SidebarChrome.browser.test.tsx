import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { useThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { environmentSummaries } from "../../state/presentation";
import { workflowEnvironmentIdsAtom } from "../../state/server";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter, SidebarModeSwitch } from "./SidebarChrome";

function sidebar(enabled: boolean) {
  return (
    <RegistryProvider
      initialValues={[
        Atom.initialValue(workflowEnvironmentIdsAtom, enabled ? [EnvironmentId.make("local")] : []),
        Atom.initialValue(environmentSummaries.pullRequestsSupportedAtom, true),
        Atom.initialValue(environmentSummaries.issuesSupportedAtom, true),
      ]}
    >
      <SharedTooltipProvider>
        <SidebarProvider>
          <div data-testid="column" className="flex w-52 flex-col">
            <SidebarModeSwitch />
            <SidebarChromeFooter isElectron />
          </div>
        </SidebarProvider>
      </SharedTooltipProvider>
    </RegistryProvider>
  );
}

it("only offers the workspace switch when a connected server has workflows on", async () => {
  await using off = await render(sidebar(false));
  expect(off.container.querySelector("[data-sidebar-mode-switch]")).toBeNull();
  await off.unmount();
  await using on = await render(sidebar(true));
  await expect.element(on.getByRole("button", { name: "Workspace: Threads" })).toBeVisible();
  expect(on.container.querySelector('[data-sidebar="menu"] [aria-label^="Workflows"]')).toBeNull();
});

it("keeps undo reachable beside the utility buttons at the minimum sidebar width", async () => {
  useThreadUndoNotice.setState({
    notice: { action: "Archived", count: 1, undo: () => Promise.resolve() },
  });
  using _reset = { [Symbol.dispose]: () => useThreadUndoNotice.setState({ notice: null }) };
  await using screen = await render(sidebar(true));
  const box = screen.getByTestId("column").element().getBoundingClientRect();
  for (const name of ["Settings", "Pull requests", "Issues", "Usage", /undo/i]) {
    const button = screen.getByRole("button", { name });
    await expect.element(button).toBeVisible();
    const rect = button.element().getBoundingClientRect();
    expect(rect.width).toBeGreaterThan(16);
    expect(rect.right).toBeLessThanOrEqual(box.right);
  }
});
