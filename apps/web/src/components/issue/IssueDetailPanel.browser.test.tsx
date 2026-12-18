import { EnvironmentId, type IssueDetail } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "~/index.css";
const detail = vi.hoisted(() => ({
  tracker: "github",
  host: "github.com",
  scope: "owner/repo",
  key: "7",
  displayKey: "#7",
  title: "Something is broken",
  url: "https://github.com/owner/repo/issues/7",
  author: null,
  state: { category: "open", name: "Open" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: "project-1",
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: false,
    edit: true,
    comment: false,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: false,
    events: false,
    search: false,
  },
  viewerPermissions: {
    setState: false,
    comment: false,
    edit: true,
    labels: true,
    assignees: true,
  },
  states: [],
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
})) as unknown as IssueDetail;

const state = vi.hoisted(() => ({
  openLink: vi.fn(async () => {}),
  comment: vi.fn(async (_value: unknown): Promise<AsyncResult.AsyncResult<void, string>> =>
    AsyncResult.success(undefined),
  ),
  update: vi.fn(async (_value: unknown): Promise<AsyncResult.AsyncResult<void, string>> =>
    AsyncResult.success(undefined),
  ),
}));

vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: ((command, options) =>
      command.label === issueEnvironment.comment.label
        ? state.comment
        : command.label === issueEnvironment.update.label
          ? state.update
          : actual.useAtomCommand(command, options)) as typeof actual.useAtomCommand,
  };
});
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/issues"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  const actual = await original();
  const detailAtom = Atom.make(AsyncResult.success(detail));
  const serviceDeskDetail = {
    ...detail,
    tracker: "jira",
    host: "example.atlassian.net",
    scope: "SUP",
    key: "SUP-12",
    displayKey: "SUP-12",
    url: "https://example.atlassian.net/browse/SUP-12",
    capabilities: { ...detail.capabilities, comment: true },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
    commentAudiences: true,
  };
  const serviceDeskAtom = Atom.make(AsyncResult.success(serviceDeskDetail));
  const otherIssueAtom = Atom.make(
    AsyncResult.success({
      ...serviceDeskDetail,
      key: "SUP-13",
      displayKey: "SUP-13",
      url: "https://example.atlassian.net/browse/SUP-13",
    }),
  );
  const candidatesAtom = Atom.make(
    AsyncResult.success({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "bob", name: null, avatarUrl: null },
      ],
      truncated: false,
    }),
  );
  const longIssueAtom = Atom.make(
    AsyncResult.success({
      ...detail,
      key: "99",
      displayKey: "#99",
      title:
        "Issue panel header stays pinned while scrolling even with a long multiline title that wraps across several lines in narrow right panels",
      url: "https://github.com/owner/repo/issues/99",
      body: Array.from(
        { length: 30 },
        (_, index) => `Paragraph ${index + 1}: Long issue details to make the panel scroll.`,
      ).join("\n\n"),
    }),
  );
  const failedAtom = Atom.make(
    AsyncResult.failure(Cause.fail("This tracker has no working credentials.")),
  );
  const allowed = Atom.make(true);
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: (({ input }: { input: { key: string } }) =>
        input.key === "SUP-12"
          ? serviceDeskAtom
          : input.key === "SUP-13"
            ? otherIssueAtom
            : input.key === "99"
              ? longIssueAtom
              : input.key === "404"
                ? failedAtom
                : detailAtom) as never,
      candidates: (() => candidatesAtom) as never,
      comment: { ...actual.issueEnvironment.comment, permissionAtom: () => allowed },
    },
  };
});
import { IssueDetailPanel } from "./IssueDetailPanel";

const reference = {
  projectId: "project-1" as never,
  tracker: "github" as never,
  scope: "owner/repo",
  key: "7",
};

function setComments(comments: IssueDetail["comments"]) {
  state.openLink.mockClear();
  (detail as { comments: unknown }).comments = comments;
}

describe("IssueDetailPanel", () => {
  it("returns focus to Edit title after submitting the title", async () => {
    setComments([]);
    state.update.mockClear();
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const editTitleButton = page.getByRole("button", { name: "Edit title" });
    const input = page.getByRole("textbox", { name: "Issue title" });
    for (const title of [null, "", "Renamed issue"]) {
      await act(() => (editTitleButton.element() as HTMLElement).click());
      await expect.element(input).toHaveFocus();
      if (title !== null) {
        await userEvent.clear(input);
        if (title) await userEvent.type(input, title);
      }
      await userEvent.keyboard("{Enter}");
      await expect.element(input).not.toBeInTheDocument();
      await expect.element(editTitleButton).toHaveFocus();
    }
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ title: "Renamed issue" }) }),
    );
  });

  it("leaves focus alone when it moved elsewhere while the title saved", async () => {
    setComments([]);
    const saved = Promise.withResolvers<AsyncResult.AsyncResult<void, string>>();
    state.update.mockClear().mockImplementationOnce(() => saved.promise);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const input = page.getByRole("textbox", { name: "Issue title" });
    const editDescriptionButton = page.getByRole("button", { name: "Edit description" });
    await act(() =>
      (page.getByRole("button", { name: "Edit title" }).element() as HTMLElement).click(),
    );
    await userEvent.clear(input);
    await userEvent.type(input, "Renamed issue");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledOnce());
    await act(() => (editDescriptionButton.element() as HTMLElement).focus());

    await act(async () => saved.resolve(AsyncResult.success(undefined)));
    await expect.element(input).not.toBeInTheDocument();
    await expect.element(editDescriptionButton).toHaveFocus();
  });

  it("keeps an unsent draft and its audience across issues until it posts", async () => {
    state.comment.mockClear();
    state.comment.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("Try again")));
    const panel = (key: string) => (
      <IssueDetailPanel
        key={key}
        environmentId={EnvironmentId.make("draft-env")}
        reference={{ ...reference, tracker: "jira" as never, scope: "SUP", key }}
      />
    );
    const body = "The billing portal is available again.";
    await using screen = await render(panel("SUP-12"));
    const field = screen.getByRole("textbox", { name: "Add a comment" });
    const send = screen.getByRole("button", { name: "Comment", exact: true });
    const internal = screen.getByRole("button", { name: "Internal note" });
    const reply = screen.getByRole("button", { name: "Reply to customer" });

    await userEvent.fill(field, body);
    await userEvent.keyboard("{Control>}{Alt>}{Enter}{/Alt}{/Control}");
    expect(state.comment).not.toHaveBeenCalled();
    await internal.click();
    await page.getByRole("menuitemradio", { name: "Reply to customer" }).click();

    await screen.rerender(panel("SUP-13"));
    await expect.element(field).toHaveValue("");
    await expect.element(internal).toBeInTheDocument();

    await screen.rerender(panel("SUP-12"));
    await expect.element(field).toHaveValue(body);
    await expect.element(reply).toBeInTheDocument();
    await send.click();
    await expect.element(send).toBeEnabled();
    await expect.element(field).toHaveValue(body);

    await send.click();
    await expect.element(field).toHaveValue("");
    await expect.element(field).toHaveFocus();
    await expect.element(internal).toBeInTheDocument();
    expect(state.comment).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ body, audience: "public" }) }),
    );
  });

  it("lays a right-to-left issue title out right to left", async () => {
    setComments([]);
    const title = detail.title;
    (detail as { title: string }).title = "إصلاح تحميل الصور في صفحة الإعدادات (v2)";
    try {
      await using _screen = await render(
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
      );
      await expect
        .element(page.getByRole("heading", { level: 2, name: /إصلاح تحميل الصور/ }))
        .toHaveAttribute("dir", "rtl");
    } finally {
      (detail as { title: string }).title = title;
    }
  });

  it("offers the issue on GitHub when it fails to load", async () => {
    await using _screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={{ ...reference, host: "github.com", key: "404" }}
        url="https://github.com/owner/repo/issues/404#issuecomment-1"
      />,
    );
    await expect.element(page.getByText("Could not load this issue")).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Open on GitHub" }))
      .toHaveAttribute("href", "https://github.com/owner/repo/issues/404#issuecomment-1");
  });

  it("pins and condenses the issue header on scroll and restores it across remounts", async () => {
    const longReference = { ...reference, key: "99" };
    const panel = () => (
      <div style={{ height: 260, width: 340 }}>
        <IssueDetailPanel
          environmentId={EnvironmentId.make("scroll-env")}
          reference={longReference}
        />
      </div>
    );
    let containerRect: DOMRect;
    let expandedHeaderHeight: number;
    let settledScrollTop = 0;
    {
      await using screen = await render(panel());
      const frame = screen.container.firstElementChild as HTMLElement;
      containerRect = frame.getBoundingClientRect();
      const scroller = frame.querySelector<HTMLElement>("[data-pull-request-summary-scroll]")!;
      const heading = page.getByRole("heading", {
        level: 2,
        name: /Issue panel header stays pinned while scrolling/,
      });
      const linkToThread = page.getByRole("button", { name: "Link to thread" });
      const refreshButton = page.getByRole("button", { name: "Refresh issue" });

      await expect.element(heading).toBeVisible();
      await expect.element(linkToThread).toBeVisible();
      await expect.element(page.getByText(/Paragraph 30:/)).toBeInTheDocument();
      // Even in a short, narrow panel with a long title, the body remains scrollable.
      expect(scroller.clientHeight).toBeGreaterThan(80);
      expandedHeaderHeight = scroller.getBoundingClientRect().top - containerRect.top;

      // Scroll well past the header body so it condenses.
      scroller.scrollTop = 400;
      scroller.dispatchEvent(new Event("scroll"));

      await vi.waitFor(() => {
        // Condensing shrinks the pinned header significantly above the scroller.
        const condensedHeaderHeight = scroller.getBoundingClientRect().top - containerRect.top;
        expect(condensedHeaderHeight).toBeLessThan(expandedHeaderHeight - 40);
        // Header actions stay pinned inside the visible header bar above the scrollport.
        const linkRect = linkToThread.element().getBoundingClientRect();
        const refreshRect = refreshButton.element().getBoundingClientRect();
        expect(linkRect.top).toBeGreaterThanOrEqual(containerRect.top);
        expect(linkRect.bottom).toBeLessThanOrEqual(scroller.getBoundingClientRect().top);
        expect(refreshRect.top).toBeGreaterThanOrEqual(containerRect.top);
        expect(refreshRect.bottom).toBeLessThanOrEqual(scroller.getBoundingClientRect().top);
        expect(scroller.scrollTop).toBeGreaterThan(4);
      });
      settledScrollTop = scroller.scrollTop;
      await expect.element(page.getByRole("link", { name: "Open #99 on GitHub" })).toBeVisible();
    }

    // Remounting the same scrolled issue restores both condensed header and reading position.
    await using remounted = await render(panel());
    const remountedFrame = remounted.container.firstElementChild as HTMLElement;
    const remountedScroller = remountedFrame.querySelector<HTMLElement>(
      "[data-pull-request-summary-scroll]",
    )!;
    const remountedLinkToThread = page.getByRole("button", { name: "Link to thread" });
    await vi.waitFor(() => {
      const remountedHeaderHeight =
        remountedScroller.getBoundingClientRect().top - containerRect.top;
      expect(remountedHeaderHeight).toBeLessThan(expandedHeaderHeight - 40);
      expect(Math.abs(remountedScroller.scrollTop - settledScrollTop)).toBeLessThanOrEqual(2);
      const linkRect = remountedLinkToThread.element().getBoundingClientRect();
      expect(linkRect.top).toBeGreaterThanOrEqual(containerRect.top);
      expect(linkRect.bottom).toBeLessThanOrEqual(remountedScroller.getBoundingClientRect().top);
    });

    // User scroll back to the top expands the header again.
    remountedScroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -400 }));
    remountedScroller.scrollTop = 0;
    remountedScroller.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      const restoredHeaderHeight =
        remountedScroller.getBoundingClientRect().top - containerRect.top;
      expect(restoredHeaderHeight).toBeGreaterThanOrEqual(expandedHeaderHeight - 1);
      const editRect = page
        .getByRole("button", { name: "Edit title" })
        .element()
        .getBoundingClientRect();
      expect(editRect.bottom).toBeLessThanOrEqual(remountedScroller.getBoundingClientRect().top);
    });
  });

  it("keeps the issue header expanded while editing the title during scroll", async () => {
    await using screen = await render(
      <div style={{ height: 320, width: 420 }}>
        <IssueDetailPanel
          environmentId={EnvironmentId.make("scroll-edit-env")}
          reference={{ ...reference, key: "99" }}
        />
      </div>,
    );
    const frame = screen.container.firstElementChild as HTMLElement;
    const containerRect = frame.getBoundingClientRect();
    const scroller = frame.querySelector<HTMLElement>("[data-pull-request-summary-scroll]")!;

    await act(() =>
      (page.getByRole("button", { name: "Edit title" }).element() as HTMLElement).click(),
    );
    const input = page.getByRole("textbox", { name: "Issue title" });
    await expect.element(input).toHaveFocus();
    await expect.element(page.getByText(/Paragraph 30:/)).toBeInTheDocument();

    scroller.scrollTop = 400;
    scroller.dispatchEvent(new Event("scroll"));

    await vi.waitFor(() => {
      expect(scroller.scrollTop).toBeGreaterThan(300);
      expect(input.element().closest("[inert]")).toBeNull();
      const inputRect = input.element().getBoundingClientRect();
      expect(inputRect.top).toBeGreaterThanOrEqual(containerRect.top);
      expect(inputRect.bottom).toBeLessThanOrEqual(containerRect.bottom);
    });
  });
});
