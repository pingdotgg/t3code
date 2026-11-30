import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import "../index.css";
import { ensureClientSettingsHydrated } from "../hooks/useSettings";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import {
  useAllEnvironmentShellsBootstrapped,
  useDelegatedUnderParent,
  useQuietThreadShells,
} from "../state/entities";
import { makeThreadFixture } from "../test-fixtures";
import type { Project } from "../types";
import { ProjectDashboard } from "./ProjectDashboard";
import { useSettingsProjectGroups } from "./settings/useSettingsProjectGroups";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("./settings/useSettingsProjectGroups", { spy: true });

const environmentId = EnvironmentId.make("dashboard-env");

function setupDashboard() {
  const project: Project = {
    id: ProjectId.make("dashboard-project"),
    environmentId,
    title: "Dashboard project",
    workspaceRoot: "/workspace/dashboard",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
  };
  const [group] = buildSidebarProjectSnapshots({
    projects: [project],
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: environmentId,
    resolveEnvironmentLabel: () => "Desk",
  });
  vi.mocked(useSettingsProjectGroups).mockReturnValue([group!]);
  vi.mocked(useAllEnvironmentShellsBootstrapped).mockReturnValue(true);
  vi.mocked(useDelegatedUnderParent).mockReturnValue(new Set());
  return { project, group: group! };
}

function runningRuntime() {
  return {
    status: "running" as const,
    activeRunId: RunId.make("dashboard-run"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
}

it("groups project threads into attention, progress, and recent sections", async () => {
  await ensureClientSettingsHydrated();
  const { project, group } = setupDashboard();
  const approval = makeThreadFixture({
    environmentId,
    id: ThreadId.make("dashboard-approval"),
    projectId: project.id,
    title: "Needs approval",
    hasPendingApprovals: true,
  });
  const working = makeThreadFixture({
    environmentId,
    id: ThreadId.make("dashboard-working"),
    projectId: project.id,
    title: "Working thread",
    runtime: runningRuntime(),
  });
  const recent = makeThreadFixture({
    environmentId,
    id: ThreadId.make("dashboard-recent"),
    projectId: project.id,
    title: "Old thread",
    runtime: null,
  });
  vi.mocked(useQuietThreadShells).mockReturnValue([approval, working, recent]);

  await using screen = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );

  screen.getByText("Needs attention");
  screen.getByText("In progress");
  screen.getByText("Recent threads");
  screen.getByText("Needs approval");
  screen.getByText("Approval needed");
  screen.getByText("Working thread");
  screen.getByText("Working");
  screen.getByText("Old thread");
  const row = screen.container.querySelector(`a[href$="${environmentId}/dashboard-approval"]`);
  expect(row?.textContent).toContain("Needs approval");
});

it("shows empty states when the project has no visible threads", async () => {
  await ensureClientSettingsHydrated();
  const { group } = setupDashboard();
  vi.mocked(useQuietThreadShells).mockReturnValue([]);

  await using screen = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );

  screen.getByText("No threads need your attention.");
  screen.getByText("No agents are working in this project.");
  screen.getByText("No recent threads to review.");
});

it("reports a project that is no longer available", async () => {
  await ensureClientSettingsHydrated();
  setupDashboard();
  vi.mocked(useQuietThreadShells).mockReturnValue([]);

  await using screen = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey="missing-project" />
    </SidebarProvider>,
    { router: "/project-overview/missing-project" },
  );

  screen.getByText("This project is no longer available.");
});
