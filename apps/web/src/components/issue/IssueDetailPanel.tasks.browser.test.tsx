import { EnvironmentId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  detail: null as unknown,
  children: new Map<string, unknown>(),
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => ({
    data: atom === null ? null : state.detail,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: true,
    refresh: () => undefined,
  })) as never,
}));
vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  useIssueChildren: (() => ({ byParent: state.children, isLoading: false })) as never,
}));

import { render } from "../../../test/render";
import { IssueDetailPanel } from "./IssueDetailPanel";

const OPEN = { category: "open", name: "Active" } as const;
const reference = {
  projectId: ProjectId.make("project-1"),
  tracker: IssueTrackerKind.make("azure-devops"),
  host: "dev.azure.com",
  scope: "org/proj",
  key: "10",
};
const noCapabilities = {
  create: false,
  edit: false,
  comment: false,
  labels: false,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
};
const detail = {
  ...reference,
  displayKey: "#10",
  title: "Story",
  url: "https://dev.azure.com/org/proj/_workitems/edit/10",
  author: null,
  state: OPEN,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectTitle: "Project",
  writable: false,
  capabilities: noCapabilities,
  viewerPermissions: {
    setState: false,
    comment: false,
    edit: false,
    labels: false,
    assignees: false,
  },
  states: [],
  viewer: null,
  body: "A story",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};
const task = (key: string, title: string) => ({
  key,
  displayKey: `#${key}`,
  title,
  url: `https://dev.azure.com/org/proj/_workitems/edit/${key}`,
  state: OPEN,
  assignees: [],
});

function setup(children: { tasks: ReturnType<typeof task>[]; hiddenCount: number } | null) {
  state.detail = detail;
  state.children = new Map(children ? [["10", { parentKey: "10", ...children }]] : []);
}

const renderPanel = () =>
  render(<IssueDetailPanel environmentId={EnvironmentId.make("env-1")} reference={reference} />);

describe("IssueDetailPanel tasks", () => {
  it("opened story lists its children under Tasks", async () => {
    setup({ tasks: [task("11", "Task A"), task("12", "Task B")], hiddenCount: 0 });
    await using screen = await renderPanel();
    expect(screen.container.textContent).toContain("Tasks");
    expect(screen.container.textContent).toContain("Task A");
    expect(screen.container.textContent).toContain("Task B");
  });

  it("has no Tasks section without tasks or hidden tasks", async () => {
    setup({ tasks: [], hiddenCount: 0 });
    await using screen = await renderPanel();
    expect(screen.container.textContent).toContain("A story");
    expect(screen.container.textContent).not.toContain("Tasks");
  });

  it("shows only the hidden count when no task is readable", async () => {
    setup({ tasks: [], hiddenCount: 2 });
    await using screen = await renderPanel();
    expect(screen.container.textContent).toContain("2 hidden");
  });
});
