import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  IssueTrackerKind,
  MessageId,
  ProjectId,
  ThreadId,
  type ComposerContextRecord,
  type ScopedThreadRef,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import type { ComponentProps, ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { buildMessageContext } from "~/lib/composerContextRecords";
import { formatInlineContextReference } from "~/lib/composerContextReferences";
import { noteContextReference, noteSnapshotRecords, type NoteChipRef } from "~/lib/noteContext";
import { environmentThreadShells } from "~/state/threads";
import type { ChatImageAttachment } from "~/types";
import { act, fakeTimers, render, type RenderOptions } from "../../../test/render";
import { BranchToolbarBranchSelector } from "../BranchToolbarBranchSelector";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import type { NotePreviewData, NotePreviewImage } from "./notePreview/notePreviewData";
import { UserMessageRow } from "./TimelineUserMessageRow";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";
import { UserMessageContextReferenceChip } from "./UserMessageContextChips";

const title = "Review the publishing checklist";
const referenceLabel = "Publishing checklist draft";
const body = "Confirm a fresh installation before publishing.";
const repository = "acme/widgets";
const sentAt = "2026-06-18T13:07:00.000Z";
const pixel = "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==";
const environmentId = EnvironmentId.make("local");
const noteRef: NoteChipRef = {
  environmentId,
  projectId: ProjectId.make("widgets"),
  tracker: "notes",
  host: "notes.example.test",
  scope: "acme/widgets",
  key: "publishing-checklist",
  title: referenceLabel,
};
const threadRef: ScopedThreadRef = {
  environmentId,
  threadId: ThreadId.make("publishing-thread"),
};
const linkedNote: ThreadIssueLink = {
  tracker: IssueTrackerKind.make("notes"),
  host: noteRef.host,
  scope: noteRef.scope,
  key: noteRef.key,
  projectId: ProjectId.make("linked-widgets"),
  title,
  source: "manual",
  displayKey: "17",
  linkedAt: sentAt,
  url: "/notes/publishing-checklist",
};
const otherScope = { ...linkedNote, scope: "acme/other", projectId: ProjectId.make("other") };
const reference = noteContextReference(noteRef);
const copyMarkdown = formatInlineContextReference(reference);
const preview = {
  key: noteRef.key,
  title,
  state: { category: "open", name: "In progress" },
  repository,
  body,
  truncated: false,
  images: [],
  sentAt,
} satisfies NotePreviewData;
const shared: Partial<TimelineRowSharedState> = {
  activeThreadEnvironmentId: environmentId,
  resolvedTheme: "light",
  timestampFormat: "24-hour",
  skills: [],
  onFileOpen: () => {},
  onImageExpand: () => {},
};
const previewPopups = () => document.querySelectorAll('[data-slot="preview-card-popup"]');

interface ThreadFixture {
  threadRef: ScopedThreadRef | null;
  issues?: ReadonlyArray<ThreadIssueLink>;
}

async function renderWithThread(ui: ReactNode, thread?: ThreadFixture, options?: RenderOptions) {
  if (!thread?.threadRef || thread.issues === undefined) return render(ui, options);

  const shellAtom = environmentThreadShells.quietThreadShellAtom(thread.threadRef);
  const shell = {
    id: thread.threadRef.threadId,
    environmentId: thread.threadRef.environmentId,
    projectId: ProjectId.make("thread-project"),
    branch: "main",
    worktreePath: null,
    pullRequests: [],
    issues: thread.issues,
  } satisfies Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "projectId" | "branch" | "worktreePath" | "pullRequests" | "issues"
  >;
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(
    AtomRegistry.make({
      initialValues: [[shellAtom, shell, { skipInitialRun: true }]],
    }),
    (registry) => registry.dispose(),
  );
  stack.defer(registry.mount(shellAtom));
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={registry}>{ui}</RegistryContext.Provider>,
      options,
    ),
  );
  const lifetime = stack.move();
  return { ...screen, [Symbol.asyncDispose]: () => lifetime.disposeAsync() };
}

function renderChip(
  props: Pick<
    ComponentProps<typeof UserMessageContextReferenceChip>,
    "notePreview" | "noteRecordPresent" | "sentNote"
  >,
  thread?: ThreadFixture,
) {
  return renderWithThread(
    <TimelineRowCtx
      value={{ ...shared, threadRef: thread?.threadRef ?? null } as TimelineRowSharedState}
    >
      <SharedTooltipProvider>
        <UserMessageContextReferenceChip
          reference={reference}
          record={undefined}
          annotationImage={null}
          attachment={null}
          onExpandImage={() => {}}
          onExpandVideo={() => {}}
          onOpenFile={() => {}}
          {...props}
        />
        <button type="button">Next item</button>
      </SharedTooltipProvider>
    </TimelineRowCtx>,
    thread,
  );
}

function renderMessage(
  records: ReadonlyArray<ComposerContextRecord>,
  attachments: ReadonlyArray<ChatImageAttachment> = [],
  text = copyMarkdown,
  thread?: ThreadFixture,
) {
  const container = document.createElement("div");
  container.style.setProperty("--context-chip-note", "#7a5a00");
  container.style.setProperty("--context-chip-message", "#0000ff");
  return renderWithThread(
    <TimelineRowCtx
      value={{ ...shared, threadRef: thread?.threadRef ?? null } as TimelineRowSharedState}
    >
      <SharedTooltipProvider>
        <UserMessageRow
          row={{
            kind: "message",
            id: "row",
            createdAt: "2026-06-18T13:12:00.000Z",
            showAssistantMeta: false,
            showAssistantCopyButton: false,
            assistantCopyStreaming: false,
            message: {
              context: { version: 1, records },
              id: MessageId.make("message"),
              role: "user",
              text,
              attachments,
              runId: null,
              streaming: false,
              createdAt: sentAt,
              updatedAt: "2026-06-18T13:32:00.000Z",
            },
          }}
        />
      </SharedTooltipProvider>
    </TimelineRowCtx>,
    thread,
    { container },
  );
}

async function focusChip(element: Element) {
  await act(() => (element as HTMLElement).focus());
  await act(() => vi.advanceTimersByTimeAsync(350));
}

it("keeps the sent preview available when only another scope has a linked note", async () => {
  const { note } = noteSnapshotRecords(noteRef, {
    title,
    state: preview.state,
    repository,
    body,
    attachments: [],
  });
  await using screen = await renderMessage([note], [], copyMarkdown, {
    threadRef,
    issues: [otherScope],
  });
  using _timers = fakeTimers();
  await focusChip(screen.getByRole("button", { name: `Note, ${title}` }).element());

  const card = page.elementLocator(previewPopups()[0]!);
  expect(card.getByText(body, { exact: true }).element()).toBeInTheDocument();
  expect(card.getByRole("link", { name: "Open note" }).query()).toBeNull();
});

it.each([
  { name: "missing host", identity: { host: undefined } },
  { name: "malformed scope", identity: { scope: 42 } },
])("keeps a sent snapshot preview with $name", async ({ identity }) => {
  const { note } = noteSnapshotRecords(noteRef, {
    title,
    state: preview.state,
    repository,
    body,
    attachments: [],
  });
  const record = { ...note, payload: { ...(note.payload as object), ...identity } };
  await using screen = await renderMessage([record], [], copyMarkdown, {
    threadRef,
    issues: [linkedNote],
  });
  using _timers = fakeTimers();
  await focusChip(screen.getByRole("button", { name: `Note, ${title}` }).element());

  const card = page.elementLocator(previewPopups()[0]!);
  expect(card.getByText(body, { exact: true }).element()).toBeInTheDocument();
  expect(card.getByRole("link", { name: "Open note" }).query()).toBeNull();
});

it.each([
  { name: "no sent identity", thread: { threadRef, issues: [linkedNote] }, sentNote: undefined },
  { name: "no thread shell", thread: { threadRef }, sentNote: noteRef },
  { name: "no thread ref", thread: { threadRef: null }, sentNote: noteRef },
])("opens the preview without an action with $name", async ({ thread, sentNote }) => {
  await using screen = await renderChip(
    { notePreview: preview, noteRecordPresent: true, ...(sentNote ? { sentNote } : {}) },
    thread,
  );
  using _timers = fakeTimers();
  await focusChip(screen.getByRole("button", { name: `Note, ${title}` }).element());

  const card = page.elementLocator(previewPopups()[0]!);
  expect(card.getByText(body, { exact: true }).element()).toBeInTheDocument();
  expect(card.getByRole("link", { name: "Open note" }).query()).toBeNull();
});

it("renders the snapshot title with the icon inheriting the chip's message ink inside the sent message bubble", async () => {
  const { note } = noteSnapshotRecords(noteRef, {
    title,
    state: preview.state,
    repository,
    body,
    attachments: [],
  });
  await using screen = await renderMessage([note]);
  using _timers = fakeTimers();
  const chip = screen.getByRole("button", { name: `Note, ${title}` }).element();

  expect(chip).toHaveTextContent(title);
  expect(chip).toHaveAttribute("data-slot", "context-chip");
  expect(chip).toHaveAttribute("data-markdown-copy", copyMarkdown);
  expect(chip).not.toHaveAttribute("data-context-unresolved");
  expect(getComputedStyle(chip).color).toBe("rgb(0, 0, 255)");
  expect(getComputedStyle(chip.querySelector(".lucide-notebook-pen")!).color).toBe(
    "rgb(0, 0, 255)",
  );

  await focusChip(chip);
  expect(previewPopups()).toHaveLength(1);
  expect(previewPopups()[0]?.querySelector("time")).toHaveAttribute("datetime", sentAt);
  expect(page.getByText("This context is no longer available.").elements()).toHaveLength(0);
});

it("uses the message image URL when rendering the saved note attachment", async () => {
  const { note, files } = noteSnapshotRecords(noteRef, {
    title,
    state: preview.state,
    repository,
    body,
    attachments: [
      {
        attachmentId: "diagram",
        name: "Publishing diagram.gif",
        kind: "image",
        mimeType: "image/gif",
        sizeBytes: 43,
      },
    ],
  });
  await using screen = await renderMessage(
    [note, ...files],
    [
      {
        id: "diagram",
        name: "diagram.gif",
        type: "image",
        mimeType: "image/gif",
        sizeBytes: 43,
        previewUrl: pixel,
      },
    ],
  );
  using _timers = fakeTimers();

  await focusChip(screen.getByRole("button", { name: `Note, ${title}` }).element());

  expect(previewPopups()).toHaveLength(1);
  const card = page.elementLocator(previewPopups()[0]!);
  expect(card.getByRole("img").elements()).toHaveLength(1);
  expect(
    card.getByRole("img", { name: "Publishing diagram.gif" }).element().querySelector("img"),
  ).toHaveAttribute("src", pixel);
});

it("shows the thumbnail for a note whose image records took new attachment IDs on send", async () => {
  const { note, files } = noteSnapshotRecords(noteRef, {
    title,
    state: preview.state,
    repository,
    body,
    attachments: [
      {
        attachmentId: "draft-diagram",
        name: "Publishing diagram.gif",
        kind: "image",
        mimeType: "image/gif",
        sizeBytes: 43,
      },
    ],
  });
  const sentFiles = files.map(
    (record) => ({ ...record, attachmentId: "sent-diagram" }) as ComposerContextRecord,
  );
  await using screen = await renderMessage(
    [note, ...sentFiles],
    [
      {
        id: "sent-diagram",
        name: "diagram.gif",
        type: "image",
        mimeType: "image/gif",
        sizeBytes: 43,
        previewUrl: pixel,
      },
    ],
  );
  using _timers = fakeTimers();

  await focusChip(screen.getByRole("button", { name: `Note, ${title}` }).element());

  const card = page.elementLocator(previewPopups()[0]!);
  expect(
    card.getByRole("img", { name: "Publishing diagram.gif" }).element().querySelector("img"),
  ).toHaveAttribute("src", pixel);
});

it.each([
  { chipTitle: "Release checklist", imageName: "release-diagram.gif" },
  { chipTitle: "Rollback plan", imageName: "rollback-logs.gif" },
])(
  "shows only $imageName in the card of $chipTitle when two notes on one server each carry an image",
  async ({ chipTitle, imageName }) => {
    const realRef: NoteChipRef = {
      ...noteRef,
      environmentId: EnvironmentId.make("0b6f1f0e-4a52-4c1e-9d0f-2f3a6a1c7e55"),
    };
    const gif = (attachmentId: string, name: string) => ({
      attachmentId,
      name,
      kind: "image" as const,
      mimeType: "image/gif",
      sizeBytes: 43,
    });
    const first = noteSnapshotRecords(
      { ...realRef, key: "release-checklist-for-the-next-widget-version" },
      {
        title: "Release checklist",
        state: preview.state,
        repository,
        body,
        attachments: [gif("draft-1", "release-diagram.gif")],
      },
    );
    const second = noteSnapshotRecords(
      { ...realRef, key: "rollback-plan-for-the-previous-widget-version" },
      {
        title: "Rollback plan",
        state: preview.state,
        repository,
        body,
        attachments: [gif("draft-2", "rollback-logs.gif")],
      },
    );
    const sent = remapComposerContextAttachments(
      buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: [],
        notes: [first, second],
      }),
      [{ id: "draft-1" }, { id: "draft-2" }],
      [{ id: "sent-1" }, { id: "sent-2" }],
    );
    const image = (id: string, name: string): ChatImageAttachment => ({
      id,
      name,
      type: "image",
      mimeType: "image/gif",
      sizeBytes: 43,
      previewUrl: pixel,
    });
    await using screen = await renderMessage(
      sent?.records ?? [],
      [image("sent-1", "diagram.gif"), image("sent-2", "logs.gif")],
      [first.note, second.note]
        .map((note) =>
          formatInlineContextReference({
            kind: "note",
            contextId: note.contextId,
            label: note.label,
          }),
        )
        .join(" "),
    );
    using _timers = fakeTimers();

    await focusChip(screen.getByRole("button", { name: `Note, ${chipTitle}` }).element());

    expect(previewPopups()).toHaveLength(1);
    const card = page.elementLocator(previewPopups()[0]!);
    expect(card.getByRole("img").elements()).toHaveLength(1);
    expect(
      card.getByRole("img", { name: imageName }).element().querySelector("img"),
    ).toHaveAttribute("src", pixel);
  },
);

it("opens the sent preview when keyboard focus reaches the chip and closes when focus leaves", async () => {
  await using screen = await renderChip({ notePreview: preview, noteRecordPresent: true });
  using _timers = fakeTimers();
  const chip = screen.getByRole("button", { name: `Note, ${title}` }).element();

  await act(() => (chip as HTMLElement).focus());
  expect(chip).toHaveFocus();
  await act(() => vi.advanceTimersByTimeAsync(349));
  expect(previewPopups()).toHaveLength(0);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(previewPopups()).toHaveLength(1);
  const card = page.elementLocator(previewPopups()[0]!);

  expect(card.getByText(title, { exact: true }).element()).toBeInTheDocument();
  expect(card.getByText("In progress", { exact: true }).element()).toBeInTheDocument();
  expect(card.getByText("acme/widgets", { exact: true }).element()).toBeInTheDocument();
  expect(
    getComputedStyle(card.getByText(body, { exact: true }).element()).getPropertyValue(
      "-webkit-line-clamp",
    ),
  ).toBe("5");
  expect(card.getByText(/^As sent at .+/).element()).toHaveAttribute("datetime", sentAt);
  expect(card.getByRole("button").elements()).toHaveLength(0);

  await act(() =>
    (screen.getByRole("button", { name: "Next item" }).element() as HTMLElement).focus(),
  );
  await act(() => vi.advanceTimersByTimeAsync(120));
  expect(chip).not.toHaveAttribute("data-popup-open");
});

it("opens the preview when the mouse rests on the chip", async () => {
  await using screen = await renderChip({ notePreview: preview });
  using _timers = fakeTimers();
  const chip = screen.getByRole("button", { name: `Note, ${title}` });

  expect(chip.element()).not.toHaveAttribute("data-popup-open");
  await userEvent.hover(chip);
  await act(() => vi.advanceTimersByTimeAsync(349));
  expect(previewPopups()).toHaveLength(0);
  await act(() => vi.advanceTimersByTimeAsync(1));

  expect(previewPopups()).toHaveLength(1);
  expect(chip.element()).not.toHaveFocus();
  expect(
    page.elementLocator(previewPopups()[0]!).getByText(body, { exact: true }).element(),
  ).toBeInTheDocument();
});

it("keeps the existing unavailable chip and tooltip when there is no note record", async () => {
  await using screen = await renderMessage([]);
  using _timers = fakeTimers();
  const chip = screen.getByLabelText(`Unavailable context, ${referenceLabel}`).element();

  expect(chip).toHaveAttribute("data-context-unresolved", "true");
  await focusChip(chip);
  expect(
    page.getByText("This context is no longer available.", { exact: true }).element(),
  ).toBeInTheDocument();
  expect(previewPopups()).toHaveLength(0);
});

it.each([null, { text: 42 }])(
  "uses the reference label and notebook icon when the record exists with unreadable data (%j)",
  async (payload) => {
    const { note } = noteSnapshotRecords(noteRef, {
      title,
      state: preview.state,
      repository,
      body,
      attachments: [],
    });
    await using screen = await renderMessage([{ ...note, payload }]);
    using _timers = fakeTimers();
    const chip = screen.getByRole("button", { name: `Note, ${referenceLabel}` }).element();

    expect(chip).toHaveTextContent(referenceLabel);
    expect(chip.querySelector(".lucide-notebook-pen")).toBeInTheDocument();
    expect(chip).not.toHaveAttribute("data-context-unresolved");
    await focusChip(chip);
    expect(previewPopups()).toHaveLength(0);
    expect(page.getByText("This context is no longer available.").elements()).toHaveLength(0);
  },
);

it("shows metadata and send time for a note with no body or images", async () => {
  await using screen = await renderChip({ notePreview: { ...preview, body: "" } });
  using _timers = fakeTimers();
  const chip = screen.getByRole("button", { name: `Note, ${title}` }).element();

  await focusChip(chip);

  expect(chip).toHaveTextContent(title);
  expect(previewPopups()).toHaveLength(1);
  const card = page.elementLocator(previewPopups()[0]!);
  expect(card.getByText(title, { exact: true }).element()).toBeInTheDocument();
  expect(card.getByText("In progress", { exact: true }).element()).toBeInTheDocument();
  expect(card.getByText("acme/widgets", { exact: true }).element()).toBeInTheDocument();
  expect(card.getByText(/^As sent at .+/).element()).toHaveAttribute("datetime", sentAt);
  expect(card.getByRole("img").elements()).toHaveLength(0);
  expect(previewPopups()[0]?.querySelectorAll("p")).toHaveLength(1);
});

it.each([
  { event: "load", previewUrl: pixel },
  { event: "error", previewUrl: "data:image/png,broken" },
  { event: null, previewUrl: null },
])("uses a muted thumbnail tile for the $event preview outcome", async ({ event, previewUrl }) => {
  const image: NotePreviewImage = { id: "diagram", name: "publishing-diagram.png", previewUrl };
  await using screen = await renderChip({ notePreview: { ...preview, images: [image] } });
  using _timers = fakeTimers();
  using listeners = new DisposableStack();
  const holdNativeImageEvent = (imageEvent: Event) => {
    if (imageEvent.isTrusted && imageEvent.target instanceof HTMLImageElement) {
      imageEvent.stopPropagation();
    }
  };
  for (const type of ["load", "error"]) {
    document.addEventListener(type, holdNativeImageEvent, true);
    listeners.defer(() => document.removeEventListener(type, holdNativeImageEvent, true));
  }
  await focusChip(screen.getByRole("button", { name: `Note, ${title}` }).element());

  const tile = page.getByRole("img", { name: "publishing-diagram.png" }).element();
  expect(tile).toHaveClass("bg-muted");
  if (event !== null) {
    const imageElement = tile.querySelector("img")!;
    expect(imageElement).toHaveAttribute("src", previewUrl);
    expect(imageElement).toHaveClass("invisible");
    await act(() => imageElement.dispatchEvent(new Event(event)));
  }

  if (event === "load") {
    expect(tile.querySelector("img")).not.toHaveClass("invisible");
    expect(tile.querySelector(".lucide-image")).not.toBeInTheDocument();
  } else {
    expect(tile.querySelector("img")).not.toBeInTheDocument();
    expect(tile.querySelector(".lucide-image")).toBeInTheDocument();
  }
});

it("opens the note linked to the sent snapshot from its preview card", async () => {
  const { note } = noteSnapshotRecords(noteRef, {
    title,
    state: preview.state,
    repository,
    body,
    attachments: [],
  });
  await using screen = await renderMessage([note], [], copyMarkdown, {
    threadRef,
    issues: [otherScope, linkedNote],
  });
  {
    using _timers = fakeTimers();
    await focusChip(screen.getByRole("button", { name: `Note, ${title}` }).element());
  }

  const card = page.elementLocator(previewPopups()[0]!);
  expect(card.getByText(body, { exact: true }).element()).toBeInTheDocument();
  const action = card.getByRole("link", { name: "Open note" });
  expect(action.element()).toBeInTheDocument();
  await action.click();
  const location = screen.router!.history.location;
  expect(location.pathname).toBe("/notes");
  expect(Object.fromEntries(new URLSearchParams(location.search))).toStrictEqual({
    environmentId: "local",
    projectId: "linked-widgets",
    key: "publishing-checklist",
  });
});

it.each([
  { title, projectId: "linked-widgets", key: "publishing-checklist" },
  { title: "Sketch the onboarding copy", projectId: "linked-onboarding", key: "onboarding" },
])("opens the selected Notes row $title from thread details", async (selection) => {
  await using screen = await renderWithThread(
    <BranchToolbarBranchSelector
      {...threadRef}
      displayMode="panel"
      envLocked
      startFromOrigin={false}
      onStartFromOriginChange={() => {}}
    />,
    {
      threadRef,
      issues: [
        linkedNote,
        {
          ...linkedNote,
          projectId: ProjectId.make("linked-onboarding"),
          key: "onboarding",
          title: "Sketch the onboarding copy",
        },
      ],
    },
    { router: "/?q=previous" },
  );

  const row = screen.getByRole("button", { name: selection.title, exact: true });
  expect(row.element()).toBeVisible();
  await row.click();
  const location = screen.router!.history.location;
  expect(location.pathname).toBe("/notes");
  expect(Object.fromEntries(new URLSearchParams(location.search))).toStrictEqual({
    environmentId: "local",
    projectId: selection.projectId,
    key: selection.key,
  });
});
