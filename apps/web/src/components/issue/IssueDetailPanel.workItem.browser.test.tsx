import type { IssueDetail } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const OPEN = { category: "open", name: "Active" } as const;
const detail = vi.hoisted(() => ({
  tracker: "azure-devops",
  host: "dev.azure.com",
  scope: "org/proj",
  key: "10",
  displayKey: "#10",
  title: "Story",
  url: "https://dev.azure.com/org/proj/_workitems/edit/10",
  author: null,
  state: { category: "open", name: "Active" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 1,
  projectId: "project-1",
  projectTitle: "Project",
  writable: false,
  capabilities: {
    create: false,
    edit: false,
    comment: false,
    labels: false,
    assignees: false,
    reactions: false,
    templates: false,
    linkedPullRequests: false,
    events: true,
    search: false,
  },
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
  comments: [
    {
      id: "c1",
      author: { login: "julius@acme.test", name: "Julius", avatarUrl: null },
      body: "Looks good to me",
      createdAt: "2026-01-02T00:00:00.000Z",
      url: null,
    },
  ],
  commentsCursor: null,
  events: [
    {
      id: "e1",
      kind: "state-changed",
      actor: { login: "theo@acme.test", name: "Theo", avatarUrl: null },
      createdAt: "2026-01-03T00:00:00.000Z",
      detail: "Active",
      previous: "New",
    },
  ],
  linkedPullRequests: [],
  parent: undefined as unknown,
})) as unknown as IssueDetail & { parent: IssueDetail["parent"] };

const state = vi.hoisted(() => ({ children: new Map<string, unknown>() }));
const DEFAULT_EVENTS = detail.events;

vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => async () => {} }));
vi.mock(import("./IssueThreadLinks"), () => ({ IssueThreadLinks: (() => null) as never }));
vi.mock(import("~/state/issues"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const detailAtom = Atom.make(AsyncResult.success(detail));
  const allowed = Atom.make(true);
  return {
    ...actual,
    useIssueChildren: (() => ({ byParent: state.children, isLoading: false })) as never,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: (() => detailAtom) as never,
      comment: { ...actual.issueEnvironment.comment, permissionAtom: () => allowed },
    },
  };
});

import { IssueDetailPanel } from "./IssueDetailPanel";

const reference = {
  projectId: "project-1" as never,
  tracker: "azure-devops" as never,
  host: "dev.azure.com",
  scope: "org/proj",
  key: "10",
};

const task = (key: string, title: string, extra: Record<string, unknown> = {}) => ({
  key,
  displayKey: `#${key}`,
  title,
  url: `https://dev.azure.com/org/proj/_workitems/edit/${key}`,
  state: OPEN,
  assignees: [],
  ...extra,
});

function setup(
  options: {
    parent?: IssueDetail["parent"];
    tasks?: unknown[];
    acceptanceCriteria?: string;
    attachments?: IssueDetail["attachments"];
    events?: IssueDetail["events"];
    updatedBy?: IssueDetail["updatedBy"];
  } = {},
) {
  detail.parent = options.parent;
  (detail as { events: IssueDetail["events"] }).events = options.events ?? DEFAULT_EVENTS;
  (detail as { updatedBy?: IssueDetail["updatedBy"] }).updatedBy = options.updatedBy;
  (detail as { acceptanceCriteria?: string | undefined }).acceptanceCriteria =
    options.acceptanceCriteria;
  (detail as { attachments?: IssueDetail["attachments"] | undefined }).attachments =
    options.attachments;
  state.children = new Map(
    options.tasks ? [["10", { parentKey: "10", tasks: options.tasks, hiddenCount: 0 }]] : [],
  );
}

const renderPanel = (onSelectIssue = vi.fn()) =>
  render(
    <IssueDetailPanel
      environmentId={"env-1" as never}
      reference={reference}
      onSelectIssue={onSelectIssue}
    />,
  );

const button = (container: HTMLElement, label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

describe("IssueDetailPanel work item", () => {
  it("expands a task in place to its text, state and assignee, and collapses it again", async () => {
    setup({
      tasks: [
        task("11", "Task A", {
          description: "<p>Wire the <b>save</b> button.</p>",
          assignees: [{ login: "theo@acme.test", name: "Theo", avatarUrl: null }],
        }),
        task("12", "Task B", { description: "Cut short", descriptionTruncated: true }),
      ],
    });
    await using screen = await renderPanel();
    const toggle = button(screen.container, "Show details of #11");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.container.textContent).not.toContain("Wire the");

    await act(() => toggle.click());
    const expanded = button(screen.container, "Hide details of #11");
    expect(expanded.getAttribute("aria-expanded")).toBe("true");
    const region = screen.container.querySelector<HTMLElement>(
      `#${CSS.escape(expanded.getAttribute("aria-controls")!)}`,
    )!;
    expect(region.getAttribute("role")).toBe("region");
    expect(region.textContent).toContain("Wire the save button.");
    // ADO HTML is rendered, not shown as markup.
    expect(region.querySelector("b")?.textContent).toBe("save");
    expect(region.textContent).not.toContain("<p>");
    expect(region.textContent).toContain("Active");
    // An Azure DevOps login is an email; people are named by name.
    expect(region.textContent).toContain("Theo");
    expect(region.textContent).not.toContain("theo@acme.test");
    // Only the opened task is expanded.
    expect(screen.container.textContent).not.toContain("Cut short");

    await act(() => expanded.click());
    expect(button(screen.container, "Show details of #11").getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(screen.container.textContent).not.toContain("Wire the");
  });

  it("toggles a task from the keyboard and opens it from the details", async () => {
    setup({
      tasks: [task("12", "Task B", { description: "Cut short", descriptionTruncated: true })],
    });
    const onSelectIssue = vi.fn();
    await using screen = await renderPanel(onSelectIssue);
    button(screen.container, "Show details of #12").focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.container.textContent).toContain("Cut short");
    expect(screen.container.textContent).toContain("Description shortened");

    await act(() => button(screen.container, "Open #12").click());
    expect(onSelectIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "12",
        url: "https://dev.azure.com/org/proj/_workitems/edit/12",
      }),
    );

    button(screen.container, "Hide details of #12").focus();
    await userEvent.keyboard(" ");
    expect(screen.container.textContent).not.toContain("Cut short");
  });

  it("says when a task has no text", async () => {
    setup({ tasks: [task("13", "Task C")] });
    await using screen = await renderPanel();
    await act(() => button(screen.container, "Show details of #13").click());
    expect(screen.container.textContent).toContain("No description provided.");
    expect(screen.container.textContent).toContain("Unassigned");
  });

  it("links the parent, which opens beside this item", async () => {
    setup({
      parent: {
        key: "3",
        displayKey: "#3",
        title: "Composer polish",
        url: "https://dev.azure.com/org/proj/_workitems/edit/3",
        state: OPEN,
        workItemType: "Feature",
      },
    });
    const onSelectIssue = vi.fn();
    await using screen = await renderPanel(onSelectIssue);
    expect(screen.container.textContent).toContain("Parent Feature:");
    const link = screen.container.querySelector<HTMLAnchorElement>(
      'a[aria-label="Open parent #3 Composer polish"]',
    )!;
    expect(link.getAttribute("href")).toBe("https://dev.azure.com/org/proj/_workitems/edit/3");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(() => link.dispatchEvent(click));
    expect(click.defaultPrevented).toBe(true);
    expect(onSelectIssue).toHaveBeenCalledWith({
      ...reference,
      key: "3",
      url: "https://dev.azure.com/org/proj/_workitems/edit/3",
    });
  });

  it("shows acceptance criteria and attachments, pictures through the server", async () => {
    const file =
      "https://dev.azure.com/org/p/_apis/wit/attachments/00000000-0000-4000-8000-000000000a02";
    setup({
      acceptanceCriteria: "<ul><li>Focus stays in the composer</li></ul>",
      attachments: [
        { name: "Login [v2].png", url: `${file}?fileName=Login+%5Bv2%5D.png`, size: 20_480 },
        { name: "notes.txt", url: `${file.replace("8997", "1997")}?fileName=notes.txt` },
      ],
    });
    await using screen = await renderPanel();
    await expect.element(screen.getByText("Acceptance criteria")).toBeVisible();
    await expect.element(screen.getByText("Focus stays in the composer")).toBeVisible();
    await expect.element(screen.getByText("Attachments (2)")).toBeVisible();
    const link = screen.getByRole("link", { name: "Login [v2].png" });
    await expect.element(link).toBeVisible();
    expect(link.element().parentElement?.textContent).toContain("20.0 KB");
    await expect.element(screen.getByRole("link", { name: "notes.txt" })).toBeVisible();
    // The picture is asked of the server, never of Azure by the browser.
    expect(screen.container.querySelector('img[src^="https://dev.azure.com"]')).toBeNull();
  });

  it("leaves out empty criteria and attachments", async () => {
    setup();
    await using screen = await renderPanel();
    await expect.element(screen.getByText("Looks good to me")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Acceptance criteria");
    expect(screen.container.textContent).not.toContain("Attachments");
  });

  it("shows no parent line for an item without one", async () => {
    setup();
    await using screen = await renderPanel();
    expect(screen.container.textContent).not.toContain("Parent");
  });

  it("filters the activity to comments or changes, a state change shown with both ends", async () => {
    setup();
    await using screen = await renderPanel();
    const text = () => screen.container.textContent ?? "";
    expect(text()).toContain("Looks good to me");
    expect(text()).toContain("StateNew→Active");
    // Oldest first: the comment came before the state change.
    expect(text().indexOf("Looks good to me")).toBeLessThan(text().indexOf("StateNew"));

    const filter = (name: string) =>
      [
        ...screen.container.querySelectorAll<HTMLButtonElement>(
          '[aria-label="Show activity"] button',
        ),
      ].find((item) => item.textContent === name)!;
    expect(filter("All").getAttribute("aria-pressed")).toBe("true");

    await act(() => filter("Comments").click());
    expect(filter("Comments").getAttribute("aria-pressed")).toBe("true");
    expect(text()).toContain("Looks good to me");
    expect(text()).not.toContain("StateNew→Active");

    await act(() => filter("Changes").click());
    expect(text()).not.toContain("Looks good to me");
    expect(text()).toContain("StateNew→Active");
    expect(text()).toContain("Theo");
    expect(text()).not.toContain("theo@acme.test");

    await act(() => filter("All").click());
    expect(text()).toContain("Looks good to me");
    expect(text()).toContain("StateNew→Active");
  });

  it("shows who created the item and reads one revision's changes as one row", async () => {
    const raj = { login: "raj@acme.test", name: "Raj Kumar", avatarUrl: null };
    setup({
      updatedBy: raj,
      events: [
        {
          id: "update-1-0",
          kind: "created",
          actor: raj,
          createdAt: "2025-12-20T00:00:00.000Z",
          detail: "New",
        },
        {
          id: "update-1-1",
          kind: "edited",
          actor: raj,
          createdAt: "2025-12-20T00:00:00.000Z",
          detail: null,
          changes: [{ field: "Parent", value: "#1150", link: true }],
        },
        {
          id: "update-2-0",
          kind: "state-changed",
          actor: raj,
          createdAt: "2026-01-03T00:00:00.000Z",
          detail: "Active",
          previous: "New",
        },
        {
          id: "update-2-1",
          kind: "edited",
          actor: raj,
          createdAt: "2026-01-03T00:00:00.000Z",
          detail: null,
          changes: [
            { field: "Iteration", previous: "Sprint 8", value: "Sprint 9" },
            { field: "Priority", previous: "3", value: "2" },
          ],
        },
      ],
    });
    await using screen = await renderPanel();
    const text = () => screen.container.textContent ?? "";
    // The header says who touched it last, beside who opened it.
    expect(text()).toMatch(/updated .+ by Raj Kumar/);

    const rows = [...screen.container.querySelectorAll("time")].map(
      (time) => time.closest("[class*='rounded-lg'], [class*='items-baseline']")?.textContent ?? "",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Raj Kumar");
    expect(rows[0]).toContain("created this in New");
    expect(rows[0]).toContain("Linked parent#1150");
    for (const change of ["StateNew→Active", "IterationSprint 8→Sprint 9", "Priority3→2"]) {
      expect(rows[1]).toContain(change);
    }
    // Creation first, oldest first like the comments.
    expect(text().indexOf("created this")).toBeLessThan(text().indexOf("Looks good to me"));
    // One comment and two change rows.
    expect(text()).toContain("Activity (3)");
    expect(screen.container.querySelector('time[datetime="2026-01-03T00:00:00.000Z"]')).not.toBe(
      null,
    );
  });

  it("reads a burst of links as one row, the rest counted and named on hover", async () => {
    const dana = { login: "dana@acme.test", name: "Dana", avatarUrl: null };
    setup({
      events: ["#2333", "#2334", "#2335", "#2336", "#2337"].map((value, index) => ({
        id: `update-${index + 10}-0`,
        kind: "edited" as const,
        actor: dana,
        createdAt: `2026-01-04T00:00:0${index}.000Z`,
        detail: null,
        changes: [{ field: "Tested By", value, link: true }],
      })),
    });
    await using screen = await renderPanel();
    const times = [...screen.container.querySelectorAll("time")];
    expect(times).toHaveLength(1);
    // The row is dated when the burst began.
    expect(times[0]!.getAttribute("datetime")).toBe("2026-01-04T00:00:00.000Z");
    const row = times[0]!.closest("[class*='items-baseline']")?.textContent ?? "";
    expect(row).toContain("Linked tested by#2333, #2334, #2335, #2336 +1 more");
    expect(screen.container.textContent).toContain("Activity (2)");
  });
});
