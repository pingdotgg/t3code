import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("env");
const defaultProject = {
  id: ProjectId.make("project"),
  environmentId,
  repositoryIdentity: {
    canonicalKey: "github.com/owner/repo",
    provider: SourceControlProviderKind.make("github"),
    displayName: "owner/repo",
    owner: "owner",
    name: "repo",
  },
};

const state = vi.hoisted(() => ({
  openIssue: vi.fn(),
  navigate: vi.fn(),
  projects: undefined as ReadonlyArray<typeof defaultProject> | undefined,
  threadProjects: new Map<string, ProjectId>(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => state.navigate }));
vi.mock("../components/issue/issueListPreferences", () => ({
  readIssueListPreferences: () => ({}),
}));
vi.mock("../rightPanelStore", () => ({
  ISSUES_PANEL_REF: { environmentId: "issues", threadId: "issues" },
  PULL_REQUESTS_PANEL_REF: { environmentId: "pulls", threadId: "pulls" },
  useRightPanelStore: { getState: () => ({ openIssue: state.openIssue }) },
}));
vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: () => new Map([[environmentId, { environment: { capabilities: { issues: true } } }]]),
  },
}));
vi.mock("../state/server", () => ({
  environmentServerConfigsAtom: {},
}));
vi.mock("../state/entities", () => ({
  readProjects: () => state.projects ?? [defaultProject],
  readThreadShell: (ref: { threadId: ThreadId }) => {
    const projectId = state.threadProjects.get(ref.threadId);
    return projectId === undefined ? null : { projectId };
  },
}));

const { ISSUES_PANEL_REF } = await import("../rightPanelStore");
const { useOpenIssueLink } = await import("./openIssueLink");

const url = "https://github.com/owner/repo/issues/1";
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

function setup() {
  state.openIssue.mockReset();
  state.navigate.mockReset();
  state.projects = undefined;
  state.threadProjects.clear();
}

function projectForRepo(id: string) {
  return {
    ...defaultProject,
    id: ProjectId.make(id),
  };
}

function click(modifiers: { altKey?: boolean; shiftKey?: boolean } = {}) {
  return {
    metaKey: false,
    ctrlKey: false,
    ...modifiers,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}

describe("useOpenIssueLink", () => {
  it("opens a plain click on a bound repository's issue beside the thread", () => {
    setup();
    const event = click();
    expect(useOpenIssueLink(threadRef)(event, url)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(state.openIssue).toHaveBeenCalledWith(
      threadRef,
      expect.objectContaining({ tracker: "github", scope: "owner/repo", key: "1" }),
    );
  });

  it("prefers the thread's or panel's project when multiple projects share a repository", () => {
    setup();
    const projectA = projectForRepo("project-a");
    const projectB = projectForRepo("project-b");
    state.projects = [projectA, projectB];
    state.threadProjects.set(threadRef.threadId, projectB.id);

    expect(useOpenIssueLink(threadRef)(click(), url)).toBe(true);
    expect(state.openIssue).toHaveBeenLastCalledWith(
      threadRef,
      expect.objectContaining({ projectId: projectB.id, scope: "owner/repo", key: "1" }),
    );

    state.threadProjects.set(threadRef.threadId, projectA.id);
    expect(useOpenIssueLink(threadRef, threadRef, projectB.id)(click(), url)).toBe(true);
    expect(state.openIssue).toHaveBeenLastCalledWith(
      threadRef,
      expect.objectContaining({ projectId: projectB.id }),
    );

    vi.stubGlobal("window", { location: { pathname: "/threads/1" } });
    try {
      expect(
        useOpenIssueLink(undefined, ISSUES_PANEL_REF, projectB.id)(click(), url, environmentId),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(state.openIssue).toHaveBeenLastCalledWith(
      ISSUES_PANEL_REF,
      expect.objectContaining({ environmentId, projectId: projectB.id }),
    );
  });
});
