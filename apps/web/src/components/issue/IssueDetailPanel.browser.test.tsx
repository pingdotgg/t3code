import { EnvironmentId, type IssueDetail } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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
  commentCommand: null as unknown,
  updateCommand: null as unknown,
}));

vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    useAtomCommand: ((command, options) =>
      command === state.commentCommand
        ? state.comment
        : command === state.updateCommand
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
  const actual = await original();
  const detailAtom = Atom.make(AsyncResult.success(detail));
  const commentableIssueAtoms = new Map(
    ["8", "9"].map((key) => [
      key,
      Atom.make(
        AsyncResult.success({
          ...detail,
          key,
          displayKey: `#${key}`,
          url: `https://github.com/owner/repo/issues/${key}`,
          capabilities: { ...detail.capabilities, comment: true },
          viewerPermissions: { ...detail.viewerPermissions, comment: true },
          // The draft test exercises the internal/public audience switch.
          commentAudiences: true,
        }),
      ),
    ]),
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
  const allowed = Atom.make(true);
  const comment = { ...actual.issueEnvironment.comment, permissionAtom: () => allowed };
  state.commentCommand = comment;
  state.updateCommand = actual.issueEnvironment.update;
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: (({ input }: { input: { key: string } }) =>
        commentableIssueAtoms.get(input.key) ?? detailAtom) as never,
      candidates: (() => candidatesAtom) as never,
      comment,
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

  it("finds a label when the search has surrounding spaces", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    await screen.getByRole("combobox", { name: "Change labels" }).click();
    await userEvent.fill(page.getByRole("combobox", { name: "Search labels" }), " bug ");

    await expect.element(page.getByRole("option", { name: "bug" })).toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: "docs" })).not.toBeInTheDocument();
  });

  it("finds an assignee when the search has surrounding spaces", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    await screen.getByRole("combobox", { name: "Change assignees" }).click();
    await userEvent.fill(page.getByRole("combobox", { name: "Search people" }), " alice ");

    await expect.element(page.getByRole("option", { name: "alice" })).toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: "bob" })).not.toBeInTheDocument();
  });

  it("clears the comment after a successful post so another can be written", async () => {
    state.comment.mockClear();
    const commentReference = { ...reference, key: "8" };
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={commentReference} />,
    );
    const field = page.getByRole("textbox", { name: "Add a comment" });
    const send = page.getByRole("button", { name: "Comment", exact: true });

    await userEvent.fill(field, "We have shipped a fix.");
    await send.click();
    await expect.element(field).toHaveValue("");
    await userEvent.fill(field, "Customer confirmed on a call.");
    await send.click();
    await expect.element(field).toHaveValue("");
    expect(state.comment.mock.calls.map(([value]) => value)).toEqual([
      {
        environmentId: "env-1",
        input: { ...commentReference, body: "We have shipped a fix.", audience: "internal" },
      },
      {
        environmentId: "env-1",
        input: { ...commentReference, body: "Customer confirmed on a call.", audience: "internal" },
      },
    ]);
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

  it("keeps an unsent draft across issues until it posts", async () => {
    state.comment.mockClear();
    state.comment.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("Try again")));
    const panel = (key: string) => (
      <IssueDetailPanel
        key={key}
        environmentId={EnvironmentId.make("draft-env")}
        reference={{ ...reference, key }}
      />
    );
    const body = "The billing portal is available again.";
    await using screen = await render(panel("8"));
    const field = screen.getByRole("textbox", { name: "Add a comment" });
    const send = screen.getByRole("button", { name: "Comment", exact: true });
    const internal = screen.getByRole("button", { name: "Internal note" });
    await userEvent.fill(field, body);
    await userEvent.keyboard("{Control>}{Alt>}{Enter}{/Alt}{/Control}");
    expect(state.comment).not.toHaveBeenCalled();
    await internal.click();
    await page.getByRole("menuitemradio", { name: "Reply to customer" }).click();

    await screen.rerender(panel("9"));
    await expect.element(field).toHaveValue("");

    await screen.rerender(panel("8"));
    await expect.element(field).toHaveValue(body);
    await send.click();
    await expect.element(send).toBeEnabled();
    await expect.element(field).toHaveValue(body);

    await send.click();
    await expect.element(field).toHaveValue("");
    await expect.element(field).toHaveFocus();
    expect(state.comment).toHaveBeenLastCalledWith({
      environmentId: "draft-env",
      input: { ...reference, key: "8", body, audience: "public" },
    });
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
});
