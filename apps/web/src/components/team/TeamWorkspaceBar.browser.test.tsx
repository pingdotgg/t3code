import { RegistryContext } from "@effect/atom-react";
import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import {
  ALL_TEAM_ROLES,
  EnvironmentId,
  ProjectId,
  TeamEnvironmentRecordId,
  TeamId,
  TeamMemberId,
  TeamViewId,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { selectSidebarWorkspace, TeamWorkspaceBar, useSidebarWorkspace } from "./TeamWorkspaceBar";

const local = EnvironmentId.make("local");
const hub = EnvironmentId.make("team-hub");
const runner = EnvironmentId.make("runner");
const teamId = TeamId.make("acme");
const memberId = TeamMemberId.make("member");
const viewId = TeamViewId.make("view");
const createdAt = "2026-01-01T00:00:00.000Z";
const timestamp = { createdAt, updatedAt: createdAt };

const personalProject = { environmentId: local, id: ProjectId.make("personal") };
const teamProject = {
  environmentId: local,
  id: ProjectId.make("team-project"),
  repositoryIdentity: {
    canonicalKey: "acme/team-project",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/team-project.git",
    },
  },
};
const remoteProject = { environmentId: runner, id: ProjectId.make("remote-project") };
const projects = [personalProject, teamProject, remoteProject];
const projectMap = new Map(
  projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
);
const threads = projects.map((project) => ({
  environmentId: project.environmentId,
  projectId: project.id,
  id: ThreadId.make(`thread:${project.id}`),
}));

const teamState: TeamEnvironmentState = {
  ...EMPTY_TEAM_ENVIRONMENT_STATE,
  team: { id: teamId, name: "Acme Corp", defaultViewId: viewId, ...timestamp },
  projectAssignmentByRepoKey: new Map([
    [
      teamProject.repositoryIdentity.canonicalKey,
      {
        projectId: teamProject.id,
        teamId,
        defaultViewId: viewId,
        assignedByMemberId: memberId,
        repoIdentityKey: teamProject.repositoryIdentity.canonicalKey,
        ...timestamp,
      },
    ],
  ]),
  environmentById: new Map([
    [
      runner,
      {
        id: TeamEnvironmentRecordId.make("runner-record"),
        teamId,
        environmentId: runner,
        name: "Runner",
        isDefault: false,
        peerLinkId: runner,
        accessRule: { roles: ALL_TEAM_ROLES, memberIds: [] },
        ...timestamp,
      },
    ],
  ]),
  attributionByThreadId: new Map([
    [
      threads[1]!.id,
      {
        threadId: threads[1]!.id,
        teamId,
        creatorMemberId: memberId,
        creatorPseudo: null,
        viewId,
        locked: false,
        lockedByMemberId: null,
        executionEnvironmentId: local,
        isLocalSynced: true,
        createdAt,
      },
    ],
  ]),
};
let teams: ReadonlyMap<EnvironmentId, TeamEnvironmentState> = new Map();
vi.mock("~/state/team", async (original) => ({
  ...(await original<typeof import("~/state/team")>()),
  useTeamStatesByEnvironment: () => teams,
}));

function SidebarFixture({ route }: { readonly route?: (typeof threads)[number] }) {
  const workspace = useSidebarWorkspace(projectMap, route);
  return (
    <>
      <TeamWorkspaceBar activeTeam={workspace.activeTeam} select={workspace.select} />
      <div data-testid="projects">
        {projects
          .filter(workspace.projectVisible)
          .map((project) => project.id)
          .join(", ")}
      </div>
      <div data-testid="threads">
        {threads
          .filter(workspace.threadVisible)
          .map((thread) => thread.id)
          .join(", ")}
      </div>
    </>
  );
}

const fixture = (route?: (typeof threads)[number]) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <SidebarFixture {...(route ? { route } : {})} />
  </RegistryContext.Provider>
);

function resetSettings() {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  selectSidebarWorkspace(null);
  return { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
}

describe("TeamWorkspaceBar", () => {
  it("keeps personal items hidden while company workspace snapshots reconnect", async () => {
    using _settings = resetSettings();
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, personalWorkspaceEnabled: false });
    teams = new Map();
    await using screen = await render(fixture());
    expect(screen.getByTestId("projects").query()?.textContent).toBe("");
    expect(screen.getByTestId("threads").query()?.textContent).toBe("");
  });

  it("hides circles for a sole company workspace and excludes personal projects and threads", async () => {
    using _settings = resetSettings();
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, personalWorkspaceEnabled: false });
    teams = new Map([[hub, teamState]]);
    await using screen = await render(fixture(threads[0]));
    expect(screen.getByRole("tablist").query()).toBeNull();
    await expect
      .element(screen.getByTestId("projects"))
      .toHaveTextContent("team-project, remote-project");
    expect(screen.getByTestId("threads").query()?.textContent).toBe(
      "thread:team-project, thread:remote-project",
    );
  });

  it("shows two company workspaces without offering me", async () => {
    using _settings = resetSettings();
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, personalWorkspaceEnabled: false });
    teams = new Map([
      [hub, teamState],
      [
        EnvironmentId.make("other"),
        { ...teamState, team: { ...teamState.team!, id: TeamId.make("other"), name: "Other" } },
      ],
    ]);
    await using screen = await render(fixture());
    await expect
      .element(screen.getByRole("tab", { name: "Acme Corp" }))
      .toHaveAttribute("aria-selected", "true");
    await expect.element(screen.getByRole("tab", { name: "Other" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "me" }).query()).toBeNull();
  });
  it("hides the tabs and preserves all sidebar entities in personal mode", async () => {
    using _settings = resetSettings();
    teams = new Map();
    await using screen = await render(fixture());
    expect(screen.getByRole("tablist").query()).toBeNull();
    await expect
      .element(screen.getByTestId("projects"))
      .toHaveTextContent("personal, team-project, remote-project");
  });

  it("scopes projects and threads to the selected workspace and follows thread navigation", async () => {
    using _settings = resetSettings();
    teams = new Map([[hub, teamState]]);
    selectSidebarWorkspace(null);
    using _reset = { [Symbol.dispose]: () => selectSidebarWorkspace(null) };
    await using screen = await render(fixture());
    const me = screen.getByRole("tab", { name: "me" });
    const team = screen.getByRole("tab", { name: "Acme Corp" });
    await expect.element(me).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("projects").query()?.textContent).toBe("personal");
    expect(screen.getByTestId("threads").query()?.textContent).toBe("thread:personal");
    await team.click();
    await expect.element(team).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("projects").query()?.textContent).toBe(
      "team-project, remote-project",
    );
    expect(screen.getByTestId("threads").query()?.textContent).toBe(
      "thread:team-project, thread:remote-project",
    );
    await screen.rerender(fixture(threads[0]));
    await expect.element(me).toHaveAttribute("aria-selected", "true");
    await screen.rerender(fixture(threads[2]));
    await expect.element(team).toHaveAttribute("aria-selected", "true");
    // The open thread stays in place while manually selecting a different workspace.
    await me.click();
    await expect.element(me).toHaveAttribute("aria-selected", "true");
  });
});
