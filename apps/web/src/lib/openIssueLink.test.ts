import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("env");
const projectA = {
  id: ProjectId.make("project-a"),
  environmentId,
  repositoryIdentity: {
    canonicalKey: "github.com/owner/repo",
    provider: SourceControlProviderKind.make("github"),
    displayName: "owner/repo",
    owner: "owner",
    name: "repo",
  },
};
const projectB = { ...projectA, id: ProjectId.make("project-b") };

const state = vi.hoisted(() => ({
  openIssue: vi.fn(),
  threadProjectId: undefined as ProjectId | undefined,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useRouter: () => ({ state: { location: { pathname: "/" } } }),
}));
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
  readProjects: () => [projectA, projectB],
  readThreadShell: () => ({ projectId: state.threadProjectId }),
}));

const { useOpenIssueLink } = await import("./openIssueLink");

const url = "https://github.com/owner/repo/issues/1";
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

function setup(threadProjectId: ProjectId) {
  state.openIssue.mockReset();
  state.threadProjectId = threadProjectId;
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
    setup(projectA.id);
    const event = click();
    expect(useOpenIssueLink(threadRef)(event, url)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(state.openIssue).toHaveBeenCalledWith(
      threadRef,
      expect.objectContaining({ tracker: "github", scope: "owner/repo", key: "1" }),
    );
  });

  it("prefers the panel's project, then the thread's, when projects share a repository", () => {
    setup(projectB.id);
    useOpenIssueLink(threadRef)(click(), url);
    expect(state.openIssue).toHaveBeenLastCalledWith(
      threadRef,
      expect.objectContaining({ projectId: projectB.id }),
    );

    setup(projectA.id);
    useOpenIssueLink(threadRef, threadRef, projectB.id)(click(), url);
    expect(state.openIssue).toHaveBeenLastCalledWith(
      threadRef,
      expect.objectContaining({ projectId: projectB.id }),
    );
  });
});
