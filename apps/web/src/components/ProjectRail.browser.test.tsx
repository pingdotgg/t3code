import "../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { useState } from "react";

import { render } from "../../test/render";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { ProjectRail as ProjectRailView } from "./ProjectRail";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import {
  buildProjectRailEntries,
  buildProjectRailSelection,
  type ProjectRailActivitySummary,
  type ProjectRailEntry,
} from "./ProjectRail.logic";

function ProjectRail(
  props: Omit<
    Parameters<typeof ProjectRailView>[0],
    | "visibleProjectKeys"
    | "onVisibilityChange"
    | "collapsedEnvironmentIds"
    | "onToggleMachineCollapsed"
  > & {
    readonly initialCollapsed?: readonly EnvironmentId[];
  },
) {
  const { initialCollapsed, ...rest } = props;
  const [visible, setVisible] = useState(() => new Set(props.entries.map((entry) => entry.key)));
  const [collapsed, setCollapsed] = useState(() => new Set<EnvironmentId>(initialCollapsed ?? []));
  return (
    <ProjectRailView
      {...rest}
      visibleProjectKeys={visible}
      collapsedEnvironmentIds={collapsed}
      onVisibilityChange={(entries, shown) => {
        setVisible((previous) => {
          const next = new Set(previous);
          for (const entry of entries) {
            if (shown) next.add(entry.key);
            else next.delete(entry.key);
          }
          return next;
        });
      }}
      onToggleMachineCollapsed={(environmentId) => {
        setCollapsed((previous) => {
          const next = new Set(previous);
          if (next.has(environmentId)) next.delete(environmentId);
          else next.add(environmentId);
          return next;
        });
      }}
    />
  );
}

const localEnvironmentId = EnvironmentId.make("rail-env-local");
const remoteEnvironmentId = EnvironmentId.make("rail-env-remote");
const environmentLabelById = new Map([
  [localEnvironmentId, "This Mac"],
  [remoteEnvironmentId, "Build box"],
]);

function makeProject(environmentId: EnvironmentId, id: string, title: string) {
  return {
    environmentId,
    id: ProjectId.make(id),
    title,
    workspaceRoot: `/work/${id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeEntries(input?: {
  onlineEnvironmentIds?: ReadonlySet<EnvironmentId>;
  additionalProjects?: ReturnType<typeof makeProject>[];
}) {
  const groups: SidebarProjectSnapshot[] = buildSidebarProjectSnapshots({
    projects: [
      makeProject(localEnvironmentId, "rail-project-local", "Local app"),
      makeProject(remoteEnvironmentId, "rail-project-remote", "Remote app"),
      ...(input?.additionalProjects ?? []),
    ],
    settings: { sidebarProjectGroupingMode: "separate", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: localEnvironmentId,
    resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
  });
  return buildProjectRailEntries({
    groups,
    primaryEnvironmentId: localEnvironmentId,
    onlineEnvironmentIds:
      input?.onlineEnvironmentIds ?? new Set([localEnvironmentId, remoteEnvironmentId]),
    environmentLabelById,
    sessionProjectRefs: [],
  });
}

function clickWithModifiers(
  element: Element,
  modifiers: { shiftKey?: boolean; metaKey?: boolean },
) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...modifiers }));
}

function openMachineMenu(element: Element) {
  element.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
  );
}

it("opens a project on click and toggles multi-select on shift-click", async () => {
  const entries = makeEntries();
  const onOpenGroup =
    vi.fn<(entry: ProjectRailEntry<SidebarProjectSnapshot>, additive: boolean) => void>();
  await using screen = await render(
    <ProjectRail
      entries={entries}
      activityByProjectKey={new Map()}
      selectionByProjectKey={new Map()}
      allProjectsSelected
      onOpenAllProjects={vi.fn()}
      onOpenGroup={onOpenGroup}
      onGroupContextMenu={vi.fn()}
      onAddProject={vi.fn()}
    />,
  );

  const localButton = screen.getByRole("button", { name: /Local app/ });
  await userEvent.click(localButton);
  expect(onOpenGroup).toHaveBeenCalledTimes(1);
  expect(onOpenGroup.mock.calls[0]?.[0].group.displayName).toBe("Local app");
  expect(onOpenGroup.mock.calls[0]?.[1]).toBe(false);

  clickWithModifiers(await localButton.element(), { shiftKey: true });
  expect(onOpenGroup).toHaveBeenCalledTimes(2);
  expect(onOpenGroup.mock.calls[1]?.[1]).toBe(true);
});

it("renders the unseen-completion dot and shows task counts in tooltips", async () => {
  const entries = makeEntries();
  const summary: ProjectRailActivitySummary = {
    level: "attention",
    counts: { attention: 1, working: 2, done: 1 },
  };
  await using screen = await render(
    <SharedTooltipProvider>
      <ProjectRail
        entries={entries}
        activityByProjectKey={
          new Map([
            [entries[0]!.key, summary],
            [entries[1]!.key, { level: "done", counts: { attention: 0, working: 0, done: 1 } }],
          ])
        }
        selectionByProjectKey={new Map()}
        allProjectsSelected
        onOpenAllProjects={vi.fn()}
        onOpenGroup={vi.fn()}
        onGroupContextMenu={vi.fn()}
        onAddProject={vi.fn()}
      />
    </SharedTooltipProvider>,
  );
  const localButton = await screen
    .getByRole("button", { name: "Local app · This Mac · 1 waiting, 2 working, 1 done" })
    .element();
  await expect.element(localButton.querySelector<HTMLElement>(".bg-warning")).toBeInTheDocument();
  const remoteButton = await screen
    .getByRole("button", { name: "Remote app · Build box · 1 done" })
    .element();
  await expect.element(remoteButton.querySelector<HTMLElement>(".bg-success")).toBeInTheDocument();
});

it("collapses and expands a machine on left-click with count badge and full-priority rollup", async () => {
  const entries = makeEntries({
    additionalProjects: [makeProject(localEnvironmentId, "tools", "Tools")],
  });
  await using screen = await render(
    <ProjectRail
      entries={entries}
      activityByProjectKey={
        new Map([
          [entries[0]!.key, { level: "working", counts: { attention: 0, working: 2, done: 0 } }],
          [entries[1]!.key, { level: "done", counts: { attention: 0, working: 0, done: 1 } }],
        ])
      }
      selectionByProjectKey={buildProjectRailSelection({
        selectedProjectKeys: [entries[0]!.key],
        entries,
      })}
      allProjectsSelected={false}
      onOpenAllProjects={vi.fn()}
      onOpenGroup={vi.fn()}
      onGroupContextMenu={vi.fn()}
      onAddProject={vi.fn()}
    />,
  );

  const machineButton = screen.getByRole("button", { name: "All projects on This Mac" });
  await expect.element(screen.getByRole("button", { name: /Local app/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Tools/ })).toBeVisible();
  await expect.element(machineButton).toHaveAttribute("aria-expanded", "true");

  // Left-click collapses this machine's projects while keeping other machines expanded.
  await userEvent.click(machineButton);
  await expect.element(machineButton).toHaveAttribute("aria-expanded", "false");
  await expect.element(machineButton).toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByRole("button", { name: /Local app/ })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /Tools/ })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /Remote app/ })).toBeVisible();

  const machineEl = await machineButton.element();
  expect(
    machineEl.querySelector<HTMLElement>('[data-slot="project-rail-collapsed-count"]')?.textContent,
  ).toBe("2");
  // Working dot (blue) rolls up onto the collapsed machine icon even without attention threads.
  await expect.element(machineEl.querySelector<HTMLElement>(".bg-info")).toBeInTheDocument();

  // Left-click again expands the machine's projects back.
  await userEvent.click(machineButton);
  await expect.element(machineButton).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("button", { name: /Local app/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Tools/ })).toBeVisible();
});

it("disables icons whose machine is offline and keeps the all-projects entry", async () => {
  const entries = makeEntries({ onlineEnvironmentIds: new Set([localEnvironmentId]) });
  const onOpenGroup = vi.fn();
  const onOpenAllProjects = vi.fn();
  await using screen = await render(
    <ProjectRail
      entries={entries}
      activityByProjectKey={new Map()}
      selectionByProjectKey={buildProjectRailSelection({
        selectedProjectKeys: entries.map((entry) => entry.group.projectKey),
        entries,
      })}
      allProjectsSelected={false}
      onOpenAllProjects={onOpenAllProjects}
      onOpenGroup={onOpenGroup}
      onGroupContextMenu={vi.fn()}
      onAddProject={vi.fn()}
    />,
  );

  await expect.element(screen.getByRole("button", { name: /Remote app.*offline/ })).toBeDisabled();
  // Multi-selected projects show pressed; the all-projects entry exits multi-select.
  await expect(screen.getByRole("button", { name: "Local app · This Mac" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await userEvent.click(screen.getByRole("button", { name: "All projects" }));
  expect(onOpenAllProjects).toHaveBeenCalledTimes(1);
  expect(onOpenGroup).not.toHaveBeenCalled();
  openMachineMenu(
    await screen.getByRole("button", { name: "All projects on Build box" }).element(),
  );
  const visibility = screen.getByRole("checkbox", { name: "Show Remote app in project rail" });
  await expect.element(visibility).toBeEnabled();
  await userEvent.click(visibility);
  await expect.element(visibility).not.toBeChecked();
});

it("edits multiple visibility checkboxes via right-click popover and shows row activity dots", async () => {
  const entries = makeEntries({
    additionalProjects: [
      makeProject(localEnvironmentId, "tools", "Tools"),
      makeProject(localEnvironmentId, "docs", "Docs"),
    ],
  });
  const onOpenGroup = vi.fn();
  await using screen = await render(
    <ProjectRail
      entries={entries}
      activityByProjectKey={
        new Map([
          [entries[0]!.key, { level: "done", counts: { attention: 0, working: 0, done: 1 } }],
        ])
      }
      selectionByProjectKey={buildProjectRailSelection({
        selectedProjectKeys: entries.map((entry) => entry.group.projectKey),
        entries,
      })}
      allProjectsSelected={false}
      onOpenAllProjects={vi.fn()}
      onOpenGroup={onOpenGroup}
      onGroupContextMenu={vi.fn()}
      onAddProject={vi.fn()}
    />,
  );
  const machineButton = screen.getByRole("button", { name: "All projects on This Mac" });
  openMachineMenu(await machineButton.element());
  const allProjects = screen.getByRole("checkbox", { name: "Show all projects on This Mac" });
  await expect.element(allProjects).toBeChecked();
  // Row inside popover displays live activity dot.
  await expect
    .element(
      document
        .querySelector('[data-slot="popover-popup"]')
        ?.querySelector<HTMLElement>(".bg-success") ?? null,
    )
    .toBeInTheDocument();

  await userEvent.fill(
    screen.getByRole("textbox", { name: "Search projects on This Mac" }),
    "Tools",
  );
  await userEvent.click(allProjects);
  await expect
    .element(screen.getByRole("checkbox", { name: "Show Tools in project rail" }))
    .not.toBeChecked();
  await expect.element(allProjects).not.toBeChecked();
  await expect
    .element(screen.getByRole("button", { name: "Remote app · Build box", exact: true }))
    .toBeVisible();
  await userEvent.fill(screen.getByRole("textbox", { name: "Search projects on This Mac" }), "");
  await expect
    .element(screen.getByRole("checkbox", { name: "Show Local app in project rail" }))
    .not.toBeChecked();
  await expect
    .element(screen.getByRole("checkbox", { name: "Show Docs in project rail" }))
    .not.toBeChecked();
  // With 0 visible projects, hidden done dot still rolls up onto the machine icon.
  await expect
    .element((await machineButton.element()).querySelector<HTMLElement>(".bg-success"))
    .toBeInTheDocument();
  // Closing and left-clicking when 0 projects are visible opens the popover directly.
  await userEvent.click(screen.getByRole("button", { name: "Close project list", exact: true }));
  await userEvent.click(machineButton);
  await expect
    .element(screen.getByRole("textbox", { name: "Search projects on This Mac" }))
    .toBeVisible();

  await userEvent.fill(
    screen.getByRole("textbox", { name: "Search projects on This Mac" }),
    "Tools",
  );
  await userEvent.click(allProjects);
  await expect
    .element(screen.getByRole("checkbox", { name: "Show Tools in project rail" }))
    .toBeChecked();
  await expect.element(allProjects).toBeChecked();
  await userEvent.fill(screen.getByRole("textbox", { name: "Search projects on This Mac" }), "");
  await userEvent.click(screen.getByRole("checkbox", { name: "Show Local app in project rail" }));
  await expect.element(allProjects).toHaveAttribute("aria-checked", "mixed");
  await userEvent.click(allProjects);
  await expect.element(allProjects).toBeChecked();
  await userEvent.keyboard("{Escape}");
  expect(onOpenGroup).not.toHaveBeenCalled();
});

it("reorders visible projects within one machine via drag and drop", async () => {
  const entries = makeEntries({
    additionalProjects: [makeProject(localEnvironmentId, "tools", "Tools")],
  });
  const onReorderMachineProjects = vi.fn();
  await using screen = await render(
    <ProjectRail
      entries={entries}
      activityByProjectKey={new Map()}
      selectionByProjectKey={new Map()}
      allProjectsSelected
      onOpenAllProjects={vi.fn()}
      onOpenGroup={vi.fn()}
      onGroupContextMenu={vi.fn()}
      onReorderMachineProjects={onReorderMachineProjects}
      onAddProject={vi.fn()}
    />,
  );

  const localButton = await screen.getByRole("button", { name: "Local app · This Mac" }).element();
  const toolsButton = await screen.getByRole("button", { name: "Tools · This Mac" }).element();
  const dataTransfer = new DataTransfer();
  const targetRect = localButton.getBoundingClientRect();

  toolsButton.dispatchEvent(
    new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }),
  );
  localButton.dispatchEvent(
    new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      dataTransfer,
      clientY: targetRect.top + 2,
    }),
  );
  localButton.dispatchEvent(
    new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer,
      clientY: targetRect.top + 2,
    }),
  );
  toolsButton.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true }));

  expect(onReorderMachineProjects).toHaveBeenCalledTimes(1);
  expect(onReorderMachineProjects).toHaveBeenCalledWith(localEnvironmentId, [
    entries[1]!.group.projectKey,
    entries[0]!.group.projectKey,
  ]);
});

it("opens the project context menu on right-click", async () => {
  const entries = makeEntries();
  const onGroupContextMenu = vi.fn();
  await using screen = await render(
    <ProjectRail
      entries={entries}
      activityByProjectKey={new Map()}
      selectionByProjectKey={new Map()}
      allProjectsSelected
      onOpenAllProjects={vi.fn()}
      onOpenGroup={vi.fn()}
      onGroupContextMenu={onGroupContextMenu}
      onAddProject={vi.fn()}
    />,
  );

  const button = await screen.getByRole("button", { name: /Remote app/ }).element();
  button.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 120 }),
  );
  expect(onGroupContextMenu).toHaveBeenCalledTimes(1);
  expect(onGroupContextMenu.mock.calls[0]?.[0].group.displayName).toBe("Remote app");
  expect(onGroupContextMenu.mock.calls[0]?.[1]).toEqual({ x: 40, y: 120 });
});

it("shows offline tooltips and suppresses machine tooltip while the popover is open inside SharedTooltipProvider", async () => {
  const entries = makeEntries({ onlineEnvironmentIds: new Set([localEnvironmentId]) });
  await using screen = await render(
    <SharedTooltipProvider>
      <ProjectRail
        entries={entries}
        activityByProjectKey={new Map()}
        selectionByProjectKey={new Map()}
        allProjectsSelected
        onOpenAllProjects={vi.fn()}
        onOpenGroup={vi.fn()}
        onGroupContextMenu={vi.fn()}
        onAddProject={vi.fn()}
      />
    </SharedTooltipProvider>,
  );

  const offlineButton = screen.getByRole("button", { name: "Remote app · Build box · offline" });
  await expect.element(offlineButton).toBeDisabled();
  await userEvent.hover(offlineButton, { force: true });
  await expect
    .poll(() => document.querySelector('[data-slot="tooltip-popup"]')?.textContent ?? null, {
      timeout: 2_000,
    })
    .toBe("Remote app · Build box · offline");

  const machineButton = screen.getByRole("button", { name: "All projects on This Mac" });
  await userEvent.hover(machineButton);
  await expect
    .poll(() => document.querySelector('[data-slot="tooltip-popup"]')?.textContent ?? null, {
      timeout: 2_000,
    })
    .toContain("This Mac");
  openMachineMenu(await machineButton.element());
  await expect
    .element(screen.getByRole("textbox", { name: "Search projects on This Mac" }))
    .toBeVisible();
  await expect.poll(() => document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  await userEvent.hover(machineButton);
  expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
});

it("closes an open visibility popover when clicking its machine button without collapsing or reopening", async () => {
  const entries = makeEntries({
    additionalProjects: [makeProject(localEnvironmentId, "tools", "Tools")],
  });
  await using screen = await render(
    <ProjectRail
      entries={entries}
      activityByProjectKey={new Map()}
      selectionByProjectKey={new Map()}
      allProjectsSelected
      onOpenAllProjects={vi.fn()}
      onOpenGroup={vi.fn()}
      onGroupContextMenu={vi.fn()}
      onAddProject={vi.fn()}
    />,
  );

  const machineButton = screen.getByRole("button", { name: "All projects on This Mac" });
  openMachineMenu(await machineButton.element());
  await expect
    .element(screen.getByRole("textbox", { name: "Search projects on This Mac" }))
    .toBeVisible();

  // Clicking the machine button closes the popover and keeps projects expanded.
  await userEvent.click(machineButton);
  await expect
    .element(screen.getByRole("textbox", { name: "Search projects on This Mac" }))
    .not.toBeInTheDocument();
  await expect.element(machineButton).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("button", { name: /Local app/ })).toBeVisible();

  // Popover footer collapse/expand button also toggles collapse state.
  openMachineMenu(await machineButton.element());
  await userEvent.click(screen.getByRole("button", { name: "Collapse in rail" }));
  await expect.element(machineButton).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(screen.getByRole("button", { name: "Expand in rail" }));
  await expect.element(machineButton).toHaveAttribute("aria-expanded", "true");

  // Hide all projects so visibleEntries.length === 0, then verify clicking machine button toggles closed cleanly.
  await userEvent.click(screen.getByRole("checkbox", { name: "Show all projects on This Mac" }));
  await userEvent.click(machineButton);
  await expect
    .element(screen.getByRole("textbox", { name: "Search projects on This Mac" }))
    .not.toBeInTheDocument();
});

it("clears drop indicators on dragleave and suppresses cross-machine and hidden-only no-op drops", async () => {
  const entries = makeEntries({
    additionalProjects: [
      makeProject(localEnvironmentId, "hidden-mid", "Hidden mid"),
      makeProject(localEnvironmentId, "tools", "Tools"),
    ],
  });
  const onReorderMachineProjects = vi.fn();
  const visible = new Set(
    entries.filter((entry) => entry.group.displayName !== "Hidden mid").map((entry) => entry.key),
  );
  await using screen = await render(
    <ProjectRailView
      entries={entries}
      visibleProjectKeys={visible}
      activityByProjectKey={new Map()}
      selectionByProjectKey={new Map()}
      allProjectsSelected
      onOpenAllProjects={vi.fn()}
      onOpenGroup={vi.fn()}
      onGroupContextMenu={vi.fn()}
      onVisibilityChange={vi.fn()}
      onReorderMachineProjects={onReorderMachineProjects}
      onAddProject={vi.fn()}
    />,
  );

  const localButton = await screen.getByRole("button", { name: "Local app · This Mac" }).element();
  const toolsButton = await screen.getByRole("button", { name: "Tools · This Mac" }).element();
  const remoteButton = await screen
    .getByRole("button", { name: "Remote app · Build box" })
    .element();
  const localGroup = localButton.closest('[role="group"]')!;
  const dataTransfer = new DataTransfer();

  // Dragging Local app over the top half of Tools is a visual no-op despite Hidden mid sitting between them.
  const toolsRect = toolsButton.getBoundingClientRect();
  localButton.dispatchEvent(
    new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }),
  );
  toolsButton.dispatchEvent(
    new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      dataTransfer,
      clientY: toolsRect.top + 2,
    }),
  );
  expect(document.querySelector('[data-slot="project-rail-drop-indicator"]')).toBeNull();
  toolsButton.dispatchEvent(
    new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer,
      clientY: toolsRect.top + 2,
    }),
  );
  expect(onReorderMachineProjects).not.toHaveBeenCalled();

  // Dragging Local app over the bottom half of Tools shows the indicator, and dragleave clears it.
  localButton.dispatchEvent(
    new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }),
  );
  toolsButton.dispatchEvent(
    new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      dataTransfer,
      clientY: toolsRect.bottom - 2,
    }),
  );
  await expect
    .poll(() => document.querySelector('[data-slot="project-rail-drop-indicator"]'))
    .not.toBeNull();
  localGroup.dispatchEvent(
    new DragEvent("dragleave", { bubbles: true, cancelable: true, relatedTarget: remoteButton }),
  );
  await expect
    .poll(() => document.querySelector('[data-slot="project-rail-drop-indicator"]'))
    .toBeNull();

  // Dropping onto another machine never triggers a cross-machine reorder.
  const remoteRect = remoteButton.getBoundingClientRect();
  remoteButton.dispatchEvent(
    new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer,
      clientY: remoteRect.top + 2,
    }),
  );
  localButton.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true }));
  expect(onReorderMachineProjects).not.toHaveBeenCalled();
});
