import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  openIssue: vi.fn(),
  navigate:
    vi.fn<
      (options: {
        from?: string;
        to: string;
        search:
          | Record<string, unknown>
          | ((previous: Record<string, unknown>) => Record<string, unknown>);
      }) => void
    >(),
  readIssueListPreferences: vi.fn(() => ({ state: "open" })),
  pathname: "/",
}));
const environmentId = EnvironmentId.make("env");

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  useRouter: () => ({ state: { location: { pathname: state.pathname } } }),
}));
vi.mock("../components/issue/issueListPreferences", () => ({
  readIssueListPreferences: () => state.readIssueListPreferences(),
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

const { ISSUES_PANEL_REF } = await import("../rightPanelStore");
const { useOpenIssueLink } = await import("./openIssueLink");

const url = "https://github.com/owner/repo/issues/1";
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

function setup() {
  state.openIssue.mockReset();
  state.navigate.mockReset();
  state.readIssueListPreferences.mockClear();
  state.pathname = "/";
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

  it("keeps active Issues page filters under hash history when window.location.pathname is /index.html", () => {
    setup();
    state.pathname = "/issues";
    vi.stubGlobal("window", { location: { pathname: "/index.html" } });
    try {
      const event = click();
      expect(useOpenIssueLink(undefined, ISSUES_PANEL_REF)(event, url, environmentId)).toBe(true);
      expect(state.readIssueListPreferences).not.toHaveBeenCalled();
      expect(state.navigate).toHaveBeenCalledWith({
        from: "/issues",
        to: "/issues",
        search: expect.any(Function),
      });
      const search = state.navigate.mock.calls[0]?.[0]?.search;
      expect(typeof search).toBe("function");
      if (typeof search === "function") {
        expect(search({ state: "closed", query: "bug" })).toEqual({
          state: "closed",
          query: "bug",
          selectedEnvironmentId: environmentId,
          selectedProjectId: ProjectId.make("project"),
          selectedHost: "github.com",
          tracker: "github",
          scope: "owner/repo",
          key: "1",
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
