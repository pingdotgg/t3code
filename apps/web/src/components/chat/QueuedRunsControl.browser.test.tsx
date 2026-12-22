import {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestrationV2DispatchCommandError,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { createRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  workflow: null as unknown,
  commandResult: undefined as unknown,
  commandCalls: 0,
}));

vi.mock(import("@t3tools/client-runtime/state/thread-workflows"), async (importOriginal) => ({
  ...(await importOriginal()),
  deriveThreadQueueWorkflowState: (() => state.workflow) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadProjection: (() => state.projection) as never,
  // The linked environment is connected, but its thread is not in the loaded shell.
  useQuietThreadShellSelector: ((
    target: { readonly environmentId: string } | null,
    select: (shell: { readonly title: string } | null) => unknown,
  ) =>
    select(
      target === null || target.environmentId === "environment:linked"
        ? null
        : { title: "Release lead" },
    )) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentLabel: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? "Linked" : null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ id: "task:webhook", title: "PR dispatcher" }] },
  })) as never,
}));

// Model mention chips read the environment's provider models from its server config.
vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({
    environment: { platform: { os: "linux" }, capabilities: {} },
    availableEditors: [],
    settings: { providerInstances: {} },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
      },
    ],
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => {
    state.commandCalls += 1;
    return state.commandResult;
  }) as never,
}));

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrls: ((_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`)) as never,
}));

import "~/index.css";
import { act, fakeTimers, render as renderUi } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ToastProvider } from "../ui/toast";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

function setup() {
  state.projection = null;
  state.workflow = null;
  state.commandResult = undefined;
  state.commandCalls = 0;
}

const baseProps = {
  canOperateThread: true,
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  onRemoveQueuedRun: async () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

async function renderQueue(props: Partial<ComponentProps<typeof QueuedRunsControl>> = {}) {
  return renderUi(<QueuedRunsControl {...baseProps} {...props} />);
}

it("lays out mixed Hebrew and English queued text from right to left", async () => {
  setup();
  const text = "PR נפתח עם תיקון חשוב.";
  state.projection = { projection: { messages: [] } };
  state.workflow = {
    activeRun: null,
    queuedRuns: [
      { run: { id: "run:queued", userMessageId: "message:queued" }, text, attachments: [] },
    ],
  };

  await using _screen = await renderQueue();

  const preview = page.getByText(text, { exact: true }).element();
  const textNode = preview.firstChild!;
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, 2);
  const openingWord = range.getBoundingClientRect();
  range.setStart(textNode, text.length - 1);
  range.setEnd(textNode, text.length);
  expect(range.getBoundingClientRect().right).toBeLessThan(openingWord.left);
});

it("previews assistant quotes as readable text and preserves the citation when editing", async () => {
  setup();
  const quotedText = "Cache the parsed config per worktree.";
  const quote = serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment:test"),
    threadId: ThreadId.make("thread:test"),
    messageId: MessageId.make("message:assistant"),
    text: quotedText,
    start: 0,
    end: quotedText.length,
    prefix: "",
    suffix: "",
  });
  const quoteAndText = `${quote}\n\nWhy per worktree?`;
  const inlineImage = formatComposerContextReference({
    kind: "image",
    contextId: toComposerContextId("header"),
    label: "header.png",
  });
  state.projection = { projection: { messages: [] } };
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:quote-only", userMessageId: "message:quote-only" },
        text: quote,
        attachments: [],
      },
      {
        run: { id: "run:quote-and-text", userMessageId: "message:quote-and-text" },
        text: quoteAndText,
        attachments: [],
      },
      {
        run: { id: "run:inline-image", userMessageId: "message:inline-image" },
        text: `Make the header look like ${inlineImage} and keep the logo.`,
        attachments: [{ type: "image", id: "attachment:header", name: "header.png" }],
      },
    ],
  };
  const onEditQueuedRun = vi.fn();
  await using _screen = await renderQueue({ onEditQueuedRun });

  await expect.element(page.getByText(quotedText, { exact: true })).toBeVisible();
  await expect
    .element(page.getByText(`${quotedText} Why per worktree?`, { exact: true }))
    .toBeVisible();
  await expect
    .element(
      page.getByText("Make the header look like header.png and keep the logo.", { exact: true }),
    )
    .toBeVisible();

  await page.getByRole("button", { name: "Edit queued message", exact: true }).nth(1).click();
  expect(onEditQueuedRun).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: quoteAndText }),
  );
});

it("shows assistant quotes as citation chips in an expanded agent message", async () => {
  setup();
  const quotedText = "Cache the parsed config per worktree.";
  const quote = serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment:linked"),
    threadId: ThreadId.make("thread:test"),
    messageId: MessageId.make("message:assistant"),
    text: quotedText,
    start: 0,
    end: quotedText.length,
    prefix: "",
    suffix: "",
  });
  const text = `Review finished.\n\n${quote}`;
  state.projection = { projection: { messages: [] } };
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:agent", userMessageId: "run:agent:message" },
        text,
        attachments: [],
        message: {
          id: "run:agent:message",
          role: "user",
          createdAt: DateTime.makeUnsafe("2026-10-27T12:00:00.000Z"),
          text,
          createdBy: "agent",
          creationSource: "provider",
          senderThreadId: "thread:lead",
        },
      },
    ],
  };
  await using _screen = await renderQueue();

  await page.getByRole("button", { name: /Release lead/ }).click();
  await expect
    .element(page.getByRole("link", { name: `View cited assistant text: ${quotedText}` }))
    .toBeVisible();
});

it("shows who sent a queued message and folds automation and agent prompts", async () => {
  setup();
  const message = (id: string, fields: Record<string, unknown>) => ({
    id,
    role: "user",
    createdAt: DateTime.makeUnsafe("2026-10-27T12:00:00.000Z"),
    ...fields,
  });
  state.projection = { projection: { messages: [] } };
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      [
        "run:automation",
        "GitHub labeled a pull request.\nFollow the runbook.",
        {
          createdBy: "agent",
          scheduledTaskId: "task:webhook",
        },
      ],
      [
        "run:agent",
        "Review finished.",
        {
          createdBy: "agent",
          creationSource: "provider",
          senderThreadId: "thread:lead",
        },
      ],
      [
        "run:linked",
        "Linked review finished.",
        {
          createdBy: "agent",
          creationSource: "mcp",
          linkedSender: {
            environmentId: "environment:linked",
            threadId: "thread:linked-lead",
            title: "Title when sent",
          },
        },
      ],
      [
        "run:server",
        "Continue where you left off.",
        {
          createdBy: "agent",
          creationSource: "server",
        },
      ],
    ].map(([runId, text, fields]) => ({
      run: { id: runId, userMessageId: `${runId}:message` },
      text,
      attachments: [],
      message: message(`${runId}:message`, { text, ...(fields as object) }),
    })),
  };
  const onOpenThread = vi.fn();
  await using _screen = await renderQueue({ onOpenThread });

  const automation = page.getByRole("button", { name: /PR dispatcher/ });
  await expect.element(automation).toHaveAttribute("aria-expanded", "false");
  await expect.element(page.getByText(/Follow the runbook/)).not.toBeInTheDocument();
  await automation.click();
  await expect.element(page.getByText(/Follow the runbook/)).toBeVisible();
  await expect.element(page.getByRole("link", { name: "Open automation" })).toBeInTheDocument();

  await expect.element(page.getByRole("button", { name: /Release lead/ })).toBeVisible();
  await page.getByRole("button", { name: "Open thread" }).nth(0).click({ force: true });
  expect(onOpenThread).toHaveBeenCalledExactlyOnceWith("thread:lead", "environment:test");
  // A sender in a connected linked environment keeps the title it sent and opens there.
  await expect.element(page.getByRole("button", { name: /Title when sent/ })).toBeVisible();
  await page.getByRole("button", { name: "Open thread" }).nth(1).click({ force: true });
  expect(onOpenThread).toHaveBeenLastCalledWith("thread:linked-lead", "environment:linked");

  await expect.element(page.getByText("Sent by T3 Code")).toBeVisible();
  await expect.element(page.getByText("Continue where you left off.")).toBeVisible();
});

it.each([false, true])("opens queued images in the image viewer, pending=%s", async (pending) => {
  setup();
  const attachments = ["first.png", "second.png"].map((name) => ({
    type: "image" as const,
    id: name,
    name,
    mimeType: "image/png",
    sizeBytes: 128,
  }));
  state.projection = { projection: { messages: [] } };
  state.workflow = {
    activeRun: null,
    queuedRuns: pending
      ? []
      : [
          {
            run: { id: "run:queued", userMessageId: "message:queued" },
            text: "Later",
            attachments,
          },
        ],
  };
  const onImageExpand = vi.fn();
  await using _screen = await renderQueue({
    onImageExpand,
    optimisticMessages: pending
      ? [
          {
            id: MessageId.make("message:pending"),
            inputIntent: "queued_turn",
            text: "Later",
            attachments: attachments.map((attachment) => ({
              ...attachment,
              previewUrl: `https://assets.test/${attachment.id}`,
            })),
          },
        ]
      : [],
  });
  await page.getByRole("button", { name: "Preview second.png" }).click();
  expect(onImageExpand).toHaveBeenCalledWith(
    expect.objectContaining({
      index: 1,
      images: [
        expect.objectContaining({ src: "https://assets.test/first.png" }),
        expect.objectContaining({ src: "https://assets.test/second.png" }),
      ],
    }),
  );
});

it("tells the user why a steer was rejected", async () => {
  setup();
  const reason = "Target run run:active is stopping and cannot be steered.";
  state.projection = { projection: { messages: [] } };
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Follow up",
        attachments: [],
      },
    ],
  };
  state.commandResult = AsyncResult.failure(
    Cause.fail(
      new OrchestrationV2DispatchCommandError({
        commandId: CommandId.make("command:promote"),
        commandType: "queued-message.promote-to-steer",
        message: reason,
        detail: reason,
      }),
    ),
  );
  await using _screen = await renderUi(
    <ToastProvider timeout={0}>
      <QueuedRunsControl {...baseProps} />
    </ToastProvider>,
  );

  await page.getByRole("button", { name: "Steer" }).click();
  await vi.waitFor(() => expect(page.getByText(reason).element()).toBeVisible());
});

it("keeps the send shortcut from the composer while Stop blocks the queued message", async () => {
  setup();
  state.projection = { projection: { messages: [] } };
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Follow up",
        attachments: [],
        stopBlocksPromotion: true,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using _screen = await renderQueue({ ref });

  await expect.element(page.getByText("Follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.commandCalls).toBe(0);
});

it("shares the hover tooltip between Remove and Edit and keeps it when Edit is disabled", async () => {
  setup();
  state.projection = { projection: { messages: [] } };
  const reason = "Answer the question to edit queued messages";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Follow up",
        attachments: [],
      },
    ],
  };
  await using screen = await renderUi(
    <SharedTooltipProvider>
      <QueuedRunsControl {...baseProps} editBlockedReason={reason} />
    </SharedTooltipProvider>,
  );
  using _timers = fakeTimers();

  const editButton = screen.getByRole("button", { name: "Edit queued message", exact: true });
  const removeButton = screen.getByRole("button", { name: "Remove queued message", exact: true });
  expect(editButton.element()).toBeDisabled();

  await userEvent.hover(editButton.element().parentElement!);
  await act(() => vi.advanceTimersByTime(600));
  expect(page.getByText(reason).element()).toBeVisible();

  // Steer sits between Edit and Remove here, so the pointer crosses it.
  await userEvent.hover(screen.getByRole("button", { name: "Steer", exact: true }));
  await act(() => vi.advanceTimersByTime(1));
  await userEvent.hover(removeButton);
  await act(() => vi.advanceTimersByTime(1));
  expect(page.getByText("Remove from queue").element()).toBeVisible();
  expect(page.getByText(reason).query()).toBeNull();

  await screen.rerender(
    <SharedTooltipProvider>
      <QueuedRunsControl {...baseProps} />
    </SharedTooltipProvider>,
  );
  await userEvent.hover(editButton);
  await act(() => vi.advanceTimersByTime(600));
  expect(page.getByText("Edit in the composer").element()).toBeVisible();
  expect(page.getByText("Remove from queue").query()).toBeNull();
});

it("keeps the send shortcut without sending while editing the first queued message", async () => {
  setup();
  state.projection = { projection: { messages: [] } };
  const firstRunId = RunId.make("run:first");
  const secondRunId = RunId.make("run:second");
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    canReorder: true,
    queuedRuns: [
      {
        run: { id: firstRunId, userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: secondRunId, userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue({ ref, editingRunId: firstRunId });

  await expect.element(page.getByText("First follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.commandCalls).toBe(0);

  await screen.rerender(<QueuedRunsControl {...baseProps} ref={ref} editingRunId={secondRunId} />);
  await act(async () => {
    expect(ref.current?.steerNext(false)).toBe(true);
  });
  expect(state.commandCalls).toBe(1);
  const reorderGrip = page
    .getByRole("button", { name: "Reorder queued message (drag, or press the arrow keys)" })
    .first();
  await expect.element(reorderGrip).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(reorderGrip).not.toBeInTheDocument();
});

it("shows a queued code fragment with its first line's indentation", async () => {
  setup();
  state.projection = { projection: { messages: [] } };
  const fragment = "  retries: 3\n  timeout: 30";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:indented"), userMessageId: "message:indented" },
        text: fragment,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  const bubble = page.getByText("retries: 3", { exact: false });
  await expect.element(bubble).toBeVisible();
  expect(bubble.element().textContent).toBe(fragment);
});

it("shows model mentions in a queued message as chips", async () => {
  setup();
  state.projection = { projection: { messages: [] } };
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:mention"), userMessageId: "message:mention" },
        text: "Compare with model:codex/gpt-6.1 next",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  await expect
    .element(page.getByRole("button", { name: "Model GPT-6.1. Show details" }))
    .toBeVisible();
  await expect
    .element(page.getByText("model:codex/gpt-6.1", { exact: false }))
    .not.toBeInTheDocument();
});
