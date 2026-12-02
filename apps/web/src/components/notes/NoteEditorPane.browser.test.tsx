import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  IssueOperationError,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type IssueDetail,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { toastManager } from "~/components/ui/toast";
import { composerTargetKey, DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { makeThreadFixture } from "~/test-fixtures";
import type { Thread } from "~/types";
import "~/index.css";

import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";

type CommandResult = AsyncResult.AsyncResult<unknown, unknown>;

const calls = vi.hoisted(() => ({
  update: vi.fn<(input: unknown, options?: { signal: AbortSignal }) => Promise<unknown>>(),
  setState: vi.fn<(input: unknown, options?: { signal: AbortSignal }) => Promise<unknown>>(),
  refreshLists: vi.fn(),
  handleNewThread: vi.fn(),
  startUpload: vi.fn(),
  awaitUploads: vi.fn<(ids: ReadonlyArray<string>) => Promise<void>>(),
  readUpload: vi.fn(),
  releaseUpload: vi.fn(),
  detailAtom: null as unknown as Atom.Atom<AsyncResult.AsyncResult<IssueDetail, unknown>>,
  detailReads: 0,
  shellsAtom: null as unknown as Atom.Writable<ReadonlyArray<Thread>>,
}));
const allowed = Atom.make(true);

vi.mock(import("~/state/issues"), async (original) => {
  const { issueEnvironment, ...actual } = await original();
  return {
    ...actual,
    issueEnvironment: {
      ...issueEnvironment,
      detail: (() => calls.detailAtom) as never,
      update: { ...issueEnvironment.update, permissionAtom: () => allowed },
      setState: { ...issueEnvironment.setState, permissionAtom: () => allowed },
    },
    refreshIssueLists: calls.refreshLists,
  };
});

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    useAtomCommand: ((command, options) => {
      if (command.label === "environment-data:issues:update") return calls.update;
      if (command.label === "environment-data:issues:set-state") return calls.setState;
      return actual.useAtomCommand(command, options);
    }) as typeof actual.useAtomCommand,
  };
});

vi.mock(import("~/state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  calls.shellsAtom = Atom.make<ReadonlyArray<Thread>>([]).pipe(Atom.keepAlive);
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      visibleThreadShellsAtom: calls.shellsAtom as never,
    },
  };
});

vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useHandleNewThread: (() => ({
    activeThread: null,
    activeDraftThread: null,
    defaultProjectRef: scopeProjectRef(environmentId, projectId),
    defaultProjectFallbackReady: true,
    handleNewThread: calls.handleNewThread,
    routeDraftId: null,
    routeThreadRef: null,
  })) as never,
}));

vi.mock(import("~/lib/attachmentUploadQueue"), async (original) => ({
  ...(await original()),
  startAttachmentUpload: calls.startUpload,
  awaitAttachmentUploads: calls.awaitUploads,
  readAttachmentUpload: calls.readUpload,
  releaseAttachmentUpload: calls.releaseUpload,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrls: ((_environmentId: string, resources: ReadonlyArray<{ name: string }>) =>
    resources.map((resource) => `/test-assets/${resource.name}`)) as never,
}));

import { NoteEditorPane } from "./NoteEditorPane";

const environmentId = EnvironmentId.make("env-notes");
const otherEnvironmentId = EnvironmentId.make("env-elsewhere");
const projectId = ProjectId.make("project-notes");
const key = "2026-12-01-release";
const reference = {
  projectId,
  tracker: IssueTrackerKind.make("notes"),
  host: "notes",
  scope: "notes",
  key,
};
const ok: CommandResult = AsyncResult.success(undefined);
const refused: CommandResult = AsyncResult.fail(new Error("disk full"));

function detail(overrides: Partial<IssueDetail> = {}): IssueDetail {
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    title: "Ship the release notes",
    url: `file:///notes/${key}.md`,
    state: { category: "open", name: "Open" },
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
    closedAt: null,
    author: null,
    assignees: [],
    labels: [{ name: "release", color: null, description: null }],
    commentCount: 0,
    repository: "mayberuk/rucode",
    projectId,
    projectTitle: "rucode",
    writable: true,
    capabilities: {
      comment: false,
      edit: true,
      labels: true,
      assignees: false,
      reactions: false,
      attachments: true,
    },
    viewerPermissions: {
      comment: false,
      edit: true,
      labels: true,
      assignees: false,
      setState: true,
    },
    states: [
      { category: "open", name: "Open" },
      { category: "open", name: "In progress" },
      { category: "closed", name: "Done" },
    ],
    viewer: null,
    body: "Draft the summary.",
    attachments: [],
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
    ...overrides,
  } as IssueDetail;
}

function setup(initial: AsyncResult.AsyncResult<IssueDetail, unknown>) {
  calls.update.mockReset().mockResolvedValue(ok);
  calls.setState.mockReset().mockResolvedValue(ok);
  calls.refreshLists.mockReset();
  calls.handleNewThread.mockReset();
  calls.startUpload.mockReset();
  calls.awaitUploads.mockReset().mockResolvedValue(undefined);
  calls.readUpload.mockReset();
  calls.releaseUpload.mockReset();
  calls.detailReads = 0;
  const source = Atom.make(initial).pipe(Atom.keepAlive);
  calls.detailAtom = Atom.make((get) => {
    calls.detailReads += 1;
    return get(source);
  });
  const registry = AtomRegistry.make();
  registry.set(calls.shellsAtom, []);
  const onClose = vi.fn();
  return {
    registry,
    onClose,
    setDetail: (next: AsyncResult.AsyncResult<IssueDetail, unknown>) =>
      act(() => registry.set(source, next)),
    render: () =>
      render(
        <RegistryContext value={registry}>
          <NoteEditorPane
            environmentId={environmentId}
            projectId={projectId}
            noteKey={key}
            now={new Date("2026-12-01T10:00:00.000Z")}
            repositoryOptions={["acme/widgets", "mayberuk/rucode"]}
            labelOptions={["docs", "release"]}
            onClose={onClose}
          />
        </RegistryContext>,
      ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

const titleField = () => page.getByRole("textbox", { name: "Title", exact: true });
const bodyField = () => page.getByRole("textbox", { name: "Note", exact: true });
const saveStatus = () => page.getByRole("status");

function typeInto(element: Element, value: string) {
  return act(() => {
    const field = element as HTMLInputElement | HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set;
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function draftChips(target: Parameters<typeof composerTargetKey>[0]) {
  return (
    useComposerDraftStore.getState().draftsByThreadKey[composerTargetKey(target)]?.noteContexts ??
    []
  );
}

function updateInputs() {
  return calls.update.mock.calls.map(([input]) => (input as { input: unknown }).input);
}

describe("NoteEditorPane autosave", () => {
  it("saves only the changed body 800 ms after the last keystroke, then reads Saved", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using _timers = fakeTimers();
    await using _screen = await pane.render();
    expect(titleField().element()).toHaveValue("Ship the release notes");

    await typeInto(bodyField().element(), "Draft the summary. Add");
    await act(() => vi.advanceTimersByTimeAsync(400));
    await typeInto(bodyField().element(), "Draft the summary. Add links.");
    await act(() => vi.advanceTimersByTimeAsync(799));
    expect(calls.update).not.toHaveBeenCalled();
    expect(saveStatus().element().textContent).toBe("Saving…");

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(updateInputs()).toEqual([{ ...reference, body: "Draft the summary. Add links." }]);
    expect(saveStatus().element().textContent).toBe("Saved");
    expect(calls.refreshLists).toHaveBeenCalledWith(environmentId);
  });

  it("saves the title at once when the field loses focus", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using _timers = fakeTimers();
    await using _screen = await pane.render();
    const title = titleField().element() as HTMLInputElement;

    await act(() => title.focus());
    await typeInto(title, "Ship the release");
    await act(() => title.blur());
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(updateInputs()).toEqual([{ ...reference, title: "Ship the release" }]);
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(calls.update).toHaveBeenCalledOnce();
  });

  it("never sends a cleared title and marks the field invalid", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using _timers = fakeTimers();
    await using _screen = await pane.render();

    await typeInto(titleField().element(), "   ");
    await act(() => vi.advanceTimersByTimeAsync(800));

    expect(calls.update).not.toHaveBeenCalled();
    expect(titleField().element().getAttribute("aria-invalid")).toBe("true");
    expect(page.getByText("A note needs a title.").query()).not.toBeNull();
  });

  describe("a note titled by its generated id", () => {
    const generatedKey = "2026-12-02-n0t1tl06";
    const untitledField = () => page.getByRole("textbox", { name: "Untitled note", exact: true });

    it("shows an empty field with the Untitled note placeholder and sends nothing on leaving", async () => {
      using pane = setup(
        AsyncResult.success(
          detail({ key: generatedKey, displayKey: generatedKey, title: generatedKey }),
        ),
      );
      using _timers = fakeTimers();
      await using screen = await pane.render();
      const field = untitledField().element() as HTMLInputElement;

      expect(field).toHaveValue("");
      expect(field.placeholder).toBe("Untitled note");
      expect(screen.getByRole("article", { name: "Untitled note" }).query()).not.toBeNull();
      expect(screen.container.textContent).not.toContain(generatedKey);
      expect(field.getAttribute("aria-invalid")).toBeNull();

      await act(() => field.focus());
      await act(() => field.blur());
      await act(() => vi.advanceTimersByTimeAsync(800));
      await screen.unmount();

      expect(calls.update).not.toHaveBeenCalled();
    });

    it("stays untitled and valid after a character is typed and deleted, sending nothing", async () => {
      using pane = setup(
        AsyncResult.success(
          detail({ key: generatedKey, displayKey: generatedKey, title: generatedKey }),
        ),
      );
      using _timers = fakeTimers();
      await using screen = await pane.render();
      const field = untitledField().element() as HTMLInputElement;

      await act(() => field.focus());
      await typeInto(field, "a");
      await typeInto(field, "");
      await act(() => vi.advanceTimersByTimeAsync(800));

      expect(field).toHaveValue("");
      expect(field.placeholder).toBe("Untitled note");
      expect(field.getAttribute("aria-invalid")).toBeNull();
      expect(screen.getByText("A note needs a title.").query()).toBeNull();
      expect(calls.update).not.toHaveBeenCalled();
    });

    it("saves the title typed into it", async () => {
      using pane = setup(
        AsyncResult.success(
          detail({ key: generatedKey, displayKey: generatedKey, title: generatedKey }),
        ),
      );
      using _timers = fakeTimers();
      await using _screen = await pane.render();
      const field = untitledField().element() as HTMLInputElement;

      await act(() => field.focus());
      await typeInto(field, "Fix the retry copy");
      await act(() => field.blur());
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(updateInputs()).toEqual([{ ...reference, title: "Fix the retry copy" }]);
      expect(field).toHaveValue("Fix the retry copy");
    });
  });

  it("keeps a refused edit, reads Not saved, and Retry sends it again", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using _timers = fakeTimers();
    await using _screen = await pane.render();
    calls.update.mockResolvedValueOnce(refused);

    await typeInto(bodyField().element(), "Kept after a refusal");
    await act(() => vi.advanceTimersByTimeAsync(800));

    expect(saveStatus().element().textContent).toBe("Not saved");
    expect(bodyField().element()).toHaveValue("Kept after a refusal");
    await clickWithFakeTimers(page.getByRole("button", { name: "Retry", exact: true }));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(updateInputs()).toEqual([
      { ...reference, body: "Kept after a refusal" },
      { ...reference, body: "Kept after a refusal" },
    ]);
    expect(saveStatus().element().textContent).toBe("Saved");
  });

  it("reads Not saved when the save gets no answer by the deadline", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using _timers = fakeTimers();
    await using _screen = await pane.render();
    calls.update.mockReturnValueOnce(new Promise(() => {}));

    await typeInto(bodyField().element(), "Waiting on the server");
    await act(() => vi.advanceTimersByTimeAsync(800 + 29_999));
    expect(saveStatus().element().textContent).toBe("Saving…");

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(saveStatus().element().textContent).toBe("Not saved");
    expect(bodyField().element()).toHaveValue("Waiting on the server");
  });

  it("sends a pending edit when the pane goes away", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using _timers = fakeTimers();
    const screen = await pane.render();

    await typeInto(bodyField().element(), "Saved on the way out");
    await screen.unmount();
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(updateInputs()).toEqual([{ ...reference, body: "Saved on the way out" }]);
    await screen[Symbol.asyncDispose]();
  });

  describe("an edit sent on the way out that fails", () => {
    async function leaveWith(failure: () => Promise<unknown>) {
      using add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
      using pane = setup(AsyncResult.success(detail()));
      using _timers = fakeTimers();
      const screen = await pane.render();
      calls.update.mockImplementationOnce(failure);

      await typeInto(bodyField().element(), "Edited offline");
      await screen.unmount();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      await screen[Symbol.asyncDispose]();
      return add.mock.calls.map(([toast]) => toast);
    }

    it("offers a toast with Retry that sends the held edit again", async () => {
      using add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
      using pane = setup(AsyncResult.success(detail()));
      using _timers = fakeTimers();
      const screen = await pane.render();
      calls.update.mockResolvedValueOnce(refused);

      await typeInto(bodyField().element(), "Edited offline");
      await screen.unmount();
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(add).toHaveBeenCalledOnce();
      const toast = add.mock.calls[0]![0];
      expect(toast).toMatchObject({
        type: "error",
        title: "A change to a note was not saved",
        description: "disk full",
        actionProps: { children: "Retry" },
      });
      expect(calls.update).toHaveBeenCalledOnce();

      await act(async () => toast.actionProps!.onClick!({} as never));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(updateInputs()).toEqual([
        { ...reference, body: "Edited offline" },
        { ...reference, body: "Edited offline" },
      ]);
      expect(calls.refreshLists).toHaveBeenCalledWith(environmentId);
      expect(add).toHaveBeenCalledOnce();
      await screen[Symbol.asyncDispose]();
    });

    it("offers Retry again when the retry fails too", async () => {
      using add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
      using pane = setup(AsyncResult.success(detail()));
      using _timers = fakeTimers();
      const screen = await pane.render();
      calls.update.mockResolvedValueOnce(refused).mockResolvedValueOnce(refused);

      await typeInto(titleField().element(), "Renamed offline");
      await screen.unmount();
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(async () => add.mock.calls[0]![0].actionProps!.onClick!({} as never));
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(add).toHaveBeenCalledTimes(2);
      expect(updateInputs()).toEqual([
        { ...reference, title: "Renamed offline" },
        { ...reference, title: "Renamed offline" },
      ]);
      await screen[Symbol.asyncDispose]();
    });

    it("says the server did not answer when the save outlives the deadline", async () => {
      const toasts = await leaveWith(() => new Promise(() => {}));
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({
        type: "error",
        description: "The server did not answer.",
        actionProps: { children: "Retry" },
      });
    });

    it("stays quiet when the save on the way out succeeds", async () => {
      const toasts = await leaveWith(async () => ok);
      expect(toasts).toEqual([]);
    });
  });

  it("reads Not saved with an alert icon and a fixed sentence in a tooltip", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using _timers = fakeTimers();
    await using _screen = await pane.render();
    const serverPath = "/home/someone/.t3/notes/.2026-12-01-abcd.md.gqit61.tmp";
    calls.update.mockResolvedValueOnce(
      AsyncResult.fail(
        new Error(
          `Issue operation update failed: PermissionDenied: FileSystem.writeFile (${serverPath})`,
        ),
      ),
    );

    await typeInto(bodyField().element(), "Kept");
    await act(() => vi.advanceTimersByTimeAsync(800));

    const status = saveStatus().element();
    expect(status.textContent).toBe("Not saved");
    const icon = status.querySelector("svg")!;
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(getComputedStyle(icon).width).toBe("12px");
    expect(status.firstElementChild).toBe(icon);
    await act(() => saveStatus().hover());
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await expect
      .element(
        page.getByText(
          "The last change was not saved. Check that the notes folder can be written, then try again.",
          { exact: true },
        ),
      )
      .toBeVisible();
    expect(document.body.textContent).not.toContain("/home/someone");
    expect(document.body.textContent).not.toContain("gqit61");
    expect(document.body.textContent).not.toContain("Issue operation");
    expect(page.getByRole("button", { name: "Retry", exact: true }).query()).not.toBeNull();
  });

  it("says the server did not answer in the tooltip when the save outlives the deadline", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using _timers = fakeTimers();
    await using _screen = await pane.render();
    calls.update.mockReturnValueOnce(new Promise(() => {}));

    await typeInto(bodyField().element(), "Kept");
    await act(() => vi.advanceTimersByTimeAsync(800 + 30_000));
    await act(() => saveStatus().hover());
    await act(() => vi.advanceTimersByTimeAsync(2_000));

    await expect
      .element(page.getByText("The server did not answer.", { exact: true }))
      .toBeVisible();
  });
});

describe("NoteEditorPane metadata", () => {
  it("sets the note to the state picked in the metadata line", async () => {
    using pane = setup(AsyncResult.success(detail()));
    await using screen = await pane.render();

    await screen.getByRole("combobox", { name: "State: Open" }).click();
    await page.getByRole("option", { name: "Done" }).click();

    await vi.waitFor(() =>
      expect(calls.setState).toHaveBeenCalledWith(
        { environmentId, input: { ...reference, state: "Done" } },
        { signal: expect.any(AbortSignal) },
      ),
    );
    await expect.element(screen.getByRole("combobox", { name: "State: Done" })).toBeVisible();
  });

  it("offers Reopen for a closed note", async () => {
    using pane = setup(
      AsyncResult.success(detail({ state: { category: "closed", name: "Done" } })),
    );
    await using screen = await pane.render();

    await screen.getByRole("combobox", { name: "State: Done" }).click();
    await page.getByRole("option", { name: "Reopen" }).click();

    await vi.waitFor(() =>
      expect(calls.setState).toHaveBeenCalledWith(
        { environmentId, input: { ...reference, state: "Open" } },
        { signal: expect.any(AbortSignal) },
      ),
    );
  });

  it("draws Reopen, In progress and Done with three different glyphs", async () => {
    using pane = setup(
      AsyncResult.success(detail({ state: { category: "closed", name: "Done" } })),
    );
    await using screen = await pane.render();

    await screen.getByRole("combobox", { name: "State: Done" }).click();
    const glyphOf = (name: string) =>
      [...page.getByRole("option", { name }).element().querySelector("svg")!.classList].filter(
        (token) => token.startsWith("lucide-"),
      );
    expect(glyphOf("Reopen")).toEqual(["lucide-circle"]);
    expect(glyphOf("In progress")).toEqual(["lucide-circle-dot"]);
    expect(glyphOf("Done")).toEqual(["lucide-circle-check"]);
  });

  it.each([
    ["Open", { category: "open", name: "Open" }, "lucide-circle"],
    ["In progress", { category: "open", name: "In progress" }, "lucide-circle-dot"],
    ["Done", { category: "closed", name: "Done" }, "lucide-circle-check"],
  ] as const)(
    "draws the state trigger of a %s note with its own glyph",
    async (name, state, glyph) => {
      using pane = setup(AsyncResult.success(detail({ state })));
      await using screen = await pane.render();

      const trigger = screen.getByRole("combobox", { name: `State: ${name}` }).element();
      expect(
        [...trigger.querySelector("svg")!.classList].filter((token) => token.startsWith("lucide-")),
      ).toEqual([glyph]);
    },
  );

  it("saves a picked repository at once", async () => {
    using pane = setup(AsyncResult.success(detail()));
    await using screen = await pane.render();

    await screen.getByRole("combobox", { name: "Repository: mayberuk/rucode" }).click();
    await page.getByRole("option", { name: "acme/widgets" }).click();

    await vi.waitFor(() =>
      expect(updateInputs()).toEqual([{ ...reference, repository: "acme/widgets" }]),
    );
  });
});

describe("NoteEditorPane images", () => {
  it("uploads a pasted image, adds it to the note, and shows its thumbnail", async () => {
    using pane = setup(AsyncResult.success(detail(), { timestamp: 1 }));
    await using screen = await pane.render();
    const uploaded = Promise.withResolvers<void>();
    calls.awaitUploads.mockReturnValueOnce(uploaded.promise);
    calls.readUpload.mockReturnValue({
      status: "ready",
      environmentId,
      attachmentId: "pending-upload-1",
    });

    const clipboard = new DataTransfer();
    clipboard.items.add(new File(["png-bytes"], "sketch.png", { type: "image/png" }));
    await act(() =>
      bodyField()
        .element()
        .dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true })),
    );

    expect(calls.startUpload).toHaveBeenCalledOnce();
    await expect
      .element(screen.getByRole("status", { name: "Uploading sketch.png" }))
      .toBeInTheDocument();

    await act(() => uploaded.resolve());
    await vi.waitFor(() =>
      expect(updateInputs()).toEqual([
        {
          ...reference,
          addAttachmentIds: ["pending-upload-1"],
          addAttachmentNames: ["sketch.png"],
        },
      ]),
    );
    expect(calls.refreshLists).toHaveBeenCalledWith(environmentId);

    await pane.setDetail(
      AsyncResult.success(
        detail({ attachments: [{ name: "sketch.png", mimeType: "image/png", sizeBytes: 9 }] }),
        { timestamp: 2 },
      ),
    );
    await expect
      .element(screen.getByRole("img", { name: "sketch.png" }))
      .toHaveAttribute("src", "/test-assets/sketch.png");
    expect(screen.getByRole("status", { name: "Uploading sketch.png" }).query()).toBeNull();
  });

  it("removes a thumbnail's file from the note", async () => {
    using pane = setup(
      AsyncResult.success(
        detail({
          attachments: [
            { name: "sketch.png", mimeType: "image/png", sizeBytes: 9 },
            { name: "wiring.png", mimeType: "image/png", sizeBytes: 9 },
          ],
        }),
      ),
    );
    await using screen = await pane.render();

    await screen.getByRole("button", { name: "Remove wiring.png" }).click();

    await vi.waitFor(() =>
      expect(updateInputs()).toEqual([{ ...reference, removeAttachmentNames: ["wiring.png"] }]),
    );
    expect(screen.getByRole("img", { name: "wiring.png" }).query()).toBeNull();
    await expect.element(screen.getByRole("img", { name: "sketch.png" })).toBeVisible();
  });
});

describe("NoteEditorPane thread actions", () => {
  const chip = {
    environmentId,
    projectId,
    tracker: "notes",
    host: "notes",
    scope: "notes",
    key,
    title: "Ship the release notes",
  };

  it("attaches the note to the most recently active thread in its environment", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using add = vi.spyOn(toastManager, "add").mockReturnValue("attached");
    const recent = "2026-12-01T09:50:00.000Z";
    const older = "2026-12-01T08:00:00.000Z";
    const newest = "2026-12-01T09:59:00.000Z";
    const thread = (
      id: string,
      title: string,
      at: string,
      extra: { environmentId?: EnvironmentId; archivedAt?: string } = {},
    ) =>
      makeThreadFixture({
        environmentId: extra.environmentId ?? environmentId,
        projectId,
        id: ThreadId.make(id),
        title,
        createdAt: at,
        updatedAt: at,
        latestUserMessageAt: at,
        archivedAt: extra.archivedAt ?? null,
      });
    pane.registry.set(calls.shellsAtom, [
      thread("older", "Older pass", older),
      thread("target", "Release checklist", recent),
      thread("archived", "Archived pass", newest, { archivedAt: newest }),
      thread("remote", "Relay work", newest, { environmentId: otherEnvironmentId }),
    ]);
    await using screen = await pane.render();

    await screen.getByRole("button", { name: "Attach to current thread" }).click();

    expect(draftChips(scopeThreadRef(environmentId, ThreadId.make("target")))).toEqual([chip]);
    expect(draftChips(scopeThreadRef(environmentId, ThreadId.make("older")))).toEqual([]);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "success",
        title: "Added to composer in Release checklist",
        actionProps: expect.objectContaining({ children: "Open thread" }),
      }),
    );
  });

  it("warns and changes no draft when the environment has no thread", async () => {
    using pane = setup(AsyncResult.success(detail()));
    using add = vi.spyOn(toastManager, "add").mockReturnValue("no-thread");
    pane.registry.set(calls.shellsAtom, [
      makeThreadFixture({
        environmentId: otherEnvironmentId,
        projectId,
        id: ThreadId.make("remote"),
        title: "Relay work",
      }),
    ]);
    await using screen = await pane.render();
    const draftsBefore = useComposerDraftStore.getState().draftsByThreadKey;

    await screen.getByRole("button", { name: "Attach to current thread" }).click();

    expect(useComposerDraftStore.getState().draftsByThreadKey).toBe(draftsBefore);
    expect(add).toHaveBeenCalledExactlyOnceWith({
      type: "warning",
      title: "No thread to attach to in this environment",
    });
  });

  it("opens a new thread draft carrying the note's chip", async () => {
    using pane = setup(AsyncResult.success(detail()));
    const draftId = DraftId.make("draft-from-note");
    calls.handleNewThread.mockResolvedValue({ draftId });
    await using screen = await pane.render();

    await screen.getByRole("button", { name: "Start thread" }).click();

    await vi.waitFor(() => expect(draftChips(draftId)).toEqual([chip]));
    expect(calls.handleNewThread).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(environmentId, projectId),
      { prompt: expect.stringContaining("Ship the release notes") },
    );
  });
});

describe("NoteEditorPane states", () => {
  it("shows the pane skeleton while the note loads, then the editable note", async () => {
    using pane = setup(AsyncResult.initial(true));
    await using screen = await pane.render();

    await expect.element(screen.getByRole("status", { name: "Loading note" })).toBeVisible();
    expect(titleField().query()).toBeNull();

    await pane.setDetail(AsyncResult.success(detail()));
    await expect.element(titleField()).toHaveValue("Ship the release notes");
    await expect.element(bodyField()).toHaveValue("Draft the summary.");
    expect(screen.getByRole("status", { name: "Loading note" }).query()).toBeNull();
  });

  it("shows a failed read with a Retry that reads the note again", async () => {
    using pane = setup(AsyncResult.fail(new Error("Connection lost")));
    await using screen = await pane.render();

    await expect.element(screen.getByText("Could not load this note")).toBeVisible();
    await expect.element(screen.getByText("Connection lost")).toBeVisible();
    const reads = calls.detailReads;
    await screen.getByRole("button", { name: "Retry" }).click();
    expect(calls.detailReads).toBeGreaterThan(reads);
  });

  it("says a note that no longer exists is gone, with a way back to the list", async () => {
    using pane = setup(
      AsyncResult.fail(
        new IssueOperationError({
          operation: "detail",
          detail: "There is no note by that key.",
          reason: "not-found",
        }),
      ),
    );
    await using screen = await pane.render();

    await expect.element(screen.getByText("This note is gone")).toBeVisible();
    expect(screen.getByText("Could not load this note").query()).toBeNull();
    await screen.getByRole("button", { name: "Back to notes" }).click();
    expect(pane.onClose).toHaveBeenCalledOnce();
  });
});
