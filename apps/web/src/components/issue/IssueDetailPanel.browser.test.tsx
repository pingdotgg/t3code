import { EnvironmentId, type IssueDetail } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { toastManager } from "~/components/ui/toast";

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
<<<<<<< HEAD
  comment: vi.fn(async (_value: unknown) => ({ _tag: "Success" })),
  setState: vi.fn(async (_value: unknown): Promise<unknown> => ({ _tag: "Success" })),
  update: vi.fn(async (_value: unknown): Promise<unknown> => ({ _tag: "Success" })),
  snapshot: vi.fn(async (_note: unknown, _signal: AbortSignal) => ({ attachments: [] })),
||||||| 163c174803
  comment: vi.fn(async (_value: unknown) => ({ _tag: "Success" })),
=======
  comment: vi.fn(async (_value: unknown): Promise<AsyncResult.AsyncResult<void, string>> =>
    AsyncResult.success(undefined),
  ),
  update: vi.fn(async (_value: unknown): Promise<AsyncResult.AsyncResult<void, string>> =>
    AsyncResult.success(undefined),
  ),
>>>>>>> 48308f146c
}));
const { noteStates, noteDetail } = vi.hoisted(() => {
  const noteStates = [
    { category: "open", name: "Open" },
    { category: "open", name: "In progress" },
    { category: "closed", name: "Done" },
  ] as const;
  const noteFiles = [
    { name: "trace.log", mimeType: "text/plain", sizeBytes: 2048 },
    { name: "shot.png", mimeType: "image/png", sizeBytes: 512 },
  ];
  const noteDetail = (key: string, current: (typeof noteStates)[number]) =>
    ({
      ...detail,
      attachments: key === "files-note" ? noteFiles : [],
      tracker: "notes",
      host: "notes",
      scope: "notes",
      key,
      displayKey: key,
      title: "Draft the migration",
      url: `file:///notes/${key}.md`,
      state: current,
      states: noteStates,
      repository: "acme/api",
      capabilities: {
        ...detail.capabilities,
        comment: false,
        assignees: false,
        events: false,
        attachments: true,
      },
      viewerPermissions: { ...detail.viewerPermissions, setState: true, comment: false },
    }) as unknown as IssueDetail;
  return { noteStates, noteDetail };
});

vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: ((command, options) =>
      command.label === issueEnvironment.comment.label
        ? state.comment
<<<<<<< HEAD
        : command.label === issueEnvironment.setState.label
          ? state.setState
          : command.label === issueEnvironment.update.label
            ? state.update
            : actual.useAtomCommand(command, options)) as typeof actual.useAtomCommand,
||||||| 163c174803
        : actual.useAtomCommand(command, options)) as typeof actual.useAtomCommand,
=======
        : command.label === issueEnvironment.update.label
          ? state.update
          : actual.useAtomCommand(command, options)) as typeof actual.useAtomCommand,
>>>>>>> 48308f146c
  };
});
<<<<<<< HEAD
vi.mock(import("~/state/notes"), async (original) => ({
  ...(await original()),
  fetchNoteSnapshot: state.snapshot as never,
}));
vi.mock(import("./IssueThreadLinks"), () => ({ IssueThreadLinks: (() => null) as never }));
||||||| 163c174803
vi.mock(import("./IssueThreadLinks"), () => ({ IssueThreadLinks: (() => null) as never }));
=======
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
>>>>>>> 48308f146c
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
  const noteAtoms = new Map(
    [
      ["open-note", noteStates[0]],
      ["done-note", noteStates[2]],
      ["files-note", noteStates[0]],
    ].map(
      ([key, current]) =>
        [key, Atom.make(AsyncResult.success(noteDetail(key as string, current as never)))] as const,
    ),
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
<<<<<<< HEAD
        noteAtoms.get(input.key) ??
        (input.key === "SUP-12" ? serviceDeskAtom : detailAtom)) as never,
||||||| 163c174803
        input.key === "SUP-12" ? serviceDeskAtom : detailAtom) as never,
=======
        input.key === "SUP-12"
          ? serviceDeskAtom
          : input.key === "SUP-13"
            ? otherIssueAtom
            : detailAtom) as never,
>>>>>>> 48308f146c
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
});

const noteReference = (key: string) => ({
  projectId: "project-1" as never,
  tracker: "notes" as never,
  host: "notes",
  scope: "notes",
  key,
});

describe("IssueDetailPanel notes", () => {
  const renderNote = (key: string) =>
    render(<IssueDetailPanel environmentId={"env-1" as never} reference={noteReference(key)} />);

  it("has no external link, comment composer or activity", async () => {
    await using screen = await renderNote("open-note");

    await expect
      .element(screen.getByRole("heading", { name: "Draft the migration" }))
      .toBeVisible();
    expect(screen.container.querySelector("a[href]")).toBeNull();
    expect(screen.getByRole("link").query()).toBeNull();
    expect(page.getByRole("textbox", { name: "Add a comment" }).query()).toBeNull();
    expect(screen.getByText("Activity", { exact: false }).query()).toBeNull();
  });

  it("offers a note that is not done In progress and Done, without Reopen", async () => {
    await using screen = await renderNote("open-note");
    await screen.getByRole("button", { name: "Issue state, Open" }).click();

    await expect.element(page.getByRole("menuitem", { name: "In progress" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Done" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Reopen" }).query()).toBeNull();
  });

  it("draws Open, In progress and Done with three different glyphs", async () => {
    const glyphOf = (element: Element) =>
      [...element.querySelector("svg")!.classList].filter((token) => token.startsWith("lucide-"));
    await using open = await renderNote("open-note");
    const trigger = open.getByRole("button", { name: "Issue state, Open" });
    expect(glyphOf(trigger.element())).toEqual(["lucide-circle"]);
    await trigger.click();
    expect(glyphOf(page.getByRole("menuitem", { name: "In progress" }).element())).toEqual([
      "lucide-circle-dot",
    ]);
    expect(glyphOf(page.getByRole("menuitem", { name: "Done" }).element())).toEqual([
      "lucide-circle-check",
    ]);
  });

  it("draws Reopen with the Open glyph, apart from In progress", async () => {
    const glyphOf = (element: Element) =>
      [...element.querySelector("svg")!.classList].filter((token) => token.startsWith("lucide-"));
    await using done = await renderNote("done-note");
    const trigger = done.getByRole("button", { name: "Issue state, Done" });
    expect(glyphOf(trigger.element())).toEqual(["lucide-circle-check"]);
    await trigger.click();
    expect(glyphOf(page.getByRole("menuitem", { name: "Reopen" }).element())).toEqual([
      "lucide-circle",
    ]);
    expect(glyphOf(page.getByRole("menuitem", { name: "In progress" }).element())).toEqual([
      "lucide-circle-dot",
    ]);
  });

  it("reopens a done note into Open", async () => {
    state.setState.mockClear();
    await using screen = await renderNote("done-note");
    await screen.getByRole("button", { name: "Issue state, Done" }).click();
    expect(page.getByRole("menuitem", { name: "Open", exact: true }).query()).toBeNull();

    await page.getByRole("menuitem", { name: "Reopen" }).click();

    expect(state.setState).toHaveBeenCalledOnce();
    expect(state.setState.mock.calls[0]![0]).toMatchObject({
      input: { key: "done-note", state: "Open" },
    });
  });

  it("keeps the confirmed state and offers Retry when the change is refused", async () => {
    state.setState.mockReset();
    state.setState.mockResolvedValueOnce(AsyncResult.fail(new Error("disk full")));
    const add = vi.spyOn(toastManager, "add");
    try {
      await using screen = await renderNote("open-note");
      await screen.getByRole("button", { name: "Issue state, Open" }).click();
      await page.getByRole("menuitem", { name: "Done" }).click();

      await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
      const toast = add.mock.calls[0]![0] as {
        actionProps: { children: string; onClick: () => void };
      };
      expect(toast.actionProps.children).toBe("Retry");
      await expect.element(screen.getByRole("button", { name: "Issue state, Open" })).toBeVisible();

      state.setState.mockResolvedValue({ _tag: "Success" });
      toast.actionProps.onClick();
      await vi.waitFor(() => expect(state.setState).toHaveBeenCalledTimes(2));
      expect(state.setState.mock.calls[1]![0]).toMatchObject({
        input: { key: "open-note", state: "Done" },
      });
    } finally {
      add.mockRestore();
    }
  });

  it("keeps the confirmed state and offers Retry when the server never answers", async () => {
    state.setState.mockReset();
    state.setState.mockReturnValue(new Promise(() => {}));
    const add = vi.spyOn(toastManager, "add");
    const realSetTimeout = globalThis.setTimeout;
    const timers = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
        realSetTimeout(handler, delay === 30_000 ? 0 : delay, ...args)) as never);
    try {
      await using screen = await renderNote("open-note");
      await screen.getByRole("button", { name: "Issue state, Open" }).click();
      await page.getByRole("menuitem", { name: "Done" }).click();

      await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
      const toast = add.mock.calls[0]![0] as { actionProps: { children: string } };
      expect(toast.actionProps.children).toBe("Retry");
      await expect.element(screen.getByRole("button", { name: "Issue state, Open" })).toBeEnabled();
    } finally {
      timers.mockRestore();
      add.mockRestore();
    }
  });

  it("sets and clears the repository through an update", async () => {
    state.update.mockClear();
    await using screen = await renderNote("open-note");
    await expect.element(screen.getByText("acme/api")).toBeVisible();

    await screen.getByRole("button", { name: "Edit repository" }).click();
    await userEvent.fill(page.getByRole("textbox", { name: "Repository" }), " zed/app ");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledOnce());
    expect(state.update.mock.calls[0]![0]).toMatchObject({
      input: { key: "open-note", repository: "zed/app" },
    });

    await screen.getByRole("button", { name: "Edit repository" }).click();
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(state.update.mock.calls[1]![0]).toMatchObject({ input: { repository: null } });
    expect(
      (state.update.mock.calls[1]![0] as { input: { title?: string } }).input.title,
    ).toBeUndefined();
  });

  it("lists attachments by name and size from the note's own detail, copying nothing", async () => {
    state.snapshot.mockClear();
    await using screen = await renderNote("files-note");
    await expect
      .element(screen.getByRole("heading", { name: "Draft the migration" }))
      .toBeVisible();

    await screen.getByRole("button", { name: "Attachments" }).click();

    await expect.element(screen.getByText("trace.log")).toBeVisible();
    await expect.element(screen.getByText("2.00 KB")).toBeVisible();
    await expect.element(screen.getByText("shot.png")).toBeVisible();
    expect(screen.container.querySelector("img")).toBeNull();
    expect(state.snapshot).not.toHaveBeenCalled();
  });

  it("says so when a note has no attachments", async () => {
    await using screen = await renderNote("open-note");
    await screen.getByRole("button", { name: "Attachments" }).click();
    await expect.element(screen.getByText("No attachments.")).toBeVisible();
  });
});
