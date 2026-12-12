import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueCreateInput,
  type IssueCreateResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { toastManager } from "~/components/ui/toast";
import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  respondToConfirmDialog,
  subscribeConfirmDialogHost,
} from "~/confirmDialog";
import { useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import type { ComposerFileAttachment } from "~/composerDraftStore";
import "~/index.css";

import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { NoteCaptureDialogHost, openNoteCapture } from "./NoteCaptureDialog";

const calls = vi.hoisted(() => ({
  phase: "connected",
  hasThread: true,
  create: vi.fn(),
  update: vi.fn(),
  list: vi.fn(),
  startUpload: vi.fn(),
  retryUpload: vi.fn(),
  releaseUpload: vi.fn(),
  refreshLists: vi.fn(),
}));

const environmentId = EnvironmentId.make("env-notes");
const projectId = ProjectId.make("project-notes");
const serverConfig = {
  environment: { capabilities: { issues: true, fileAttachments: { maxUploadBytes: 1024 } } },
};

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      { environmentId, label: "Workshop", connection: { phase: calls.phase }, serverConfig },
    ],
  })) as never,
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    { environmentId, id: projectId, repositoryIdentity: { owner: "acme", name: "widgets" } },
    {
      environmentId,
      id: ProjectId.make("other-project"),
      repositoryIdentity: { owner: "example", name: "tools" },
    },
  ]) as never,
  useServerConfigs: (() => new Map([[environmentId, serverConfig]])) as never,
}));

vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useHandleNewThread: (() => ({
    activeThread: calls.hasThread ? { environmentId, projectId } : null,
    activeDraftThread: null,
  })) as never,
}));

vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  refreshIssueLists: calls.refreshLists,
  useIssueFilterCandidates: () => ({
    labels: [{ name: "planning", description: null, color: null }],
    assignees: [],
    error: null,
    isPending: false,
    truncated: false,
    assigneeSearch: [],
  }),
}));

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: (command, options) => {
      if (Object.is(command, issueEnvironment.create)) return calls.create as never;
      if (Object.is(command, issueEnvironment.update)) return calls.update as never;
      if (Object.is(command, issueEnvironment.listPage)) return calls.list as never;
      return useAtomCommand(command, options);
    },
  };
});

vi.mock(import("~/lib/attachmentUploadQueue"), async (original) => ({
  ...(await original()),
  startAttachmentUpload: calls.startUpload,
  retryAttachmentUpload: calls.retryUpload,
  releaseAttachmentUpload: calls.releaseUpload,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

const created = AsyncResult.success<IssueCreateResult>({
  key: "2026-12-01-example",
  displayKey: "2026-12-01-example",
  url: "file:///notes/2026-12-01-example.md",
});

const input: IssueCreateInput = {
  projectId,
  tracker: IssueTrackerKind.make("notes"),
  host: "notes",
  scope: "notes",
  title: "Plan the release",
  body: "Check the fixtures.",
  repository: "acme/widgets",
  labels: [],
  assignees: [],
};

const dialog = () => page.getByRole("dialog", { name: "New note" });
const titleField = () => dialog().getByRole("textbox", { name: "Title" });
const bodyField = () => dialog().getByRole("textbox", { name: "Note" });
const saveButton = () => dialog().getByRole("button", { name: /^Save\b/ });
const retryButton = () => dialog().getByRole("button", { name: "Retry", exact: true });

function setup(phase = "connected") {
  calls.phase = phase;
  calls.hasThread = true;
  calls.create.mockReset().mockResolvedValue(created);
  calls.update.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  calls.list.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  calls.startUpload.mockReset();
  calls.retryUpload.mockReset();
  calls.releaseUpload.mockReset();
  calls.refreshLists.mockReset();
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
}

function fill(field: Element, value: string) {
  const prototype = field instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(prototype.prototype, "value")?.set;
  return act(() => {
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function draft() {
  await fill(titleField().element(), input.title);
  await fill(bodyField().element(), input.body);
}

function shortcut(field: Element, modifiers: KeyboardEventInit) {
  return act(() => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...modifiers,
      }),
    );
  });
}

function imageTransfer() {
  const transfer = new DataTransfer();
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAJUlEQVR4nGM4ffsnHEXXnoYjXOIMg1ADMYqQxQejhkEYrCMxHgBs7iEfkspj1AAAAABJRU5ErkJggg==",
    ),
    (character) => character.charCodeAt(0),
  );
  transfer.items.add(new File([png], "diagram.png", { type: "image/png" }));
  return transfer;
}

function addImage(kind: "paste" | "drop") {
  const transfer = imageTransfer();
  const event =
    kind === "paste"
      ? new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true })
      : new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true });
  return act(() => bodyField().element().dispatchEvent(event));
}

function pasteFiles(files: ReadonlyArray<File>) {
  const clipboardData = new DataTransfer();
  for (const file of files) clipboardData.items.add(file);
  return act(() =>
    bodyField()
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      ),
  );
}

function acceptUpload({
  image,
  environmentId,
}: {
  image: ComposerFileAttachment;
  environmentId: EnvironmentId;
}) {
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      [image.id]: { status: "ready", environmentId, attachmentId: "pending-image-1" },
    },
  });
}

async function dismiss(via: "Escape" | "Close" | "outside") {
  if (via === "Escape") await userEvent.keyboard("{Escape}");
  else if (via === "Close") await dialog().getByRole("button", { name: "Close" }).click();
  else {
    const viewport = document.querySelector('[data-slot="dialog-viewport"]')!;
    await page.elementLocator(viewport).click({ position: { x: 2, y: 2 } });
  }
}

describe("NoteCaptureDialog", () => {
  it("focuses a borderless title with accessible names and no visible form labels or header", async () => {
    setup();
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);

    await expect.element(titleField()).toHaveFocus();
    const field = titleField().element();
    expect(getComputedStyle(field).borderTopWidth).toBe("0px");
    expect(getComputedStyle(field.parentElement!).borderTopWidth).toBe("0px");
    expect(field).toHaveAttribute("maxlength", "1024");
    expect(bodyField().element()).toHaveAttribute("maxlength", "65536");
    expect(dialog().element().querySelectorAll("label")).toHaveLength(0);
    await expect
      .element(dialog().getByRole("heading", { name: "New note" }))
      .toHaveClass("sr-only");
    await expect.element(dialog().getByText("Today", { exact: true })).toBeVisible();
    expect(dialog().getByRole("button", { name: "Today" }).query()).toBeNull();
    await expect.element(saveButton()).toBeDisabled();
  });

  it.each([
    {
      name: "Command+Enter in the body",
      field: bodyField,
      modifiers: { metaKey: true },
      platform: "MacIntel",
      hint: "⌘↵",
    },
    {
      name: "Ctrl+Enter in the title",
      field: titleField,
      modifiers: { ctrlKey: true },
      platform: "Linux x86_64",
      hint: "Ctrl+↵",
    },
  ])(
    "creates with all entered fields and closes on $name",
    async ({ field, modifiers, platform, hint }) => {
      setup();
      using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      await using _screen = await render(<NoteCaptureDialogHost />);
      await act(openNoteCapture);
      using toast = vi.spyOn(toastManager, "add");
      await draft();
      expect(dialog().element().querySelector("kbd")?.textContent).toBe(hint);

      await dialog().getByRole("combobox", { name: "Repository: acme/widgets" }).click();
      await page.getByRole("option", { name: "example/tools" }).click();
      await dialog().getByRole("button", { name: "Labels: No labels" }).click();
      await page.getByRole("menuitemcheckbox", { name: "planning" }).click();
      await userEvent.keyboard("{Escape}");
      await expect
        .element(dialog().getByRole("button", { name: "Labels: planning" }))
        .toBeVisible();

      await shortcut(field().element(), modifiers);

      expect(calls.create).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { ...input, repository: "example/tools", labels: ["planning"] },
      });
      await expect.element(dialog()).not.toBeInTheDocument();
      expect(toast).toHaveBeenCalledWith({ type: "success", title: "Note saved" });
      expect(calls.refreshLists).toHaveBeenCalledExactlyOnceWith(environmentId);
    },
  );

  it.each([
    { name: "Shift+Ctrl+Enter", modifiers: { ctrlKey: true, shiftKey: true } },
    { name: "a repeated shortcut", modifiers: { ctrlKey: true, repeat: true } },
    { name: "an IME composition", modifiers: { ctrlKey: true, isComposing: true } },
  ])("does not save on $name", async ({ modifiers }) => {
    setup();
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    await draft();

    await shortcut(titleField().element(), modifiers);

    expect(calls.list).not.toHaveBeenCalled();
    expect(calls.create).not.toHaveBeenCalled();
    await expect.element(titleField()).toHaveValue(input.title);
  });

  it("does not submit the form on plain Enter in the title", async () => {
    setup();
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    await draft();
    await titleField().click();

    await userEvent.keyboard("{Enter}");

    expect(calls.list).not.toHaveBeenCalled();
    expect(calls.create).not.toHaveBeenCalled();
    await expect.element(titleField()).toHaveValue(input.title);
  });

  it("does not create from a whitespace-only title", async () => {
    setup();
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    await fill(titleField().element(), "  ");
    await fill(bodyField().element(), input.body);

    await shortcut(bodyField().element(), { metaKey: true });

    expect(calls.create).not.toHaveBeenCalled();
    await expect.element(saveButton()).toBeDisabled();
  });

  it("uses the capture project's repository when opened outside a thread and lets it be cleared", async () => {
    setup();
    calls.hasThread = false;
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    await fill(titleField().element(), input.title);

    await dialog().getByRole("combobox", { name: "Repository: acme/widgets" }).click();
    await page.getByRole("option", { name: "No repository" }).click();
    await expect
      .element(dialog().getByRole("combobox", { name: "Repository: No repository" }))
      .toBeVisible();
    await saveButton().click();

    expect(calls.create).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        projectId,
        tracker: "notes",
        host: "notes",
        scope: "notes",
        title: "Plan the release",
        body: "",
        labels: [],
        assignees: [],
      },
    });
  });

  it.each(["paste", "drop"] as const)(
    "shows a local thumbnail on %s and sends the uploaded file once",
    async (kind) => {
      setup();
      await using _screen = await render(<NoteCaptureDialogHost />);
      await act(openNoteCapture);
      using revoke = vi.spyOn(URL, "revokeObjectURL");
      await draft();

      await addImage(kind);

      const image = bodyField().element();
      const thumbnail = dialog()
        .getByRole("img", { name: "diagram.png" })
        .element() as HTMLImageElement;
      expect(thumbnail.getAttribute("src")).toMatch(/^blob:/);
      await thumbnail.decode();
      expect(thumbnail.naturalWidth).toBe(16);
      expect(image.compareDocumentPosition(thumbnail) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      expect(calls.startUpload).toHaveBeenCalledOnce();
      const upload = calls.startUpload.mock.calls[0]![0];
      expect(upload.image.file).toMatchObject({ name: "diagram.png", type: "image/png" });
      await expect
        .element(dialog().getByRole("status", { name: "Uploading diagram.png" }))
        .toBeVisible();
      await expect.element(dialog().getByRole("button", { name: "Uploading…" })).toBeDisabled();

      await act(() => acceptUpload(upload));
      await saveButton().click();

      expect(calls.create).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { ...input, attachmentIds: ["pending-image-1"], attachmentNames: ["diagram.png"] },
      });
      await expect.element(dialog()).not.toBeInTheDocument();
      expect(revoke).toHaveBeenCalledExactlyOnceWith(thumbnail.getAttribute("src"));
    },
  );

  it("revokes a removed image and omits its pending upload from the note", async () => {
    setup();
    calls.startUpload.mockImplementation(acceptUpload);
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    using revoke = vi.spyOn(URL, "revokeObjectURL");
    await draft();
    await addImage("paste");
    const thumbnail = dialog().getByRole("img", { name: "diagram.png" });
    const source = thumbnail.element().getAttribute("src");

    await dialog().getByRole("button", { name: "Remove diagram.png" }).click();

    await expect.element(thumbnail).not.toBeInTheDocument();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(source);
    expect(calls.releaseUpload).toHaveBeenCalledExactlyOnceWith(
      calls.startUpload.mock.calls[0]![0].image.id,
    );
    await saveButton().click();
    expect(calls.create).toHaveBeenCalledExactlyOnceWith({ environmentId, input });
  });

  it("opens the native file input from the attachment button", async () => {
    setup();
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    const fileInput = dialog().element().querySelector<HTMLInputElement>('input[type="file"]')!;
    using open = vi.spyOn(fileInput, "click").mockImplementation(() => {});

    await dialog().getByRole("button", { name: "Attach files" }).click();

    expect(open).toHaveBeenCalledOnce();
    await act(() => {
      fileInput.files = imageTransfer().files;
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await expect.element(dialog().getByRole("img", { name: "diagram.png" })).toBeVisible();
    expect(calls.startUpload).toHaveBeenCalledOnce();
  });

  it.each([
    { bytes: 0, error: "'draft.txt' is empty or could not be read." },
    { bytes: 1_024, error: null },
    { bytes: 1_025, error: "'draft.txt' exceeds the 1 KB attachment limit." },
  ])("validates a $bytes-byte attachment against the upload limit", async ({ bytes, error }) => {
    setup();
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);

    await pasteFiles([new File([new Uint8Array(bytes)], "draft.txt", { type: "text/plain" })]);

    if (error === null) {
      expect(calls.startUpload).toHaveBeenCalledOnce();
      expect(calls.startUpload.mock.calls[0]![0].image.file.size).toBe(1_024);
      expect(dialog().getByRole("alert").query()).toBeNull();
    } else {
      expect(calls.startUpload).not.toHaveBeenCalled();
      await expect.element(dialog().getByRole("alert")).toHaveTextContent(error);
    }
  });

  it("keeps twenty files and rejects a twenty-first from the same paste", async () => {
    setup();
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    const files = Array.from(
      { length: 21 },
      (_, index) => new File(["draft"], `draft-${index + 1}.txt`, { type: "text/plain" }),
    );

    await pasteFiles(files);

    expect(calls.startUpload).toHaveBeenCalledTimes(20);
    await expect
      .element(dialog().getByRole("button", { name: "Remove draft-20.txt" }))
      .toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Remove draft-21.txt" }).query()).toBeNull();
    await expect
      .element(dialog().getByRole("alert"))
      .toHaveTextContent("A note can have up to 20 files.");
  });

  it("keeps a failed image visible and blocks saving until its upload is retried", async () => {
    setup();
    calls.startUpload.mockImplementation(({ image }) => {
      useAttachmentUploadStore.setState({
        uploadsByImageId: {
          [image.id]: { status: "failed", environmentId, reason: "Upload refused." },
        },
      });
    });
    calls.retryUpload.mockImplementation(acceptUpload);
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    await draft();
    await addImage("paste");

    await expect.element(dialog().getByRole("img", { name: "diagram.png" })).toBeVisible();
    await expect.element(dialog().getByText("Upload refused.")).toBeVisible();
    await expect.element(saveButton()).toBeDisabled();
    await shortcut(bodyField().element(), { ctrlKey: true });
    expect(calls.create).not.toHaveBeenCalled();

    await dialog().getByRole("button", { name: "Retry upload for diagram.png" }).click();
    await saveButton().click();
    expect(calls.create).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { ...input, attachmentIds: ["pending-image-1"], attachmentNames: ["diagram.png"] },
    });
  });

  it.each(["Escape", "Close", "outside"] as const)(
    "closes an empty editor via %s without asking",
    async (via) => {
      setup();
      using _confirm = { [Symbol.dispose]: subscribeConfirmDialogHost(() => {}) };
      await using _screen = await render(<NoteCaptureDialogHost />);
      await act(openNoteCapture);

      await dismiss(via);

      await expect.element(dialog()).not.toBeInTheDocument();
      expect(readConfirmDialogState()).toEqual({ status: "idle" });
    },
  );

  it.each(["Escape", "Close", "outside"] as const)(
    "asks before discarding content via %s",
    async (via) => {
      setup();
      using _confirm = { [Symbol.dispose]: subscribeConfirmDialogHost(() => {}) };
      await using _screen = await render(<NoteCaptureDialogHost />);
      await act(openNoteCapture);
      using revoke = vi.spyOn(URL, "revokeObjectURL");
      await addImage("paste");
      const source = dialog()
        .getByRole("img", { name: "diagram.png" })
        .element()
        .getAttribute("src");

      await dismiss(via);
      expect(readConfirmDialogState()).toMatchObject({
        status: "confirming",
        variant: "destructive",
        message: "Discard this note?\nWhat you wrote and any attached files will be lost.",
      });
      await act(() => {
        respondToConfirmDialog(false);
        completeConfirmDialogClose();
      });
      await expect.element(dialog().getByRole("img", { name: "diagram.png" })).toBeVisible();
      expect(revoke).not.toHaveBeenCalled();

      await dismiss(via);
      await act(() => {
        respondToConfirmDialog(true);
        completeConfirmDialogClose();
      });
      await expect.element(dialog()).not.toBeInTheDocument();
      expect(revoke).toHaveBeenCalledExactlyOnceWith(source);
    },
  );

  it("disables Save and suppresses duplicate shortcuts or dismissal until creation finishes", async () => {
    setup();
    const response = Promise.withResolvers<typeof created>();
    calls.create.mockReturnValueOnce(response.promise);
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    await draft();

    await saveButton().click();
    await expect.element(dialog().getByRole("button", { name: "Saving…" })).toBeDisabled();
    await shortcut(titleField().element(), { ctrlKey: true });
    await dismiss("Escape");
    expect(calls.create).toHaveBeenCalledExactlyOnceWith({ environmentId, input });
    await expect.element(dialog()).toBeVisible();

    await act(() => response.resolve(created));
    await expect.element(dialog()).not.toBeInTheDocument();
  });

  it.each(["list", "create"] as const)(
    "keeps the draft and offers Retry when %s fails",
    async (command) => {
      setup();
      calls[command].mockResolvedValueOnce(AsyncResult.fail(new Error("Disk is full.")));
      await using _screen = await render(<NoteCaptureDialogHost />);
      await act(openNoteCapture);
      await draft();

      await saveButton().click();

      await expect
        .element(dialog().getByRole("alert").getByText("Disk is full.", { exact: true }))
        .toBeVisible();
      await expect.element(titleField()).toHaveValue(input.title);
      await expect.element(bodyField()).toHaveValue(input.body);
      await expect.element(retryButton()).toBeEnabled();
      expect(calls.create).toHaveBeenCalledTimes(command === "list" ? 0 : 1);

      await retryButton().click();
      await expect.element(dialog()).not.toBeInTheDocument();
      expect(calls.create).toHaveBeenLastCalledWith({ environmentId, input });
      expect(calls.create).toHaveBeenCalledTimes(command === "list" ? 1 : 2);
    },
  );

  it.each(["already listed", "still pending"] as const)(
    "offers Retry exactly at the deadline and recovers the original create when it is %s",
    async (state) => {
      setup();
      const response = Promise.withResolvers<typeof created>();
      calls.create.mockReturnValueOnce(response.promise);
      await using _screen = await render(<NoteCaptureDialogHost />);
      await act(openNoteCapture);
      await draft();
      using _timers = fakeTimers();

      await clickWithFakeTimers(saveButton());
      expect(calls.create).toHaveBeenCalledOnce();
      await act(() => vi.advanceTimersByTimeAsync(29_999));
      expect(retryButton().query()).toBeNull();
      expect(dialog().getByRole("button", { name: "Saving…" }).element()).toBeDisabled();

      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(dialog().getByRole("alert").element().textContent).toContain(
        "The server did not answer.",
      );
      expect(titleField().element()).toHaveValue(input.title);
      expect(bodyField().element()).toHaveValue(input.body);
      if (state === "already listed") {
        calls.list.mockResolvedValueOnce(
          AsyncResult.success({
            entries: [
              {
                tracker: "notes",
                key: "2026-12-01-example",
                title: "Plan the release",
                repository: "acme/widgets",
              },
            ],
          }),
        );
      }

      await clickWithFakeTimers(retryButton());
      expect(calls.create).toHaveBeenCalledExactlyOnceWith({ environmentId, input });
      if (state === "still pending") {
        expect(dialog().getByRole("button", { name: "Saving…" }).element()).toBeDisabled();
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(bodyField().element()).toHaveValue(input.body);
        expect(retryButton().element()).toBeEnabled();
        await clickWithFakeTimers(retryButton());
        expect(calls.create).toHaveBeenCalledTimes(1);
        await act(() => response.resolve(created));
      }
      expect(dialog().query()).toBeNull();
    },
  );

  it("saves the title, label and image changed after a failed try onto the note it created", async () => {
    setup();
    calls.create.mockResolvedValueOnce(AsyncResult.fail(new Error("Reply lost.")));
    calls.startUpload.mockImplementation(acceptUpload);
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    await draft();
    await saveButton().click();
    await expect
      .element(dialog().getByRole("alert").getByText("Reply lost.", { exact: true }))
      .toBeVisible();

    calls.list.mockResolvedValueOnce(
      AsyncResult.success({
        entries: [
          {
            tracker: "notes",
            key: "2026-12-01-example",
            title: input.title,
            repository: "acme/widgets",
          },
        ],
      }),
    );
    await fill(titleField().element(), "Plan the release again");
    await dialog().getByRole("button", { name: "Labels: No labels" }).click();
    await page.getByRole("menuitemcheckbox", { name: "planning" }).click();
    await userEvent.keyboard("{Escape}");
    await addImage("paste");
    await retryButton().click();

    await expect.element(dialog()).not.toBeInTheDocument();
    expect(calls.create).toHaveBeenCalledOnce();
    expect(calls.update).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        projectId,
        tracker: "notes",
        host: "notes",
        scope: "notes",
        key: "2026-12-01-example",
        title: "Plan the release again",
        labels: ["planning"],
        addAttachmentIds: ["pending-image-1"],
        addAttachmentNames: ["diagram.png"],
      },
    });
  });

  it("starts the title, body and footer at the same edge, with equal insets, in the primitive's width", async () => {
    setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    await expect.element(titleField()).toBeVisible();

    const contentLeft = (element: Element) =>
      element.getBoundingClientRect().left + parseFloat(getComputedStyle(element).paddingLeft);
    const popup = dialog().element().getBoundingClientRect();
    const title = titleField().element();
    const chip = dialog()
      .getByRole("combobox", { name: /^Repository:/ })
      .element();
    const save = saveButton().element();

    expect(contentLeft(bodyField().element())).toBeCloseTo(contentLeft(title), 0);
    expect(chip.getBoundingClientRect().left).toBeCloseTo(contentLeft(title), 0);
    const border = getComputedStyle(dialog().element());
    expect(
      title.getBoundingClientRect().top - popup.top - parseFloat(border.borderTopWidth),
    ).toBeCloseTo(
      popup.bottom - save.getBoundingClientRect().bottom - parseFloat(border.borderBottomWidth),
      0,
    );
    expect(popup.width).toBe(512);
  });

  it("can send the first create when the pre-save listing timed out", async () => {
    setup();
    calls.list.mockReturnValueOnce(Promise.withResolvers().promise);
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);
    await draft();
    using _timers = fakeTimers();

    await clickWithFakeTimers(saveButton());
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(calls.create).not.toHaveBeenCalled();
    expect(dialog().getByRole("alert").element().textContent).toContain(
      "The server did not answer.",
    );
    expect(bodyField().element()).toHaveValue(input.body);

    await clickWithFakeTimers(retryButton());
    expect(calls.create).toHaveBeenCalledExactlyOnceWith({ environmentId, input });
    expect(dialog().query()).toBeNull();
  });

  it("shows the reconnect message and no editor for a disconnected current environment", async () => {
    setup("disconnected");
    await using _screen = await render(<NoteCaptureDialogHost />);
    await act(openNoteCapture);

    await expect
      .element(
        dialog().getByText(
          "Notes cannot be saved to Workshop right now. Reconnect it, then try again.",
          { exact: true },
        ),
      )
      .toBeVisible();
    expect(dialog().getByRole("textbox").query()).toBeNull();
    expect(saveButton().query()).toBeNull();
    expect(calls.list).not.toHaveBeenCalled();
    expect(calls.create).not.toHaveBeenCalled();
  });
});
