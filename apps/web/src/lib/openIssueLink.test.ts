import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ openIssue: vi.fn(), openInApp: true }));
const environmentId = EnvironmentId.make("env");

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useRouter: () => ({ state: { location: { pathname: "/" } } }),
}));
vi.mock("../components/issue/issueListPreferences", () => ({
  readIssueListPreferences: () => ({}),
}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => ({ pullRequestLinksOpenInApp: state.openInApp }),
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
  readProjects: () => [
    {
      id: ProjectId.make("project"),
      environmentId,
      repositoryIdentity: {
        canonicalKey: "github.com/owner/repo",
        provider: SourceControlProviderKind.make("github"),
        displayName: "owner/repo",
        owner: "owner",
        name: "repo",
      },
    },
  ],
}));

const { useOpenIssueLink } = await import("./openIssueLink");

const url = "https://github.com/owner/repo/issues/1";
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

function setup() {
  state.openIssue.mockReset();
  state.openInApp = true;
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

  it("leaves the click to the caller when links should not open in the app", () => {
    setup();
    state.openInApp = false;
    const event = click();
    expect(useOpenIssueLink(threadRef)(event, url)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(state.openIssue).not.toHaveBeenCalled();
  });
});
