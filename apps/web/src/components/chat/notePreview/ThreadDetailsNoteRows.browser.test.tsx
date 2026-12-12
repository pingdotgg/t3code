import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type IssueDetail,
  type IssueRef,
  type ScopedThreadRef,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { removeThreadDetailsExpanded } from "~/threadDetailsExpandedStore";
import { act, render, type Screen } from "../../../../test/render";
import { BranchToolbarBranchSelector } from "../../BranchToolbarBranchSelector";
import { ThreadDetailsNoteRows } from "./ThreadDetailsNoteRows";

type NoteDetail = Pick<IssueDetail, "title" | "state">;

const { readDetail, readDetailQuery, readThread } = vi.hoisted(() => ({
  readDetail:
    vi.fn<
      (
        environmentId: EnvironmentId,
        link: ThreadIssueLink,
        mountScope: string,
      ) => NoteDetail | null | undefined
    >(),
  readDetailQuery:
    vi.fn<
      (
        target: { environmentId: EnvironmentId; input: IssueRef },
        mountScope: string,
      ) => Atom.Atom<AsyncResult.AsyncResult<NoteDetail, Error>>
    >(),
  readThread:
    vi.fn<
      () => Pick<
        EnvironmentThreadShell,
        "id" | "environmentId" | "projectId" | "worktreePath" | "branch" | "pullRequests" | "issues"
      >
    >(),
}));

vi.mock(import("~/state/issues"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useLinkedIssueDetail: readDetail as never,
    issueEnvironment: { ...actual.issueEnvironment, detail: readDetailQuery as never },
  };
});

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: readThread as never,
}));

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("notes-environment"),
  threadId: ThreadId.make("notes-thread"),
};
const projectId = ProjectId.make("widgets-project");
const checklist: ThreadIssueLink = {
  tracker: IssueTrackerKind.make("notes"),
  host: "notes",
  scope: "notes",
  key: "123",
  projectId,
  url: "/notes/123",
  source: "manual",
  linkedAt: "2026-10-30T00:00:00.000Z",
  displayKey: "123",
  title: "Draft the release checklist",
};
const examples: ThreadIssueLink = {
  ...checklist,
  key: "124",
  url: "/notes/124",
  displayKey: "124",
  title: "Collect widget examples",
};
const issue: ThreadIssueLink = {
  ...checklist,
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "acme/widgets",
  url: "https://github.com/acme/widgets/issues/123",
  displayKey: "#123",
  title: "Widget search skips results",
};
const nextIssue: ThreadIssueLink = {
  ...issue,
  key: "124",
  url: "https://github.com/acme/widgets/issues/124",
  displayKey: "#124",
  title: "Widget settings lose focus",
};
const completedChecklist = {
  title: "Tighten the release checklist",
  state: { category: "closed", name: "Done" },
} satisfies NoteDetail;
const openExamples = {
  title: "Review widget examples",
  state: { category: "open", name: "Open" },
} satisfies NoteDetail;

function setup() {
  readDetail.mockReset().mockReturnValue(null);
  readDetailQuery.mockReset().mockReturnValue(Atom.make(AsyncResult.success(completedChecklist)));
  readThread.mockReset();
  removeThreadDetailsExpanded(threadRef);
}

function branchSelector(
  links: ReadonlyArray<ThreadIssueLink>,
  displayMode: "panel" | "toolbar" = "panel",
) {
  readThread.mockReturnValue({
    id: threadRef.threadId,
    environmentId: threadRef.environmentId,
    projectId,
    branch: "main",
    worktreePath: null,
    pullRequests: [],
    issues: links,
  });
  return (
    <AppAtomRegistryProvider>
      <BranchToolbarBranchSelector
        {...threadRef}
        displayMode={displayMode}
        envLocked
        startFromOrigin={false}
        onStartFromOriginChange={vi.fn()}
      />
    </AppAtomRegistryProvider>
  );
}

function expectLinkedTitleWithoutState(screen: Screen, title: string) {
  const row = screen.getByText(title, { exact: true }).element().parentElement!;
  expect(row.textContent).toBe(title);
  const glyph = row.querySelector("svg");
  expect(glyph).toHaveClass("lucide-circle-dot", "text-muted-foreground");
  expect(glyph).toHaveAttribute("aria-hidden", "true");
}

it("counts two note links and lists their live titles and states", async () => {
  setup();
  readDetail.mockImplementation((_environmentId, link) =>
    link === checklist ? completedChecklist : openExamples,
  );

  await using screen = await render(
    <ThreadDetailsNoteRows links={[checklist, issue, examples]} threadRef={threadRef} />,
  );
  const header = screen.getByRole("button", { name: "Notes 2", exact: true });
  await expect.element(header).toBeVisible();
  expect(header.element().querySelector("svg.lucide-notebook-pen")).toBeInTheDocument();
  expect(header.getByText("2", { exact: true }).element()).toHaveClass("text-muted-foreground");
  const list = screen.container.querySelector("[data-thread-details-issue-list]")!;
  expect(list.children).toHaveLength(2);
  const [done, open] = [...list.children];
  expect(done?.textContent).toMatch(/^Tighten the release checklist\s*Done$/);
  expect(open?.textContent).toMatch(/^Review widget examples\s*Open$/);
  expect(done?.querySelector("svg")).toHaveClass("lucide-circle-check", "text-violet-600");
  expect(open?.querySelector("svg")).toHaveClass("lucide-circle", "text-muted-foreground");
  expect(open?.querySelector("svg")).not.toHaveClass("lucide-circle-dot");
  expect(screen.getByText(issue.title, { exact: true }).query()).toBeNull();
});

it("draws done, in progress and open notes with three different glyphs", async () => {
  setup();
  const inProgress = {
    title: "Review widget examples",
    state: { category: "open", name: "In progress" },
  } satisfies NoteDetail;
  const untouched: ThreadIssueLink = { ...examples, key: "125", displayKey: "125" };
  readDetail.mockImplementation((_environmentId, link) =>
    link === checklist ? completedChecklist : link === examples ? inProgress : openExamples,
  );

  await using screen = await render(
    <ThreadDetailsNoteRows links={[checklist, examples, untouched]} threadRef={threadRef} />,
  );
  await expect.element(screen.getByRole("button", { name: "Notes 3", exact: true })).toBeVisible();
  const rows = [...screen.container.querySelector("[data-thread-details-issue-list]")!.children];
  expect(
    rows.map((row) =>
      [...row.querySelector("svg")!.classList].filter((token) => token.startsWith("lucide-")),
    ),
  ).toEqual([["lucide-circle-check"], ["lucide-circle-dot"], ["lucide-circle"]]);
});

it("lists each mixed panel link only in its own section", async () => {
  setup();
  await using screen = await render(branchSelector([checklist, issue, examples, nextIssue]));
  await expect.element(screen.getByRole("button", { name: "Notes 2" })).toBeVisible();
  expect(screen.getByText(checklist.title, { exact: true }).all()).toHaveLength(1);
  expect(screen.getByText(examples.title, { exact: true }).all()).toHaveLength(1);
  await expect
    .element(screen.getByRole("link", { name: "Issue #123: Widget search skips results" }))
    .toBeVisible();

  await screen.getByRole("button", { name: "Show 1 more", exact: true }).click();
  await expect
    .element(screen.getByRole("link", { name: "Issue #124: Widget settings lose focus" }))
    .toBeVisible();
  expect(screen.getByRole("link").all()).toHaveLength(2);
});

it("renders no notes section for an empty link list", async () => {
  setup();
  await using screen = await render(<ThreadDetailsNoteRows links={[]} threadRef={threadRef} />);
  expect(screen.container).toBeEmptyDOMElement();
});

it("keeps the existing issue rows in an issues-only panel", async () => {
  setup();
  await using screen = await render(branchSelector([issue, nextIssue]));
  expect(screen.getByRole("button", { name: /^Notes/ }).query()).toBeNull();
  await expect
    .element(screen.getByRole("link", { name: "Issue #123: Widget search skips results" }))
    .toBeVisible();
  const second = screen.getByRole("link", { name: "Issue #124: Widget settings lose focus" });
  expect(second.query()).toBeNull();
  await screen.getByRole("button", { name: "Show 1 more", exact: true }).click();
  await expect.element(second).toBeVisible();
});

it("keeps linked notes out of the branch toolbar", async () => {
  setup();
  await using screen = await render(branchSelector([checklist, issue], "toolbar"));
  await expect.element(screen.getByRole("combobox", { name: /^Branch:/ })).toBeVisible();
  expect(screen.getByRole("button", { name: /^Notes/ }).query()).toBeNull();
  expect(screen.getByText(checklist.title, { exact: true }).query()).toBeNull();
});

it("truncates a long title while keeping the state at the right edge of a narrow row", async () => {
  setup();
  const title = "Review all examples in the widget release checklist before publishing changes";
  readDetail.mockReturnValue({ ...completedChecklist, title });
  const container = document.createElement("div");
  container.style.width = "280px";
  await using screen = await render(
    <ThreadDetailsNoteRows links={[checklist]} threadRef={threadRef} />,
    { container },
  );
  const titleElement = screen.getByText(title, { exact: true }).element();
  const stateElement = screen.getByText("Done", { exact: true }).element();
  const row = titleElement.parentElement!;
  const { paddingInlineEnd, borderInlineEndWidth } = getComputedStyle(row);
  expect(getComputedStyle(titleElement).textOverflow).toBe("ellipsis");
  expect(titleElement.scrollWidth).toBeGreaterThan(titleElement.clientWidth);
  expect(stateElement.scrollWidth).toBe(stateElement.clientWidth);
  expect(stateElement.getBoundingClientRect().right).toBeCloseTo(
    row.getBoundingClientRect().right -
      parseFloat(paddingInlineEnd) -
      parseFloat(borderInlineEndWidth),
    0,
  );
});

it("counts one note and uses the open glyph for an unknown state", async () => {
  setup();
  readDetail.mockReturnValue({
    title: "Tighten the release checklist",
    state: { category: "closed", name: "Needs review" },
  });
  await using screen = await render(
    <ThreadDetailsNoteRows links={[checklist]} threadRef={threadRef} />,
  );
  await expect.element(screen.getByRole("button", { name: "Notes 1", exact: true })).toBeVisible();
  const state = screen.getByText("Needs review", { exact: true });
  await expect.element(state).toBeVisible();
  expect(state.element().parentElement?.querySelector("svg")).toHaveClass(
    "lucide-circle-dot",
    "text-emerald-600",
  );
});

it("keeps linked titles while loading and applies live details to the matching notes", async () => {
  setup();
  readDetail.mockReturnValue(undefined);
  const rows = () => <ThreadDetailsNoteRows links={[checklist, examples]} threadRef={threadRef} />;
  await using screen = await render(rows());
  expectLinkedTitleWithoutState(screen, checklist.title);
  expectLinkedTitleWithoutState(screen, examples.title);
  expect(readDetail).toHaveBeenCalledWith(threadRef.environmentId, examples, "thread-details");

  const inProgressExamples = {
    title: "Review widget examples",
    state: { category: "open", name: "In progress" },
  } satisfies NoteDetail;
  readDetail.mockImplementation((_environmentId, link) =>
    link === examples ? inProgressExamples : undefined,
  );
  await screen.rerender(rows());
  expectLinkedTitleWithoutState(screen, checklist.title);
  const updatedExamples = screen.getByText("Review widget examples", { exact: true }).element();
  expect(updatedExamples.parentElement?.textContent).toMatch(
    /^Review widget examples\s*In progress$/,
  );
  expect(updatedExamples.parentElement?.querySelector("svg")).toHaveClass("lucide-circle-dot");
  expect(screen.getByText(examples.title, { exact: true }).query()).toBeNull();

  readDetail.mockImplementation((_environmentId, link) =>
    link === examples ? inProgressExamples : completedChecklist,
  );
  await screen.rerender(rows());
  await expect
    .element(screen.getByText("Tighten the release checklist", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Done", { exact: true })).toBeVisible();
  expect(screen.getByText(checklist.title, { exact: true }).query()).toBeNull();
  await expect.element(screen.getByText("In progress", { exact: true })).toBeVisible();
});

it("keeps the linked title when issue capability is unavailable", async () => {
  setup();
  await using screen = await render(
    <ThreadDetailsNoteRows links={[checklist]} threadRef={threadRef} />,
  );
  expectLinkedTitleWithoutState(screen, checklist.title);
});

it("keeps the linked title when a pending detail read ends without detail", async () => {
  setup();
  readDetail.mockReturnValue(undefined);
  const rows = () => <ThreadDetailsNoteRows links={[checklist]} threadRef={threadRef} />;
  await using screen = await render(rows());
  expectLinkedTitleWithoutState(screen, checklist.title);

  readDetail.mockReturnValue(null);
  await screen.rerender(rows());
  expectLinkedTitleWithoutState(screen, checklist.title);
});

async function renderWithDetailQuery() {
  setup();
  const query = Atom.make<AsyncResult.AsyncResult<NoteDetail, Error>>(
    AsyncResult.success(completedChecklist),
  );
  readDetailQuery.mockReturnValue(query);
  readDetail.mockReturnValue(completedChecklist);
  const screen = await render(
    <AppAtomRegistryProvider>
      <ThreadDetailsNoteRows links={[checklist]} threadRef={threadRef} />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(screen.getByText("Tighten the release checklist", { exact: true }))
    .toBeVisible();
  expect(readDetailQuery).toHaveBeenCalledWith(
    {
      environmentId: threadRef.environmentId,
      input: { projectId, tracker: "notes", host: "notes", scope: "notes", key: "123" },
    },
    "thread-details",
  );
  return { screen, query };
}

it("keeps the cached title and state while a refresh is pending", async () => {
  const { screen, query } = await renderWithDetailQuery();
  await using _screen = screen;

  await act(() =>
    appAtomRegistry.set(query, AsyncResult.waiting(AsyncResult.success(completedChecklist))),
  );
  await expect
    .element(screen.getByText("Tighten the release checklist", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Done", { exact: true })).toBeVisible();
  expect(screen.getByText(checklist.title, { exact: true }).query()).toBeNull();
});

it("uses the linked title when a refresh fails with cached detail", async () => {
  const { screen, query } = await renderWithDetailQuery();
  await using _screen = screen;

  await act(() =>
    appAtomRegistry.set(
      query,
      AsyncResult.fail(new Error("Note file is unavailable"), {
        previousSuccess: Option.some(AsyncResult.success(completedChecklist)),
      }),
    ),
  );
  expectLinkedTitleWithoutState(screen, checklist.title);
  expect(screen.getByText("Tighten the release checklist", { exact: true }).query()).toBeNull();
});

it("collapses on click and reopens from the keyboard", async () => {
  setup();
  await using screen = await render(
    <ThreadDetailsNoteRows links={[checklist, examples]} threadRef={threadRef} />,
  );
  const header = screen.getByRole("button", { name: "Notes 2", exact: true });
  const checklistTitle = screen.getByText(checklist.title, { exact: true });
  const examplesTitle = screen.getByText(examples.title, { exact: true });
  await expect.element(header).toHaveAttribute("aria-expanded", "true");
  await expect.element(checklistTitle).toBeVisible();
  await expect.element(examplesTitle).toBeVisible();

  await header.click();
  await expect.element(header).toHaveAttribute("aria-expanded", "false");
  await expect.element(checklistTitle).not.toBeInTheDocument();
  await expect.element(examplesTitle).not.toBeInTheDocument();
  await expect.element(header).toHaveFocus();
  await userEvent.keyboard("{Enter}");

  await expect.element(header).toHaveAttribute("aria-expanded", "true");
  await expect.element(checklistTitle).toBeVisible();
  await expect.element(examplesTitle).toBeVisible();
});

it("nests the note rows under the Notes header and points its chevron down when open", async () => {
  setup();
  await using screen = await render(
    <ThreadDetailsNoteRows links={[checklist]} threadRef={threadRef} />,
  );
  const header = screen.getByRole("button", { name: "Notes 1", exact: true });
  const headerIcon = header.element().querySelector("svg.lucide-notebook-pen")!;
  const rowIcon = screen.container.querySelector(
    "[data-thread-details-issue-list] svg",
  ) as SVGElement;
  expect(
    rowIcon.getBoundingClientRect().left - headerIcon.getBoundingClientRect().left,
  ).toBeGreaterThanOrEqual(16);

  const chevron = header.element().querySelector("svg.lucide-chevron-down")!;
  expect(getComputedStyle(chevron).rotate).not.toBe("-90deg");
  await header.click();
  await expect.element(header).toHaveAttribute("aria-expanded", "false");
  expect(getComputedStyle(chevron).rotate).toBe("-90deg");
});

it("leaves note rows outside the tab order when no open handler is provided", async () => {
  setup();
  await using screen = await render(
    <ThreadDetailsNoteRows links={[checklist, examples]} threadRef={threadRef} />,
  );
  const list = screen.container.querySelector("[data-thread-details-issue-list]")!;
  expect(list.querySelector("button, a, [role=button], [role=link], [tabindex]")).toBeNull();
  expect(
    screen
      .getByRole("button")
      .all()
      .map((button) => button.element().textContent),
  ).toEqual([expect.stringMatching(/^Notes\s*2$/)]);
});

it("passes each activated button's own link to the open handler", async () => {
  setup();
  readDetail.mockImplementation((_environmentId, link) =>
    link === checklist ? completedChecklist : null,
  );
  const onOpenNote = vi.fn();
  await using screen = await render(
    <ThreadDetailsNoteRows
      links={[checklist, examples]}
      threadRef={threadRef}
      onOpenNote={onOpenNote}
    />,
  );
  const first = screen.getByRole("button", {
    name: "Tighten the release checklist Done",
    exact: true,
  });
  const second = screen.getByRole("button", { name: examples.title, exact: true });
  await second.click();
  await first.click();
  await userEvent.keyboard("{Enter}");
  expect(onOpenNote.mock.calls).toEqual([[examples], [checklist], [checklist]]);
});
