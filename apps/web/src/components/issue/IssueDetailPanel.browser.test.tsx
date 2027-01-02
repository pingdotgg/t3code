import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueDetail } from "@t3tools/contracts/issue";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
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
  readEnvironmentScope: () => true,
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
  const jiraReferencesAtom = Atom.make(
    AsyncResult.success({
      ...serviceDeskDetail,
      key: "SUP-14",
      displayKey: "SUP-14",
      url: "https://example.atlassian.net/browse/SUP-14",
      body: "Fix opened in #38661.",
      comments: [
        {
          id: "jira-1",
          author: null,
          body: "Also see #41322 and abcdef1.",
          createdAt: "2026-01-02T00:00:00.000Z",
          url: "https://example.atlassian.net/browse/SUP-14?focusedCommentId=1",
        },
      ],
    }),
  );
  const candidatesAtom = Atom.make(
    AsyncResult.success({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: "API مفتاح الوصول إلى الخدمة" },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "bob", name: null, avatarUrl: null },
      ],
      truncated: false,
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
            : input.key === "SUP-14"
              ? jiraReferencesAtom
              : input.key === "404"
                ? failedAtom
                : detailAtom) as never,
      candidates: (() => candidatesAtom) as never,
      comment: { ...actual.issueEnvironment.comment, permissionAtom: () => allowed },
    },
  };
});
import { issueEnvironment } from "~/state/issues";
import { RightPanelSheet } from "../RightPanelSheet";
import { IssueDetailPanel } from "./IssueDetailPanel";

const reference = {
  projectId: "project-1" as never,
  tracker: "github" as never,
  scope: "owner/repo",
  key: "7",
};

function setComments(comments: IssueDetail["comments"], body = "") {
  state.openLink.mockClear();
  (detail as { body: string }).body = body;
  (detail as { comments: unknown }).comments = comments;
}

describe("IssueDetailPanel", () => {
  it("keeps the title draft when Escape dismisses IME candidates", async () => {
    setComments([]);
    const onCloseSheet = vi.fn();
    await using _screen = await render(
      <RightPanelSheet open animationDurationMs={0} onClose={onCloseSheet}>
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />
      </RightPanelSheet>,
    );
    const editTitleButton = page.getByRole("button", { name: "Edit title" });
    await act(() => (editTitleButton.element() as HTMLElement).click());
    const input = page.getByRole("textbox", { name: "Issue title" });
    await input.fill("Draft title");

    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      const escape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        ...composing,
      });
      await act(() => input.element().dispatchEvent(escape));
      expect(onCloseSheet).not.toHaveBeenCalled();
      await expect.element(input).toHaveValue("Draft title");
      expect(escape.defaultPrevented).toBe(false);
    }
    await userEvent.keyboard("{Escape}");
    await expect.element(input).not.toBeInTheDocument();
    expect(onCloseSheet).not.toHaveBeenCalled();
  });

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

  it.each([
    { heading: "Something is broken", edit: "Edit title" },
    { heading: "Description", edit: "Edit description" },
  ])("shows $edit while the pointer is over its heading", async ({ heading, edit }) => {
    setComments([]);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const button = page.getByRole("button", { name: edit });
    const reveal = button.element().parentElement!;
    await expect.element(reveal).toHaveStyle({ opacity: "0" });
    await userEvent.hover(page.getByText(heading, { exact: true }));
    await expect.element(reveal).toHaveStyle({ opacity: "1" });
  });

  it("expands a collapsed description when editing starts", async () => {
    setComments([]);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const section = page.getByRole("button", { name: "Description", exact: true });
    await userEvent.click(section);
    await expect.element(section).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(page.getByRole("button", { name: "Edit description" }));
    await expect.element(section).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByRole("textbox", { name: "Description" })).toBeVisible();
  });

  it("leaves focus and a newly opened editor alone when the title finishes saving", async () => {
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

    // An editor opened after the save was sent stays open and keeps focus.
    const savedAgain = Promise.withResolvers<AsyncResult.AsyncResult<void, string>>();
    state.update.mockImplementationOnce(() => savedAgain.promise);
    await userEvent.click(page.getByRole("button", { name: "Edit title" }));
    await userEvent.type(input, " again{Enter}");
    await userEvent.click(editDescriptionButton);
    const description = page.getByRole("textbox", { name: "Description" });
    await userEvent.type(description, "Steps");
    await expect.element(input).toBeDisabled();
    await act(async () => savedAgain.resolve(AsyncResult.success(undefined)));
    await expect.element(input).not.toBeInTheDocument();
    await expect.element(description).toHaveFocus();
    await expect.element(description).toHaveValue("Steps");
  });

  it("keeps a typed description while the title is edited and saved", async () => {
    setComments([]);
    const registry = AtomRegistry.make();
    // Linear puts the title in the issue's URL, so the refresh after a save changes both.
    state.update.mockClear().mockImplementationOnce(async () => {
      const refreshed = {
        ...detail,
        title: "Something is broken again",
        url: `${detail.url}/again`,
      };
      const detailAtom = issueEnvironment.detail({
        environmentId: EnvironmentId.make("env-1"),
        input: reference,
      });
      registry.set(detailAtom as never, AsyncResult.success(refreshed) as never);
      return AsyncResult.success(undefined);
    });
    await using _screen = await render(
      <RegistryContext value={registry}>
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />
      </RegistryContext>,
    );
    const title = page.getByRole("textbox", { name: "Issue title" });
    const description = page.getByRole("textbox", { name: "Description" });
    await userEvent.click(page.getByRole("button", { name: "Edit description" }));
    await userEvent.type(description, "Steps to reproduce");

    await userEvent.click(page.getByRole("button", { name: "Edit title" }));
    await expect.element(description).toHaveValue("Steps to reproduce");

    await userEvent.type(title, " again{Enter}");
    await expect.element(title).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Something is broken again" }))
      .toBeVisible();
    await expect.element(description).toHaveValue("Steps to reproduce");

    await userEvent.click(page.getByRole("button", { name: "Edit title" }));
    await userEvent.type(title, " today");
    await userEvent.click(page.getByRole("button", { name: "Save" }).last());
    await expect.element(description).not.toBeInTheDocument();
    await expect.element(title).toHaveValue("Something is broken again today");
    expect(state.update.mock.calls).toEqual([
      [expect.objectContaining({ input: { ...reference, title: "Something is broken again" } })],
      [expect.objectContaining({ input: { ...reference, body: "Steps to reproduce" } })],
    ]);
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

  it("lays a mostly right-to-left label description out right to left", async () => {
    setComments([]);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    await page.getByRole("combobox", { name: "Change labels" }).click();
    const description = page.getByText("API مفتاح الوصول إلى الخدمة", { exact: true });
    await expect.element(description).toBeVisible();
    expect(getComputedStyle(description.element()).direction).toBe("rtl");
  });

  it("autolinks GitHub shorthand references in issue descriptions and comments", async () => {
    setComments(
      [
        {
          id: "1",
          author: null,
          body: "Also see #41322 and abcdef1.",
          createdAt: "2026-01-02T00:00:00.000Z",
          url: `${detail.url}#issuecomment-1`,
        },
      ],
      "Fix opened in #38661.",
    );
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );

    const descriptionLink = screen.getByRole("link", { name: "#38661" });
    await expect
      .element(descriptionLink)
      .toHaveAttribute("href", "https://github.com/owner/repo/issues/38661");
    await expect
      .element(descriptionLink)
      .toHaveAttribute("data-pull-request-autolink", "reference");

    const commentLink = screen.getByRole("link", { name: "#41322" });
    await expect
      .element(commentLink)
      .toHaveAttribute("href", "https://github.com/owner/repo/issues/41322");
    await expect.element(commentLink).toHaveAttribute("data-pull-request-autolink", "reference");

    const commitLink = screen.getByRole("link", { name: "abcdef1" });
    await expect
      .element(commitLink)
      .toHaveAttribute("href", "https://github.com/owner/repo/commit/abcdef1");
    await expect.element(commitLink).toHaveAttribute("data-pull-request-autolink", "commit");
  });

  it("leaves shorthand references as plain text on standalone trackers like Jira", async () => {
    await using screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={{ ...reference, tracker: "jira" as never, scope: "SUP", key: "SUP-14" }}
      />,
    );

    await expect.element(screen.getByText("Fix opened in #38661.")).toBeInTheDocument();
    await expect.element(screen.getByText("Also see #41322 and abcdef1.")).toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: "#38661" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: "#41322" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: "abcdef1" })).not.toBeInTheDocument();
    expect(screen.container.querySelectorAll("a[data-pull-request-autolink]")).toHaveLength(0);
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
});
