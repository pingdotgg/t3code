import { EnvironmentId, IssueTrackerKind, ProjectId, ThreadId } from "@t3tools/contracts";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { describe, expect, it, vi } from "vite-plus/test";

import type { DetailRoutes } from "../../routes.ts";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  executeAtomQuery: vi.fn(),
  openURL: vi.fn(),
  tryOpenThreadPullRequest: vi.fn(),
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: mocks.executeAtomQuery,
  isAtomCommandInterrupted: () => false,
}));
vi.mock("../../platform/native.ts", () => ({ t3Platform: () => ({ openURL: mocks.openURL }) }));
vi.mock("../../state/forge.ts", () => ({ pullRequests: { preview: () => "pullRequestPreview" } }));
vi.mock("../../state/registry.ts", () => ({ appAtomRegistry: { get: mocks.get } }));
vi.mock("../../state/server.ts", () => ({
  serverEnvironment: { configValueAtom: () => "config" },
}));
vi.mock("../../state/sourceControl.ts", () => ({
  issueTrackerEnvironment: { connections: () => "trackers" },
}));
vi.mock("../../state/threads.ts", () => ({
  environmentProjects: { projectsAtom: "projects" },
  environmentThreadDetails: { threadAtom: () => "detail" },
  environmentThreadShells: { threadShellAtom: () => "shell" },
}));
vi.mock("./git/threadGit.ts", () => ({
  tryOpenThreadPullRequest: mocks.tryOpenThreadPullRequest,
}));

const { openThreadWebLink } = await import("./openThreadWebLink.ts");

const environmentId = EnvironmentId.make("local");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
const scratchId = ProjectId.make("no-project");
const jira = IssueTrackerKind.make("jira");
const jiraUrl = "https://demo.atlassian.net/browse/DEMO-42";
const gitProject = {
  id: ProjectId.make("repo-project"),
  environmentId,
  repositoryIdentity: {
    provider: "github",
    canonicalKey: "github.com/demo/notes",
    owner: "demo",
    name: "notes",
    displayName: "demo/notes",
  },
};

function setup() {
  mocks.tryOpenThreadPullRequest.mockReset().mockReturnValue(false);
  mocks.openURL.mockReset().mockResolvedValue(true);
  mocks.executeAtomQuery.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      trackers: [{ tracker: jira, account: "demo", workspace: "demo.atlassian.net" }],
      bindings: {},
    },
  });
  const atoms = {
    config: { environment: { capabilities: { issues: true } } },
    shell: { projectId: scratchId },
    projects: [
      { id: scratchId, environmentId, repositoryIdentity: null },
      {
        ...gitProject,
        id: ProjectId.make("remote-repo"),
        environmentId: EnvironmentId.make("remote"),
      },
      gitProject,
    ],
  } as const;
  mocks.get.mockReset().mockImplementation((atom: keyof typeof atoms) => atoms[atom]);
  const push = vi.fn();
  const navigation = { push } as unknown as StackNavigationProp<DetailRoutes>;
  return {
    push,
    open: (url: string, isCurrent = () => true) =>
      openThreadWebLink(navigation, threadRef, url, isCurrent),
  };
}

describe("openThreadWebLink", () => {
  it("opens a Jira issue through the No project thread shell and its connected default account", async () => {
    const { open, push } = setup();
    expect(await open(jiraUrl)).toBe(true);
    expect(push).toHaveBeenCalledWith("Issue", {
      environmentId,
      projectId: scratchId,
      tracker: jira,
      host: "atlassian.net",
      scope: "DEMO",
      issueKey: "DEMO-42",
      title: "DEMO-42",
    });
    expect(mocks.openURL).not.toHaveBeenCalled();
  });

  it("returns the native browser result for a Jira link outside the connected workspace", async () => {
    const { open, push } = setup();
    mocks.openURL.mockResolvedValue(false);
    const url = "https://other.atlassian.net/browse/DEMO-42";
    expect(await open(url)).toBe(false);
    expect(mocks.openURL).toHaveBeenCalledWith(url);
    expect(push).not.toHaveBeenCalled();
  });

  it("leaves ordinary links and existing PR navigation on their existing paths", async () => {
    const { open, push } = setup();
    const pr = "https://github.com/demo/notes/pull/42";
    const page = "https://example.com/docs";
    mocks.tryOpenThreadPullRequest.mockReturnValueOnce(true);
    expect(await open(pr)).toBe(true);
    expect(mocks.openURL).not.toHaveBeenCalled();
    expect(await open(page)).toBe(true);
    expect(mocks.openURL).toHaveBeenCalledWith(page);
    expect(mocks.executeAtomQuery).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    ["PullRequest", { _tag: "Success", value: { title: "Demo change" } }],
    ["Issue", { _tag: "Failure" }],
  ])("opens a GitHub reference in %s according to its preview", async (screen, preview) => {
    const { open, push } = setup();
    mocks.executeAtomQuery.mockResolvedValue(preview);
    expect(await open("https://github.com/demo/notes/issues/42")).toBe(true);
    expect(mocks.executeAtomQuery).toHaveBeenCalledWith(
      expect.anything(),
      "pullRequestPreview",
      expect.anything(),
    );
    expect(push).toHaveBeenCalledWith(
      screen,
      expect.objectContaining({ environmentId, projectId: gitProject.id }),
    );
  });

  it("ignores a Jira lookup superseded by a newer press", async () => {
    const { open, push } = setup();
    let current = true;
    const opening = open(jiraUrl, () => current);
    current = false;
    expect(await opening).toBe(false);
    expect(push).not.toHaveBeenCalled();
    expect(mocks.openURL).not.toHaveBeenCalled();
  });
});
