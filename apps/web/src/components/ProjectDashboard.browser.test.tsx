import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  type DeploymentListEntry,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import "../index.css";
import { ensureClientSettingsHydrated } from "../hooks/useSettings";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { type MergedDeploymentListView, useDeploymentList } from "../state/deployments";
import {
  useAllEnvironmentShellsBootstrapped,
  useDelegatedUnderParent,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { type MergedPullRequestListView, usePullRequestList } from "../state/pullRequests";
import { makeThreadFixture } from "../test-fixtures";
import type { Project } from "../types";
import { ProjectDashboard } from "./ProjectDashboard";
import type { EnvironmentPullRequestEntry } from "./pullRequest/pullRequestList.logic";
import { useSettingsProjectGroups } from "./settings/useSettingsProjectGroups";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/deployments", { spy: true });
vi.mock("../state/pullRequests", { spy: true });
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
  vi.mocked(useServerConfigs).mockReturnValue(serverConfigs(true));
  vi.mocked(usePullRequestList).mockReturnValue(pullRequestView({}));
  vi.mocked(useDeploymentList).mockReturnValue(deploymentView({}));
  return { project, group: group! };
}

function serverConfigs(deployments: boolean) {
  return new Map([[environmentId, { environment: { capabilities: { deployments } } }]]) as never;
}

type DeploymentListView = MergedDeploymentListView;

function deploymentView(overrides: Partial<DeploymentListView>): DeploymentListView {
  return {
    answers: [],
    error: null,
    isPending: false,
    refresh: () => {},
    retry: () => {},
    ...overrides,
  };
}

function deploymentEntry(overrides: Partial<DeploymentListEntry> & { id: string }) {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    repository: "acme/dashboard",
    environment: "production",
    state: "success",
    sha: "0123456789abcdef0123456789abcdef01234567",
    url: `https://example.com/${overrides.id}`,
    creator: null,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    projectId: "dashboard-project",
    projectTitle: "Dashboard project",
    ...overrides,
  } as DeploymentListEntry;
}

function deploymentListData(entries: ReadonlyArray<DeploymentListEntry>) {
  return [
    [
      environmentId,
      {
        providers: [],
        entries,
        errors: [],
        truncated: false,
        nextCursors: {},
      },
    ],
  ] as DeploymentListView["answers"];
}

function pullRequestView(overrides: Partial<MergedPullRequestListView>): MergedPullRequestListView {
  return {
    data: null,
    error: null,
    isPending: false,
    observations: [],
    refresh: () => {},
    retry: () => {},
    ...overrides,
  };
}

function pullRequestEntry(
  overrides: Partial<EnvironmentPullRequestEntry> & { number: number },
): EnvironmentPullRequestEntry {
  return {
    environmentId,
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: "dashboard-project",
    projectTitle: "Dashboard project",
    repository: "acme/dashboard",
    title: "Add the dashboard",
    url: `https://github.com/acme/dashboard/pull/${overrides.number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `feat/branch-${overrides.number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 10,
    deletions: 2,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    viewerReviewRequested: false,
    labels: [],
    ...overrides,
  } as EnvironmentPullRequestEntry;
}

function pullRequestListData(entries: ReadonlyArray<EnvironmentPullRequestEntry>) {
  return {
    viewers: {},
    providers: [],
    entries,
    errors: [],
    truncated: false,
    nextCursors: {},
    truncatedEnvironments: [],
  };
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

it("lists open pull requests with their check state", async () => {
  await ensureClientSettingsHydrated();
  const { group } = setupDashboard();
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(usePullRequestList).mockReturnValue(
    pullRequestView({
      data: pullRequestListData([
        pullRequestEntry({ number: 12, checksState: "failing" }),
        pullRequestEntry({ number: 13, checksState: "passing", title: "Polish the empty states" }),
      ]),
    }),
  );

  await using screen = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );

  screen.getByText("Open pull requests");
  screen.getByText("#12 Add the dashboard");
  screen.getByText("#13 Polish the empty states");
  screen.getByRole("button", { name: /Checks:/ });
  const row = screen.container.querySelector('a[href="https://github.com/acme/dashboard/pull/12"]');
  expect(row?.textContent).toContain("acme/dashboard");
});

it("shows pull requests loading and empty states", async () => {
  await ensureClientSettingsHydrated();
  const { group } = setupDashboard();
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(usePullRequestList).mockReturnValue(pullRequestView({ isPending: true }));

  await using loading = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );
  loading.getByText("Loading pull requests…");

  vi.mocked(usePullRequestList).mockReturnValue(pullRequestView({ data: pullRequestListData([]) }));
  await using empty = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );
  empty.getByText("No open pull requests.");
});

it("retries pull requests after a load failure", async () => {
  await ensureClientSettingsHydrated();
  const { group } = setupDashboard();
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  const retry = vi.fn();
  vi.mocked(usePullRequestList).mockReturnValue(
    pullRequestView({ error: { message: "offline" } as never, retry }),
  );

  await using screen = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );

  screen.getByText("Couldn't load pull requests.");
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(retry).toHaveBeenCalledTimes(1);
});

it("lists recent deployments with their state", async () => {
  await ensureClientSettingsHydrated();
  const { group } = setupDashboard();
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useDeploymentList).mockReturnValue(
    deploymentView({
      answers: deploymentListData([
        deploymentEntry({ id: "one", environment: "production", state: "success", ref: "main" }),
        deploymentEntry({ id: "two", environment: "staging", state: "failure" }),
      ]),
    }),
  );

  await using screen = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );

  screen.getByText("Recent deployments");
  screen.getByText("production");
  screen.getByText("staging");
  screen.getByText("Successful");
  screen.getByText("Failed");
  const row = screen.container.querySelector('a[href="https://example.com/one"]');
  expect(row?.textContent).toContain("acme/dashboard");
  expect(row?.textContent).toContain("main");
});

it("shows deployments loading and empty states", async () => {
  await ensureClientSettingsHydrated();
  const { group } = setupDashboard();
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useDeploymentList).mockReturnValue(deploymentView({ isPending: true }));

  await using loading = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );
  loading.getByText("Loading deployments…");

  vi.mocked(useDeploymentList).mockReturnValue(deploymentView({ answers: deploymentListData([]) }));
  await using empty = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );
  empty.getByText("No recent deployments.");
});

it("retries deployments after a load failure", async () => {
  await ensureClientSettingsHydrated();
  const { group } = setupDashboard();
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  const retry = vi.fn();
  vi.mocked(useDeploymentList).mockReturnValue(deploymentView({ error: "offline", retry }));

  await using screen = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );

  screen.getByText("Couldn't load deployments.");
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(retry).toHaveBeenCalledTimes(1);
});

it("hides deployments where the server answers no listing", async () => {
  await ensureClientSettingsHydrated();
  const { group } = setupDashboard();
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useServerConfigs).mockReturnValue(serverConfigs(false));

  await using screen = await render(
    <SidebarProvider>
      <ProjectDashboard projectKey={group.projectKey} />
    </SidebarProvider>,
    { router: `/project-overview/${group.projectKey}` },
  );

  expect(screen.container.textContent).not.toContain("Recent deployments");
});
