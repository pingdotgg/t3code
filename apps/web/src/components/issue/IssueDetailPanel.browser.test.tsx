import { EnvironmentId, ISSUE_BODY_MAX_LENGTH, type IssueDetail } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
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
vi.mock(import("~/speech/useEnvironmentSpeechInput"), { spy: true });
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
  const richServiceDeskAtom = Atom.make(
    AsyncResult.success({
      ...serviceDeskDetail,
      key: "SUP-14",
      displayKey: "SUP-14",
      url: "https://example.atlassian.net/browse/SUP-14",
      bodyEditorHtml: "<p>Sample description</p>",
      richBody: [
        {
          kind: "quote",
          blocks: [
            {
              kind: "list",
              start: 4,
              items: [
                [
                  { kind: "markdown", text: "Check the example." },
                  { kind: "image", attachmentId: "11", alt: "Fixture image" },
                ],
                [{ kind: "markdown", text: "Continue." }],
              ],
            },
          ],
        },
        {
          kind: "expand",
          title: "Runbook notes",
          blocks: [{ kind: "markdown", text: "Internal troubleshooting steps." }],
        },
        {
          kind: "list",
          start: 2_147_483_648,
          items: [[{ kind: "markdown", text: "A large list number" }]],
        },
      ],
    }),
  );
  const imageAtom = Atom.make(
    AsyncResult.success({
      mimeType: "image/png",
      base64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/SKkAAAAASUVORK5CYII=",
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
              ? richServiceDeskAtom
              : detailAtom) as never,
      image: (() => imageAtom) as never,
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

  it.each([
    { key: "SUP-12", richText: false },
    { key: "SUP-14", richText: true },
  ])("keeps an unsent draft and its audience across issues for $key", async ({ key, richText }) => {
    state.comment.mockClear();
    state.comment.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("Try again")));
    const panel = (issueKey: string) => (
      <IssueDetailPanel
        key={issueKey}
        environmentId={EnvironmentId.make("draft-env")}
        reference={{ ...reference, tracker: "jira" as never, scope: "SUP", key: issueKey }}
      />
    );
    const body = "The billing portal is available again.";
    await using screen = await render(panel(key));
    const field = screen.getByRole("textbox", { name: "Add a comment" });
    const send = screen.getByRole("button", { name: "Comment", exact: true });
    const internal = screen.getByRole("button", { name: "Internal note" });
    const reply = screen.getByRole("button", { name: "Reply to customer" });
    const expectDraft = async (draft: string) => {
      if (!richText) await expect.element(field).toHaveValue(draft);
      else if (draft) await expect.element(field).toHaveTextContent(draft);
      else await expect.element(field).toBeEmptyDOMElement();
    };

    if (richText) {
      await field.click();
      await screen.getByRole("button", { name: "Strikethrough" }).click();
      await userEvent.keyboard(body);
    } else {
      await userEvent.fill(field, body);
    }
    await userEvent.keyboard("{Control>}{Alt>}{Enter}{/Alt}{/Control}");
    expect(state.comment).not.toHaveBeenCalled();
    await internal.click();
    await page.getByRole("menuitemradio", { name: "Reply to customer" }).click();

    await screen.rerender(panel("SUP-13"));
    await expect.element(field).toHaveValue("");
    await expect.element(internal).toBeInTheDocument();

    await screen.rerender(panel(key));
    await expectDraft(body);
    if (richText) expect(field.element().querySelector("s")?.textContent).toBe(body);
    await expect.element(reply).toBeInTheDocument();
    await send.click();
    await expect.element(send).toBeEnabled();
    await expectDraft(body);

    await send.click();
    await expectDraft("");
    await expect.element(field).toHaveFocus();
    await expect.element(internal).toBeInTheDocument();
    expect(state.comment).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          body: richText ? `<s>${body}</s>` : body,
          audience: "public",
        }),
      }),
    );
  });

  it("expands a Jira block and saves formatted replies with their selected audience", async () => {
    state.comment.mockClear();
    await using _screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={{ ...reference, tracker: "jira" as never, scope: "SUP", key: "SUP-14" }}
      />,
    );
    const field = page.getByRole("textbox", { name: "Add a comment" });
    const send = page.getByRole("button", { name: "Comment", exact: true });

    const notes = page.getByText("Runbook notes", { exact: true });
    const content = page.getByText("Internal troubleshooting steps.", { exact: true });
    await expect.element(content).not.toBeInTheDocument();
    await notes.click();
    await expect.element(content).toBeVisible();
    await notes.click();
    await expect.element(content).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Internal note" }).click();
    await page.getByRole("menuitemradio", { name: "Reply to customer" }).click();
    await field.click();
    await page.getByRole("button", { name: "Bold" }).click();
    await userEvent.keyboard("We have shipped a fix.");
    await send.click();
    await expect.element(page.getByRole("button", { name: "Internal note" })).toBeInTheDocument();
    await userEvent.fill(field, "Customer confirmed on a call.");
    await send.click();
    await vi.waitFor(() =>
      expect(
        state.comment.mock.calls
          .map(
            ([value]) =>
              (value as { input: { audience?: string; body?: string; bodyFormat?: string } }).input,
          )
          .map(({ audience }) => audience),
      ).toEqual(["public", "internal"]),
    );
    expect(state.comment.mock.calls[0]?.[0]).toMatchObject({
      input: {
        bodyFormat: "html",
        body: expect.stringMatching(/<(b|strong)>We have shipped a fix\.<\/(b|strong)>/),
      },
    });
  });

  it("renders a Jira attachment inside its quoted and numbered list item", async () => {
    await using screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={{ ...reference, tracker: "jira" as never, scope: "SUP", key: "SUP-14" }}
      />,
    );
    const list = screen.container.querySelector("blockquote ol");
    expect(list?.getAttribute("start")).toBe("4");
    expect(list?.children.length).toBe(2);
    await expect.element(page.getByRole("img", { name: "Fixture image" })).toBeVisible();
    expect(list?.querySelector("li img")?.getAttribute("alt")).toBe("Fixture image");
    await expect.element(page.getByText("2147483648.", { exact: true })).toBeInTheDocument();
  });

  it("accepts escaped Jira text and blocks a draft whose text is over the limit", async () => {
    state.comment.mockClear();
    await using _screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={{ ...reference, tracker: "jira" as never, scope: "SUP", key: "SUP-14" }}
      />,
    );
    const field = page.getByRole("textbox", { name: "Add a comment" });
    const post = page.getByRole("button", { name: "Comment", exact: true });
    await userEvent.fill(field, "&".repeat(16_384));
    await post.click();
    await vi.waitFor(() => expect(state.comment).toHaveBeenCalledOnce());
    expect(state.comment.mock.calls[0]?.[0]).toMatchObject({
      input: { body: "&amp;".repeat(16_384), bodyFormat: "html" },
    });
    await userEvent.fill(field, "x".repeat(ISSUE_BODY_MAX_LENGTH + 1));
    await expect.element(post).toBeDisabled();
    await expect
      .element(page.getByText("This text is too long. Shorten it to continue."))
      .toBeVisible();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(state.comment).toHaveBeenCalledOnce();
    await userEvent.fill(field, "Shortened draft");
    await expect.element(post).toBeEnabled();
    await page.getByRole("button", { name: "Insert expand block" }).click();
    const summary = (await field.element()).querySelector("details summary");
    expect(summary?.textContent).toBe("Details");
    expect(summary?.hasAttribute("contenteditable")).toBe(false);
  });

  it("freezes the Jira draft during dictation and commits at the saved caret", async () => {
    const actual = await vi.importActual<typeof import("~/speech/useEnvironmentSpeechInput")>(
      "~/speech/useEnvironmentSpeechInput",
    );
    const speechHook = vi.mocked(useEnvironmentSpeechInput);
    const view = () => (
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={{ ...reference, tracker: "jira" as never, scope: "SUP", key: "SUP-14" }}
      />
    );
    let recording = false;
    await speechHook.withImplementation(
      (input) => ({ ...actual.useEnvironmentSpeechInput(input), freezesEditor: recording }),
      async () => {
        await using screen = await render(view());
        const field = page.getByRole("textbox", { name: "Add a comment" });
        await field.click();
        await page.getByRole("button", { name: "Bold" }).click();
        await userEvent.keyboard("Hello");
        await act(async () => {
          const audience = await page.getByRole("button", { name: "Internal note" }).element();
          if (audience instanceof HTMLElement) audience.focus();
        });

        recording = true;
        await screen.rerender(view());
        await expect.element(field).toHaveAttribute("contenteditable", "false");
        await expect.element(page.getByRole("button", { name: "Bold" })).toBeDisabled();
        await act(async () => {
          const editor = await field.element();
          const selection = editor.ownerDocument.getSelection();
          selection?.collapse(editor, 0);
          editor.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        });

        const speech = speechHook.mock.calls.findLast(([input]) =>
          input.ownerKey.startsWith('["issue-comment"'),
        )?.[0];
        expect(speech).toBeDefined();
        await act(() => speech!.commitDraft("world", { start: 5, end: 5 }));
        expect((await field.element()).querySelector("b, strong")?.textContent).toBe("Hello world");
        await expect.element(field).toHaveAttribute("contenteditable", "false");

        recording = false;
        await screen.rerender(view());
        await userEvent.fill(field, "你好");
        await act(() => speech!.commitDraft("世界", { start: 2, end: 2 }));
        await expect.element(field).toHaveTextContent("你好世界");

        await act(async () => {
          const editor = await field.element();
          editor.innerHTML = "<p>Hello<br>ready</p>";
          const lastLine = editor.querySelector("p")?.lastChild;
          if (lastLine) editor.ownerDocument.getSelection()?.collapse(lastLine, 0);
          editor.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        });
        await act(() => speech!.commitDraft("get", { start: 3, end: 3 }));
        const paragraph = (await field.element()).querySelector("p");
        expect(paragraph?.textContent?.replaceAll("\u00a0", " ")).toBe("Helloget ready");
        expect(paragraph?.querySelector("br")).toBeInstanceOf(HTMLBRElement);
      },
    );
  });
});
