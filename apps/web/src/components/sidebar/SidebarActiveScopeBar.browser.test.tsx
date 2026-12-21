import "../../index.css";
import { machineScopedProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  buildSidebarProjectSnapshots,
  resolveScopedProjectGroups,
} from "../../sidebarProjectGrouping";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarActiveScopeBar } from "./SidebarActiveScopeBar";

const localEnvironmentId = EnvironmentId.make("scope-bar-local");
const remoteEnvironmentId = EnvironmentId.make("scope-bar-remote");
const labels = new Map([
  [localEnvironmentId, "This Mac"],
  [remoteEnvironmentId, "Build box"],
]);

function makeSnapshots(specs: readonly (readonly [EnvironmentId, string, string])[]) {
  return buildSidebarProjectSnapshots({
    projects: specs.map(([environmentId, id, title]) => ({
      environmentId,
      id: ProjectId.make(id),
      title,
      workspaceRoot: `/work/${id}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })),
    settings: { sidebarProjectGroupingMode: "separate", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: localEnvironmentId,
    resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
  });
}

it("renders nothing when no projects are scoped", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SidebarActiveScopeBar
        scopedProjectGroups={[]}
        showProjectEnvironments={false}
        onClear={vi.fn()}
      />
    </SharedTooltipProvider>,
  );
  await expect.element(screen.getByTestId("sidebar-active-scope-bar")).not.toBeInTheDocument();
});

it("hides machine label on single-machine installs and deduplicates it on multi-machine installs", async () => {
  const groups = makeSnapshots([
    [localEnvironmentId, "reddb", "reddb"],
    [remoteEnvironmentId, "api", "api"],
  ]);
  const localMachineKey = machineScopedProjectKey(groups[0]!.projectKey, localEnvironmentId);
  const scopedLocal = resolveScopedProjectGroups({
    groups,
    keys: [localMachineKey],
    primaryEnvironmentId: localEnvironmentId,
    resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
  });

  // Single-machine install: strips " · This Mac" from the machine-scoped displayName.
  await using singleMachine = await render(
    <SharedTooltipProvider>
      <SidebarActiveScopeBar
        scopedProjectGroups={scopedLocal}
        showProjectEnvironments={false}
        onClear={vi.fn()}
      />
    </SharedTooltipProvider>,
  );
  const singleBar = singleMachine.getByTestId("sidebar-active-scope-bar");
  await expect.element(singleBar.getByText("reddb", { exact: true })).toBeVisible();
  expect((await singleBar.element()).textContent).not.toContain("This Mac");

  // Multi-machine install: displays project name and machine label exactly once.
  const remoteMachineKey = machineScopedProjectKey(groups[1]!.projectKey, remoteEnvironmentId);
  const scopedRemote = resolveScopedProjectGroups({
    groups,
    keys: [remoteMachineKey],
    primaryEnvironmentId: localEnvironmentId,
    resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
  });
  await using multiMachine = await render(
    <SharedTooltipProvider>
      <SidebarActiveScopeBar
        scopedProjectGroups={scopedRemote}
        showProjectEnvironments
        onClear={vi.fn()}
      />
    </SharedTooltipProvider>,
  );
  const multiBar = multiMachine.getByTestId("sidebar-active-scope-bar");
  await expect.element(multiBar.getByText("api", { exact: true })).toBeVisible();
  await expect.element(multiBar.getByText("· Build box", { exact: true })).toBeVisible();
  expect((await multiBar.element()).textContent?.split("Build box").length).toBe(2);
});

it("summarizes multi-project scopes with at most 3 favicons and clears on click", async () => {
  const groups = makeSnapshots([
    [localEnvironmentId, "p1", "Alpha"],
    [localEnvironmentId, "p2", "Beta"],
    [localEnvironmentId, "p3", "Gamma"],
    [localEnvironmentId, "p4", "Delta"],
  ]);
  const onClear = vi.fn();
  await using screen = await render(
    <SharedTooltipProvider>
      <SidebarActiveScopeBar
        scopedProjectGroups={groups}
        showProjectEnvironments={false}
        onClear={onClear}
      />
    </SharedTooltipProvider>,
  );

  const bar = screen.getByTestId("sidebar-active-scope-bar");
  await expect.element(bar.getByText("4 projects")).toBeVisible();
  const faviconWrappers = (await bar.element()).querySelectorAll("span[aria-hidden] > span");
  expect(faviconWrappers.length).toBe(3);

  await userEvent.click(screen.getByRole("button", { name: "Clear project filter" }));
  expect(onClear).toHaveBeenCalledTimes(1);
});
