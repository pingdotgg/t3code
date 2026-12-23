import { useCoordinatorHubStore } from "./coordinator/coordinatorHubStore";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadLaunchInput,
  ProjectId,
  ProjectLibraryItemId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  WS_METHODS,
  type IssueDetail,
  type TerminalOpenInput,
  type TerminalWriteInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import appCss from "~/index.css?inline";
import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import {
  composerFileNeedsReattach,
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { buildMessageContext } from "~/lib/composerContextRecords";
import {
  forgetVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
} from "~/lib/voiceRecordingStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import { environmentSession, readEnvironmentScope } from "~/state/session";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  overrideFakeEnvironmentScopes,
  rejectPendingCommand,
  threadWithHistory,
  updateFakeThread,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act, render, stubGlobal } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    await using _app = await openApp(`/draft/${draftId}`);
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    await using app = await openApp(
      kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`,
    );
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  await using _app = await openApp(`/draft/${draftId}`);
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  await using app = await openApp("/");
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByLabelText("Edit queued message"));
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveTextContent("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("/fork from the command menu leaves a draft with an image alone, as sending /fork does", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("fork-attachments", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("/fork");
  await userEvent.click(page.getByText("/fork", { exact: true }).last());

  await expect
    .poll(() => dispatchedCommands().filter((command) => command.type === "thread.fork"), {
      timeout: 1_000,
    })
    .toHaveLength(0);
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies selected Markdown and user context chips in a thread pop-out", async () => {
  const baseThread = threadWithHistory("copy-popout", 1);
  const messageContext = buildMessageContext({
    terminalContexts: [
      {
        id: "term-popout-1",
        threadId: baseThread.id,
        createdAt: "2026-01-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "echo popout-context-ok",
      },
    ],
    reviewComments: [],
    previewAnnotations: [],
  })!;
  const terminalRecord = messageContext.records[0]!;
  const userMessageText = `Check ${formatComposerContextReference(terminalRecord)} please`;
  const firstUserItem = baseThread.items[0]!;
  const thread = {
    ...baseThread,
    items: [
      firstUserItem.type === "user_message"
        ? { ...firstUserItem, text: userMessageText, context: messageContext }
        : firstUserItem,
      ...baseThread.items.slice(1),
    ],
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);

  // Context chips were dropped because the handler read the main window's empty selection.
  window.getSelection()?.removeAllRanges();
  const userParagraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find(
      (p) => p.textContent?.includes("Check") && p.textContent?.includes("please"),
    );
    expect(match).toBeDefined();
    return match!;
  });
  const userRange = popout.createRange();
  userRange.selectNodeContents(userParagraph);
  selection.removeAllRanges();
  selection.addRange(userRange);
  const userClipboardData = new DataTransfer();
  userParagraph.dispatchEvent(
    new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: userClipboardData,
    }),
  );

  expect(userClipboardData.getData("text/plain")).toBe(userMessageText);
  expect(
    decodeComposerContextFragment(userClipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))
      ?.records,
  ).toEqual([terminalRecord]);
});

it("accepts a suggested prompt when clicking the Tab hint", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-desktop-suggestion", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId: thread.runs[0]!.id, text: "Run the checks" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  await page.viewport(1280, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveTextContent("Run the checks");
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("toggles a regular project without creating a Coordinator", async () => {
  const worker = threadWithHistory("regular-project", 1);
  using _environment = installFakeEnvironment([worker], {
    providers: [{ ...CODEX_PROVIDER, instanceId: "cursor", driver: "cursor" }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const path = `/${ENVIRONMENT_ID}/${worker.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const folder = page
    .getByTestId("sidebar-project-folder")
    .getByRole("button", { name: "render", exact: true });
  await expect.element(folder).toBeVisible();
  const expanded = folder.element().getAttribute("aria-expanded");
  await folder.click();
  await expect
    .element(folder)
    .toHaveAttribute("aria-expanded", expanded === "true" ? "false" : "true");
  expect(router.state.location.pathname).toBe(path);
  expect(dispatchedCommands().some((command) => command.type === "thread.create")).toBe(false);
});

it.each([true, false])(
  "enters the Coordinator from the project row (existing %s)",
  async (existing) => {
    const worker = threadWithHistory("normal-worker", 1);
    const lead = { ...threadWithHistory("project-lead", 1), title: "[Coordinator] render" };
    const key = `${ENVIRONMENT_ID}:/workspace/render`;
    using cleanup = new DisposableStack();
    cleanup.defer(() => useCoordinatorHubStore.getState().clearProjectCoordinator(key));
    if (!existing)
      useCoordinatorHubStore
        .getState()
        .setProjectCoordinator(key, scopeThreadRef(ENVIRONMENT_ID, lead.id));
    const modelSelection = { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.5" };
    using _environment = installFakeEnvironment(existing ? [worker, lead] : [worker], {
      settings: {
        projectSettingsOverrides: { [PROJECT_ID]: { defaultModelSelection: modelSelection } },
      },
      acceptCommands: true,
      holdCommand: (command) => command.type === "thread.create",
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1400, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${worker.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const folder = page.getByTestId("sidebar-project-folder");
    await expect.element(folder).toBeVisible();
    expect(document.querySelector(`[data-sidebar-row="${ENVIRONMENT_ID}:${lead.id}"]`)).toBeNull();
    const toggle = folder.getByRole("button", { name: /^(Expand|Collapse) render/ });
    const expanded = toggle.element().getAttribute("aria-expanded");
    await toggle.click();
    await expect
      .element(toggle)
      .toHaveAttribute("aria-expanded", expanded === "true" ? "false" : "true");
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${worker.id}`);
    await folder.getByText("render").click();
    await expect.element(page.getByTestId("project-coordinator-hub")).toBeVisible();
    if (existing) {
      await expect.element(page.getByText("project-lead: question 0")).toBeVisible();
      expect(dispatchedCommands().some((command) => command.type === "thread.create")).toBe(false);
    } else {
      await folder.getByText("render").click();
      await vi.waitFor(() =>
        expect(dispatchedCommands().filter((command) => command.type === "thread.create")).toEqual([
          expect.objectContaining({ projectId: PROJECT_ID, title: lead.title, modelSelection }),
        ]),
      );
      await rejectPendingCommand("Test complete");
    }
  },
);

it("opens and dismisses host files in the Coordinator Hub without leaving the board", async () => {
  const history = threadWithHistory("host-file", 1);
  const path = "C:/Users/test/AppData/Local/Temp/coordinator-smoke.md";
  const thread = {
    ...history,
    title: "[Coordinator] render",
    items: history.items.map((item) =>
      item.type === "assistant_message"
        ? { ...item, text: `[Smoke checklist](${path}) [Line seven](${path}:7)` }
        : item,
    ),
  };
  using _read = answerRpc(
    WS_METHODS.projectsReadFile,
    ({ relativePath }: { relativePath: string }) =>
      Effect.succeed({ relativePath, contents: "Smoke passed", byteLength: 12, truncated: false }),
  );
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const projectKey = encodeURIComponent(`${ENVIRONMENT_ID}:/workspace/render`);
  const route = `/coordinator/${projectKey}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [route] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await page.getByText("Smoke checklist").click();
  await expect.element(page.getByText("Smoke passed")).toBeVisible();
  await expect
    .element(page.getByRole("dialog", { name: "Workspace panel" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByTestId("coordinator-auxiliary-panel-slot")).toBeVisible();
  await expect
    .element(page.getByTestId("coordinator-board-layer"))
    .toHaveAttribute("aria-hidden", "true");
  await userEvent.click(page.getByRole("button", { name: "Close right panel" }));
  await expect.element(page.getByTestId("coordinator-auxiliary-panel-slot")).not.toBeVisible();
  await expect
    .element(page.getByTestId("coordinator-board-layer"))
    .not.toHaveAttribute("aria-hidden");
  await page.getByText("Line seven").click();
  await expect.element(page.getByText("Smoke passed")).toBeVisible();
  const panel = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    scopeThreadRef(ENVIRONMENT_ID, thread.id),
  );
  expect(panel.surfaces.find((surface) => surface.id === panel.activeSurfaceId)).toMatchObject({
    kind: "file",
    relativePath: path,
    revealLine: 7,
  });
  await expect.element(page.getByTestId("project-coordinator-hub")).toBeInTheDocument();
});

it("renders compact single-row Coordinator right tabs and mutually excludes the board when opening an Issue drawer", async () => {
  const issueProjectId = ProjectId.make("project-coord-issue-layout");
  const history = threadWithHistory("coord-issue-layout", 1);
  const coordinator = {
    ...history,
    projectId: issueProjectId,
    title: "[Coordinator] t3code",
    items: history.items.map((item) =>
      item.type === "assistant_message"
        ? {
            ...item,
            text: "Review [Issue #28](https://github.com/SHKinsem/t3code/issues/28) before starting.",
          }
        : item,
    ),
  };
  const workers = Array.from({ length: 16 }, (_, index) => ({
    ...threadWithHistory(`coord-layout-worker-${index + 1}`, 1),
    projectId: issueProjectId,
    title: `Worker task ${index + 1}`,
    providerSubagentOf: coordinator.id,
  }));
  const projectKey = "github.com/SHKinsem/t3code";
  const coordRef = scopeThreadRef(ENVIRONMENT_ID, coordinator.id);
  const issueDetail = {
    tracker: "github",
    host: "github.com",
    scope: "SHKinsem/t3code",
    key: "28",
    displayKey: "#28",
    title: "Coordinator issue takeover",
    url: "https://github.com/SHKinsem/t3code/issues/28",
    author: null,
    state: { category: "open", name: "Open" },
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: issueProjectId,
    projectTitle: "t3code",
    writable: false,
    capabilities: {
      create: false,
      edit: false,
      comment: false,
      labels: false,
      assignees: false,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
      search: false,
    },
    viewerPermissions: {
      setState: false,
      comment: false,
      edit: false,
      labels: false,
      assignees: false,
    },
    states: [],
    viewer: null,
    body: "Mutually exclusive issue drawer takeover.",
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  } as unknown as IssueDetail;

  using cleanup = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  document.documentElement.classList.add("wco");
  cleanup.defer(() => {
    document.documentElement.classList.remove("wco");
    style.remove();
    useRightPanelStore.getState().removeThread(coordRef);
    useCoordinatorHubStore.getState().clearProjectCoordinator(projectKey);
  });
  useRightPanelStore.getState().removeThread(coordRef);
  useCoordinatorHubStore.setState({
    coordinatorByProjectKey: {
      [projectKey]: {
        environmentId: ENVIRONMENT_ID,
        threadId: coordinator.id,
      },
    },
    boardOpenByProjectKey: { [projectKey]: true },
  });
  using _contextChanges = answerRpc(WS_METHODS.projectContextSubscribeChanges, () =>
    Stream.make(1),
  );
  using _context = answerRpc(WS_METHODS.projectContextGet, () =>
    Effect.succeed({
      projectId: issueProjectId,
      instructions: "Always keep the right panel clean.",
      instructionsUpdatedAt: "2026-12-20T10:00:00.000Z",
      lastMemoryAuditAt: null,
      memories: [],
      libraryItems: [
        {
          id: ProjectLibraryItemId.make("lib-1"),
          projectId: issueProjectId,
          kind: "report",
          origin: "user_pinned",
          title: "Design spec",
          summary: null,
          filePath: "docs/spec.md",
          url: null,
          environmentId: ENVIRONMENT_ID,
          threadId: coordinator.id,
          archivedAt: null,
          createdAt: "2026-12-20T10:00:00.000Z",
          updatedAt: "2026-12-20T10:00:00.000Z",
        },
      ],
    }),
  );
  using _issue = answerRpc(WS_METHODS.issuesDetail, () => Effect.succeed(issueDetail));
  using _environment = installFakeEnvironment([coordinator, ...workers], {
    supportsIssues: true,
    extraProjects: [
      {
        id: issueProjectId,
        title: "t3code",
        repositoryIdentity: {
          canonicalKey: "github.com/SHKinsem/t3code",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/SHKinsem/t3code.git",
          },
          provider: SourceControlProviderKind.make("github"),
          displayName: "SHKinsem/t3code",
          owner: "SHKinsem",
          name: "t3code",
        },
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/coordinator/${encodeURIComponent(projectKey)}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const wall = page.getByTestId("coordinator-kanban-wall");
  await expect.element(wall).toBeVisible();

  // Single merged header under WCO: one tab group inside <header>, no duplicate static title row.
  const wallEl = wall.element();
  const tabGroups = wallEl.querySelectorAll('[aria-label="Right panel view"]');
  expect(tabGroups).toHaveLength(1);
  expect(wallEl.querySelector("header")?.contains(tabGroups[0]!)).toBe(true);

  const tabGroup = wall.getByRole("group", { name: "Right panel view" });
  const visibleSpansOf = (button: HTMLElement) =>
    [...button.querySelectorAll("span")].filter(
      (span) => getComputedStyle(span).display !== "none",
    );
  const desksButton = tabGroup.getByRole("button", { name: "Desks" }).element() as HTMLElement;
  const diffButton = tabGroup.getByRole("button", { name: "Diff" }).element() as HTMLElement;
  const libraryButton = tabGroup.getByRole("button", { name: "Library" }).element() as HTMLElement;
  const contextButton = tabGroup.getByRole("button", { name: "Context" }).element() as HTMLElement;

  // Wait for project context snapshot so the Library count and Context dot are populated.
  await vi.waitFor(() => {
    expect(contextButton.querySelector("span.rounded-full")).not.toBeNull();
  });

  // At default desktop width, only the active tab shows its text + count; inactive tabs stay icon-only (+ Context dot).
  expect(visibleSpansOf(desksButton).map((span) => span.textContent)).toEqual(["Desks", "16"]);
  expect(visibleSpansOf(diffButton)).toHaveLength(0);
  expect(visibleSpansOf(libraryButton)).toHaveLength(0);
  expect(visibleSpansOf(contextButton)).toHaveLength(1);
  expect(visibleSpansOf(contextButton)[0]?.textContent).toBe("");

  // Switching tabs flips which tab shows its label and count.
  await userEvent.click(libraryButton);
  await vi.waitFor(() => {
    expect(visibleSpansOf(libraryButton).map((span) => span.textContent)).toEqual(["Library", "1"]);
  });
  expect(visibleSpansOf(desksButton)).toHaveLength(0);

  await userEvent.click(desksButton);
  await vi.waitFor(() => {
    expect(visibleSpansOf(desksButton).map((span) => span.textContent)).toEqual(["Desks", "16"]);
  });

  // Preserve board local state (collapsed column) & scroll position across an Issue drawer takeover.
  const completedHeader = wall.getByRole("button", { name: /Ready for review/ });
  await expect.element(completedHeader).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(completedHeader);
  await expect.element(completedHeader).toHaveAttribute("aria-expanded", "false");
  await expect.element(wall.getByText("Worker task 1")).not.toBeInTheDocument();

  // Click Issue #28 in Coordinator chat: right column mutually excludes Desks without a modal Sheet.
  await userEvent.click(page.getByText("Issue #28"));
  const auxSlot = page.getByTestId("coordinator-auxiliary-panel-slot");
  await expect.element(auxSlot).toBeVisible();
  await expect.element(auxSlot.getByText("Coordinator issue takeover")).toBeVisible();
  await expect
    .element(page.getByRole("dialog", { name: "Workspace panel" }))
    .not.toBeInTheDocument();

  const boardLayer = page.getByTestId("coordinator-board-layer");
  await expect.element(boardLayer).toHaveAttribute("aria-hidden", "true");
  expect(boardLayer.element().hasAttribute("inert")).toBe(true);
  expect(getComputedStyle(boardLayer.element()).visibility).toBe("hidden");

  const columnRect = page.getByTestId("coordinator-right-column").element().getBoundingClientRect();
  const auxRect = auxSlot.element().getBoundingClientRect();
  expect(Math.abs(auxRect.left - columnRect.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(auxRect.width - columnRect.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(auxRect.height - columnRect.height)).toBeLessThanOrEqual(1);

  // Closing via the panel close button restores Desks with local collapsed state intact.
  await userEvent.click(auxSlot.getByRole("button", { name: "Close right panel" }));
  await expect.element(auxSlot).not.toBeVisible();
  await expect.element(boardLayer).not.toHaveAttribute("aria-hidden");
  expect(getComputedStyle(boardLayer.element()).visibility).toBe("visible");
  await expect.element(completedHeader).toHaveAttribute("aria-expanded", "false");

  // Expand cards, scroll down, open Issue #28, close via tab close button, and verify scroll retention.
  await userEvent.click(completedHeader);
  await expect.element(wall.getByText("Worker task 16")).toBeInTheDocument();
  const scrollViewport = wallEl.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  scrollViewport.scrollTop = 64;
  const savedScrollTop = scrollViewport.scrollTop;
  expect(savedScrollTop).toBeGreaterThan(0);

  await userEvent.click(page.getByText("Issue #28"));
  await expect.element(auxSlot).toBeVisible();
  await userEvent.click(auxSlot.getByRole("button", { name: "Close #28" }));
  await expect.element(auxSlot).not.toBeVisible();
  expect(scrollViewport.scrollTop).toBe(savedScrollTop);

  // Collapsed board + Issue link opens the right column for Issue, and closing collapses it again.
  await userEvent.click(wall.getByRole("button", { name: "Hide worker board" }));
  await expect.element(page.getByTestId("coordinator-right-column")).not.toBeInTheDocument();
  await userEvent.click(page.getByText("Issue #28"));
  await expect.element(page.getByTestId("coordinator-right-column")).toBeVisible();
  await expect.element(page.getByTestId("coordinator-board-layer")).not.toBeInTheDocument();
  await expect.element(auxSlot.getByText("Coordinator issue takeover")).toBeVisible();
  await userEvent.click(auxSlot.getByRole("button", { name: "Close right panel" }));
  await expect.element(page.getByTestId("coordinator-right-column")).not.toBeInTheDocument();

  // Narrow viewport falls back to Sheet mode without regressing Escape dismissal.
  await page.viewport(640, 900);
  await userEvent.click(page.getByText("Issue #28"));
  await expect.element(page.getByRole("dialog", { name: "Workspace panel" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("dialog", { name: "Workspace panel" }))
    .not.toBeInTheDocument();
  await page.viewport(1400, 900);
});

it("runs Coordinator shell code blocks in the embedded terminal drawer and toggles via button and shortcut", async () => {
  const history = threadWithHistory("coord-terminal", 1);
  const coordinator = {
    ...history,
    title: "[Coordinator] render",
    items: history.items.map((item) =>
      item.type === "assistant_message"
        ? {
            ...item,
            text: "Start dev server:\n\n```powershell\npnpm --dir apps/planner-web dev\n```",
          }
        : item,
    ),
  };
  const openCalls: TerminalOpenInput[] = [];
  const writeCalls: TerminalWriteInput[] = [];
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    serverObservationsByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
  useCoordinatorHubStore.setState({
    coordinatorByProjectKey: {
      [`${ENVIRONMENT_ID}:/workspace/render`]: {
        environmentId: ENVIRONMENT_ID,
        threadId: coordinator.id,
      },
    },
    boardOpenByProjectKey: { [`${ENVIRONMENT_ID}:/workspace/render`]: true },
  });
  using _open = answerRpc(WS_METHODS.terminalOpen, (input: TerminalOpenInput) => {
    openCalls.push(input);
    return Effect.succeed({
      threadId: input.threadId,
      terminalId: input.terminalId,
      cwd: input.cwd,
      worktreePath: input.worktreePath ?? null,
      status: "running",
      pid: 4242,
      history: "",
      exitCode: null,
      exitSignal: null,
      label: "Terminal 1",
      updatedAt: "2026-03-17T19:12:28.000Z",
    });
  });
  using _write = answerRpc(WS_METHODS.terminalWrite, (input: TerminalWriteInput) => {
    writeCalls.push(input);
    return Effect.void;
  });
  using _environment = installFakeEnvironment([coordinator]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const projectKey = encodeURIComponent(`${ENVIRONMENT_ID}:/workspace/render`);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/coordinator/${projectKey}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId("project-coordinator-hub")).toBeVisible();

  const runButton = page.getByRole("button", { name: "Run in terminal" }).first();
  await expect.element(runButton).toBeVisible();
  await userEvent.click(runButton);

  await vi.waitFor(() => {
    expect(openCalls).toHaveLength(1);
    expect(writeCalls).toHaveLength(1);
  });
  expect(openCalls[0]).toMatchObject({
    threadId: coordinator.id,
    cwd: "/workspace/render",
  });
  expect(writeCalls[0]).toMatchObject({
    threadId: coordinator.id,
    data: "pnpm --dir apps/planner-web dev\r",
  });

  const coordKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, coordinator.id));
  await expect
    .element(page.getByRole("button", { name: "Toggle terminal drawer" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen,
  ).toBe(true);

  // Header button closes, Ctrl+J reopens and closes again.
  await userEvent.click(page.getByRole("button", { name: "Toggle terminal drawer" }));
  await vi.waitFor(() => {
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen,
    ).toBe(false);
  });

  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true }),
  );
  await vi.waitFor(() => {
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen,
    ).toBe(true);
  });

  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true }),
  );
  await vi.waitFor(() => {
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen,
    ).toBe(false);
  });
});

it("routes worktree worker shell code blocks to the worker terminal and switches back to Coordinator", async () => {
  const coordHistory = threadWithHistory("coord-wt-host", 1);
  const coordinator = {
    ...coordHistory,
    title: "[Coordinator] render",
  };
  const workerHistory = threadWithHistory("worker-wt-child", 1);
  const worker = {
    ...workerHistory,
    title: "Fix terminal drawer",
    worktreePath: "/workspace/render/.worktrees/fix-17",
    providerSubagentOf: coordinator.id,
    items: workerHistory.items.map((item) =>
      item.type === "assistant_message"
        ? { ...item, text: "Verify tests:\n\n```bash\nvp test run\n```" }
        : item,
    ),
  };
  const openCalls: TerminalOpenInput[] = [];
  const writeCalls: TerminalWriteInput[] = [];
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    serverObservationsByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
  useCoordinatorHubStore.setState({
    coordinatorByProjectKey: {
      [`${ENVIRONMENT_ID}:/workspace/render`]: {
        environmentId: ENVIRONMENT_ID,
        threadId: coordinator.id,
      },
    },
    boardOpenByProjectKey: { [`${ENVIRONMENT_ID}:/workspace/render`]: true },
  });
  using _open = answerRpc(WS_METHODS.terminalOpen, (input: TerminalOpenInput) => {
    openCalls.push(input);
    return Effect.succeed({
      threadId: input.threadId,
      terminalId: input.terminalId,
      cwd: input.cwd,
      worktreePath: input.worktreePath ?? null,
      status: "running",
      pid: 4243,
      history: "",
      exitCode: null,
      exitSignal: null,
      label: "Terminal 1",
      updatedAt: "2026-03-17T19:12:28.000Z",
    });
  });
  using _write = answerRpc(WS_METHODS.terminalWrite, (input: TerminalWriteInput) => {
    writeCalls.push(input);
    return Effect.void;
  });
  using _environment = installFakeEnvironment([coordinator, worker]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const projectKey = encodeURIComponent(`${ENVIRONMENT_ID}:/workspace/render`);
  const route = `/coordinator/${projectKey}?pane=thread&workerEnv=${encodeURIComponent(ENVIRONMENT_ID)}&workerId=${encodeURIComponent(worker.id)}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [route] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const workerPane = page.getByTestId("side-thread-pane");
  await expect.element(workerPane).toBeVisible();
  const workerRunButton = workerPane.getByRole("button", { name: "Run in terminal" });
  await expect.element(workerRunButton).toBeVisible();
  await userEvent.click(workerRunButton);

  await vi.waitFor(() => {
    expect(openCalls).toHaveLength(1);
    expect(writeCalls).toHaveLength(1);
  });
  expect(openCalls[0]).toMatchObject({
    threadId: worker.id,
    cwd: "/workspace/render/.worktrees/fix-17",
    worktreePath: "/workspace/render/.worktrees/fix-17",
  });
  expect(writeCalls[0]).toMatchObject({
    threadId: worker.id,
    data: "vp test run\r",
  });

  const contextBar = page.getByTestId("coordinator-terminal-context-bar");
  await expect.element(contextBar).toBeVisible();
  await expect.element(contextBar.getByText("Fix terminal drawer")).toBeVisible();
  await expect.element(contextBar.getByText("fix-17")).toBeVisible();

  const coordKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, coordinator.id));
  const workerKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, worker.id));

  // P1-1 regression: closing the worker terminal on the worker pane and returning to Desks
  // must release the stale worker pin so toggling opens Coordinator's terminal instead.
  await userEvent.click(page.getByRole("button", { name: "Toggle terminal drawer" }));
  await vi.waitFor(() => {
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[workerKey]?.terminalOpen,
    ).toBe(false);
  });
  await userEvent.click(page.getByRole("button", { name: "Back to Desks" }));
  await expect.element(workerPane).not.toBeInTheDocument();

  await userEvent.click(page.getByRole("button", { name: "Toggle terminal drawer" }));
  await vi.waitFor(() => {
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen,
    ).toBe(true);
  });
  expect(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey[workerKey]?.terminalOpen,
  ).toBe(false);
  await expect.element(contextBar).not.toBeInTheDocument();

  // Close Coordinator terminal, re-open worker terminal, then verify switching back to Coordinator
  // works when available and preserves the worker pin when Coordinator terminal is unavailable (P2-1).
  await userEvent.click(page.getByRole("button", { name: "Toggle terminal drawer" }));
  await vi.waitFor(() => {
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen,
    ).toBe(false);
  });

  await router.navigate({
    to: "/coordinator/$projectKey",
    params: { projectKey: `${ENVIRONMENT_ID}:/workspace/render` },
    search: { pane: "thread", workerEnv: ENVIRONMENT_ID, workerId: worker.id },
  });
  await expect.element(workerPane).toBeVisible();
  await userEvent.click(workerPane.getByRole("button", { name: "Run in terminal" }));
  await expect.element(contextBar).toBeVisible();
  await vi.waitFor(() => {
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[workerKey]?.terminalOpen,
    ).toBe(true);
  });

  const noTerminalScopes = AuthStandardClientScopes.filter(
    (scope) => scope !== AuthTerminalReadScope && scope !== AuthTerminalOperateScope,
  );
  try {
    {
      using _restricted = overrideFakeEnvironmentScopes(noTerminalScopes);
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
      await vi.waitFor(() => {
        expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalReadScope)).toBe(false);
        expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalOperateScope)).toBe(false);
      });

      await userEvent.click(page.getByRole("button", { name: "Coordinator terminal" }));
      await expect.element(page.getByText("Terminal access required")).toBeVisible();
      await expect.element(contextBar).toBeVisible();
      expect(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey[workerKey]?.terminalOpen,
      ).toBe(true);
      expect(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen,
      ).toBe(false);
    }
    appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
    await vi.waitFor(() => {
      expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalReadScope)).toBe(true);
      expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalOperateScope)).toBe(true);
    });

    await userEvent.click(page.getByRole("button", { name: "Coordinator terminal" }));
    await expect.element(contextBar).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen,
      ).toBe(true);
    });
  } finally {
    appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
    await vi.waitFor(() => {
      expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalReadScope)).toBe(true);
      expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalOperateScope)).toBe(true);
    });
  }
});

it("shows explicit permission feedback in Coordinator Hub when terminal scopes are missing", async () => {
  const history = threadWithHistory("coord-perm", 1);
  const coordinator = {
    ...history,
    title: "[Coordinator] render",
    items: history.items.map((item) =>
      item.type === "assistant_message"
        ? { ...item, text: "Check status:\n\n```bash\necho blocked\n```" }
        : item,
    ),
  };
  const openCalls: TerminalOpenInput[] = [];
  const writeCalls: TerminalWriteInput[] = [];
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    serverObservationsByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
  useCoordinatorHubStore.setState({
    coordinatorByProjectKey: {
      [`${ENVIRONMENT_ID}:/workspace/render`]: {
        environmentId: ENVIRONMENT_ID,
        threadId: coordinator.id,
      },
    },
    boardOpenByProjectKey: { [`${ENVIRONMENT_ID}:/workspace/render`]: true },
  });
  using _open = answerRpc(WS_METHODS.terminalOpen, (input: TerminalOpenInput) => {
    openCalls.push(input);
    return Effect.never;
  });
  using _write = answerRpc(WS_METHODS.terminalWrite, (input: TerminalWriteInput) => {
    writeCalls.push(input);
    return Effect.void;
  });
  const readOnlyScopes = AuthStandardClientScopes.filter(
    (scope) => scope !== AuthTerminalOperateScope,
  );
  const noTerminalScopes = AuthStandardClientScopes.filter(
    (scope) => scope !== AuthTerminalReadScope && scope !== AuthTerminalOperateScope,
  );
  const keybindingsWithGlobalTerminalActions = [
    ...DEFAULT_RESOLVED_KEYBINDINGS,
    {
      command: "terminal.new" as const,
      shortcut: {
        key: "n",
        metaKey: false,
        ctrlKey: true,
        shiftKey: false,
        altKey: true,
        modKey: false,
      },
    },
    {
      command: "terminal.split" as const,
      shortcut: {
        key: "d",
        metaKey: false,
        ctrlKey: true,
        shiftKey: false,
        altKey: true,
        modKey: false,
      },
    },
  ];
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const projectKey = encodeURIComponent(`${ENVIRONMENT_ID}:/workspace/render`);
  const coordKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, coordinator.id));

  try {
    {
      using _environment = installFakeEnvironment([coordinator], {
        scopes: readOnlyScopes,
        keybindings: keybindingsWithGlobalTerminalActions,
      });
      const router = getRouter(
        createMemoryHistory({ initialEntries: [`/coordinator/${projectKey}`] }),
      );
      await router.load();
      await using _app = await render(<AppRoot router={router} />, { router: false });
      await expect.element(page.getByTestId("project-coordinator-hub")).toBeVisible();
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
      await vi.waitFor(() => {
        expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalReadScope)).toBe(true);
        expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalOperateScope)).toBe(false);
      });

      await expect
        .element(page.getByRole("button", { name: "Toggle terminal drawer" }))
        .toBeEnabled();
      // P1-2 regression: terminal.new / terminal.split shortcuts must not open the drawer or emit terminal.open when blocked.
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "n",
          ctrlKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "d",
          ctrlKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await expect
        .element(page.getByText("Terminal write permission required").first())
        .toBeVisible();
      expect(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen ??
          false,
      ).toBe(false);
      expect(openCalls).toHaveLength(0);

      await userEvent.click(page.getByRole("button", { name: "Run in terminal" }).first());
      await expect
        .element(page.getByText("Terminal write permission required").first())
        .toBeVisible();
      expect(openCalls).toHaveLength(0);
      expect(writeCalls).toHaveLength(0);
    }

    {
      using _environment = installFakeEnvironment([coordinator], {
        scopes: noTerminalScopes,
        keybindings: keybindingsWithGlobalTerminalActions,
      });
      const router = getRouter(
        createMemoryHistory({ initialEntries: [`/coordinator/${projectKey}`] }),
      );
      await router.load();
      await using _app = await render(<AppRoot router={router} />, { router: false });
      await expect.element(page.getByTestId("project-coordinator-hub")).toBeVisible();
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
      await vi.waitFor(() => {
        expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalReadScope)).toBe(false);
        expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalOperateScope)).toBe(false);
      });

      await expect
        .element(page.getByRole("button", { name: "Toggle terminal drawer" }))
        .toBeDisabled();
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true }),
      );
      await expect.element(page.getByText("Terminal access required")).toBeVisible();
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "n",
          ctrlKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey[coordKey]?.terminalOpen ??
          false,
      ).toBe(false);
      expect(openCalls).toHaveLength(0);
      expect(writeCalls).toHaveLength(0);
    }
  } finally {
    using _restore = installFakeEnvironment([]);
    appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
    await vi.waitFor(() => {
      expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalReadScope)).toBe(true);
      expect(readEnvironmentScope(ENVIRONMENT_ID, AuthTerminalOperateScope)).toBe(true);
    });
  }
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const leftDeletedThread = Promise.withResolvers<string>();
  await using _app = await openApp(deletedPath, ({ history }) => {
    const unsubscribe = history.subscribe(() => {
      if (history.location.pathname === deletedPath) return;
      unsubscribe();
      leftDeletedThread.resolve(history.location.pathname);
    });
  });

  expect(await leftDeletedThread.promise).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${delegated.id}`);

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await userEvent.click(editor);
  }
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

it("recovers a saved voice recording from IndexedDB when reloaded mid-upload", async () => {
  const thread = threadWithHistory("thread-voice-reload", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const recording = new File([new Uint8Array(32_044)], "recording-1700000000000.wav", {
    type: "audio/wav",
  });
  saveVoiceRecording(recording);
  using _cleanup = { [Symbol.dispose]: () => forgetVoiceRecording(recording.name) };
  await vi.waitFor(async () =>
    expect(
      await readVoiceRecording({ name: recording.name, sizeBytes: recording.size }),
    ).not.toBeNull(),
  );

  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "voice-reload-1",
      name: recording.name,
      mimeType: "audio/wav",
      sizeBytes: recording.size,
      file: recording,
    },
  ]);
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  const hydrated = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
  expect(hydrated && composerFileNeedsReattach(hydrated)).toBe(true);

  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await vi.waitFor(() => {
    const recovered = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
    expect(recovered?.file).toBeInstanceOf(File);
    expect(recovered?.uploadedAttachmentId).toBe("upload-1");
  });
  await expect.element(page.getByText("Attach again")).not.toBeInTheDocument();
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${alpha.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(app.router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${beta.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});

it("shows Coordinator unread dot on the project row, clears it on open, and re-lights on new reply while away", async () => {
  const visitedBefore = DateTime.makeUnsafe("2026-03-17T19:00:00.000Z");
  const completedAt1 = DateTime.makeUnsafe("2026-03-17T19:15:00.000Z");
  const completedAt2 = DateTime.makeUnsafe("2026-03-17T19:20:00.000Z");
  const completedAt3 = DateTime.makeUnsafe("2026-03-17T19:25:00.000Z");

  const worker = threadWithHistory("coord-dot-worker", 1);
  const baseLead = threadWithHistory("coord-dot-lead", 1);
  const lead = {
    ...baseLead,
    title: "[Coordinator] render",
    updatedAt: completedAt1,
    lastVisitedAt: visitedBefore,
    runs: [
      {
        ...baseLead.runs[0]!,
        completedAt: completedAt1,
      },
    ],
  };
  const projectKey = `${ENVIRONMENT_ID}:/workspace/render`;
  using cleanup = new DisposableStack();
  cleanup.defer(() => useCoordinatorHubStore.getState().clearProjectCoordinator(projectKey));
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  using _environment = installFakeEnvironment([worker, lead], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const workerPath = `/${ENVIRONMENT_ID}/${worker.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [workerPath] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const folderDot = () =>
    document.querySelector<HTMLElement>('[data-testid="sidebar-project-folder-status-dot"]');

  // 1. While viewing another thread, the Coordinator's unseen completion lights up the project row dot.
  await vi.waitFor(() => {
    expect(folderDot()?.getAttribute("data-status-dot")).toBe("unread");
  });

  // 2. Clicking the project row enters Coordinator Hub, persists thread.visit, and clears the unread dot.
  const folder = page.getByTestId("sidebar-project-folder");
  await folder.getByText("render").click();
  await expect.element(page.getByTestId("project-coordinator-hub")).toBeVisible();
  await vi.waitFor(() => {
    expect(folderDot()).toBeNull();
    expect(
      dispatchedCommands().some(
        (command) =>
          command.type === "thread.visit" &&
          command.threadId === lead.id &&
          Date.parse(command.visitedAt) >= DateTime.toEpochMillis(completedAt1),
      ),
    ).toBe(true);
  });

  // 3. While staying on Coordinator Hub, a new completion immediately marks visited and never flashes unread.
  await updateFakeThread(lead.id, (current) => ({
    ...current,
    updatedAt: completedAt2,
    runs: [
      ...current.runs,
      {
        ...current.runs[0]!,
        id: RunId.make("coord-dot-run-2"),
        completedAt: completedAt2,
      },
    ],
  }));
  await vi.waitFor(() => {
    expect(
      dispatchedCommands().some(
        (command) =>
          command.type === "thread.visit" &&
          command.threadId === lead.id &&
          Date.parse(command.visitedAt) >= DateTime.toEpochMillis(completedAt2),
      ),
    ).toBe(true);
  });
  expect(folderDot()).toBeNull();

  // 4. Leaving Coordinator Hub back to the worker thread keeps the dot cleared (no bounce back).
  await router.navigate({ to: workerPath });
  await expect.element(page.getByTestId("project-coordinator-hub")).not.toBeInTheDocument();
  expect(folderDot()).toBeNull();

  // 5. Receiving another Coordinator completion while away lights up the unread dot again.
  await updateFakeThread(lead.id, (current) => ({
    ...current,
    updatedAt: completedAt3,
    runs: [
      ...current.runs,
      {
        ...current.runs[0]!,
        id: RunId.make("coord-dot-run-3"),
        completedAt: completedAt3,
      },
    ],
  }));
  await vi.waitFor(() => {
    expect(folderDot()?.getAttribute("data-status-dot")).toBe("unread");
  });
});

it("lights Coordinator unread dot while the Hub window is unfocused and clears it once focus returns", async () => {
  const visitedBefore = DateTime.makeUnsafe("2026-03-17T19:00:00.000Z");
  const completedAt1 = DateTime.makeUnsafe("2026-03-17T19:15:00.000Z");
  const completedAt2 = DateTime.makeUnsafe("2026-03-17T19:20:00.000Z");

  const baseLead = threadWithHistory("coord-blur-lead", 1);
  const lead = {
    ...baseLead,
    title: "[Coordinator] render",
    updatedAt: completedAt1,
    lastVisitedAt: visitedBefore,
    runs: [
      {
        ...baseLead.runs[0]!,
        completedAt: completedAt1,
      },
    ],
  };
  const projectKey = `${ENVIRONMENT_ID}:/workspace/render`;
  let focused = true;
  using cleanup = new DisposableStack();
  cleanup.defer(() => useCoordinatorHubStore.getState().clearProjectCoordinator(projectKey));
  using _focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  using _environment = installFakeEnvironment([lead], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/coordinator/${encodeURIComponent(projectKey)}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const folderDot = () =>
    document.querySelector<HTMLElement>('[data-testid="sidebar-project-folder-status-dot"]');

  await expect.element(page.getByTestId("project-coordinator-hub")).toBeVisible();
  await vi.waitFor(() => {
    expect(folderDot()).toBeNull();
    expect(
      dispatchedCommands().some(
        (command) =>
          command.type === "thread.visit" &&
          command.threadId === lead.id &&
          Date.parse(command.visitedAt) >= DateTime.toEpochMillis(completedAt1),
      ),
    ).toBe(true);
  });

  // Window stays visible (e.g. second monitor) but loses focus.
  focused = false;
  window.dispatchEvent(new Event("blur"));

  await updateFakeThread(lead.id, (current) => ({
    ...current,
    updatedAt: completedAt2,
    runs: [
      ...current.runs,
      {
        ...current.runs[0]!,
        id: RunId.make("coord-blur-run-2"),
        completedAt: completedAt2,
      },
    ],
  }));

  await vi.waitFor(() => {
    expect(folderDot()?.getAttribute("data-status-dot")).toBe("unread");
  });
  expect(
    dispatchedCommands().some(
      (command) =>
        command.type === "thread.visit" &&
        command.threadId === lead.id &&
        Date.parse(command.visitedAt) >= DateTime.toEpochMillis(completedAt2),
    ),
  ).toBe(false);

  // Returning focus dispatches thread.visit and clears the unread dot.
  focused = true;
  window.dispatchEvent(new Event("focus"));

  await vi.waitFor(() => {
    expect(
      dispatchedCommands().some(
        (command) =>
          command.type === "thread.visit" &&
          command.threadId === lead.id &&
          Date.parse(command.visitedAt) >= DateTime.toEpochMillis(completedAt2),
      ),
    ).toBe(true);
    expect(folderDot()).toBeNull();
  });
});

it("suppresses Coordinator unread dot during 1-RTT in full thread view only while focused", async () => {
  const visitedBefore = DateTime.makeUnsafe("2026-03-17T19:00:00.000Z");
  const completedAt1 = DateTime.makeUnsafe("2026-03-17T19:15:00.000Z");

  const baseLead = threadWithHistory("coord-fullview-lead", 1);
  const lead = {
    ...baseLead,
    title: "[Coordinator] render",
    updatedAt: completedAt1,
    lastVisitedAt: visitedBefore,
    runs: [
      {
        ...baseLead.runs[0]!,
        completedAt: completedAt1,
      },
    ],
  };
  const projectKey = `${ENVIRONMENT_ID}:/workspace/render`;
  let focused = true;
  using cleanup = new DisposableStack();
  cleanup.defer(() => useCoordinatorHubStore.getState().clearProjectCoordinator(projectKey));
  using _focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  // Hold thread.visit so the server watermark lags behind (simulating 1-RTT latency).
  using _environment = installFakeEnvironment([lead], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${lead.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const folderDot = () =>
    document.querySelector<HTMLElement>('[data-testid="sidebar-project-folder-status-dot"]');

  // Focused full thread view suppresses the 1-RTT unread flash.
  await expect.element(page.getByTestId("sidebar-project-folder")).toBeVisible();
  expect(folderDot()).toBeNull();

  // Losing focus stops suppressing the unread dot while the visit has not landed.
  focused = false;
  window.dispatchEvent(new Event("blur"));
  await vi.waitFor(() => {
    expect(folderDot()?.getAttribute("data-status-dot")).toBe("unread");
  });

  // Regaining focus suppresses the dot again while viewing the full thread.
  focused = true;
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => {
    expect(folderDot()).toBeNull();
  });
});

it("merges same-account Antigravity instances in the Coordinator usage popover while keeping distinct accounts separate", async () => {
  const coordinatorInstanceId = ProviderInstanceId.make("antigravity_anticoordinator");
  const coordinatorModelSelection = { instanceId: coordinatorInstanceId, model: "gemini-3-pro" };
  const baseLead = threadWithHistory("coord-usage-dedup-lead", 1, coordinatorModelSelection);
  const lead = {
    ...baseLead,
    title: "[Coordinator] render",
  };
  const projectKey = `${ENVIRONMENT_ID}:/workspace/render`;
  const makeAntigravityProvider = (input: {
    readonly instanceId: string;
    readonly displayName: string;
    readonly email: string;
    readonly checkedAt: string;
    readonly usedPercent: number;
  }) => ({
    instanceId: input.instanceId,
    driver: "antigravity",
    displayName: input.displayName,
    enabled: true,
    installed: true,
    version: "1.5.30",
    status: "ready",
    auth: { status: "authenticated", type: "oauth-personal", email: input.email },
    checkedAt: input.checkedAt,
    models: [{ slug: "gemini-3-pro", name: "Gemini 3 Pro", isCustom: false, capabilities: null }],
    usageLimits: {
      checkedAt: input.checkedAt,
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Session",
          usedPercent: input.usedPercent,
          windowDurationMins: 300,
          resetsAt: "2099-01-01T05:00:00.000Z",
        },
      ],
    },
  });
  using cleanup = new DisposableStack();
  cleanup.defer(() => useCoordinatorHubStore.getState().clearProjectCoordinator(projectKey));
  using _environment = installFakeEnvironment([lead], {
    settings: {
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true },
        antigravity_work: { driver: "antigravity", enabled: true },
        antigravity_anticoordinator: { driver: "antigravity", enabled: true },
      },
    },
    providers: [
      makeAntigravityProvider({
        instanceId: "antigravity",
        displayName: "Antigravity",
        email: "jaccob@example.com",
        checkedAt: "2026-03-17T19:15:00.000Z",
        usedPercent: 25,
      }),
      makeAntigravityProvider({
        instanceId: "antigravity_work",
        displayName: "Antigravity Work",
        email: "work@example.com",
        checkedAt: "2026-03-17T19:12:00.000Z",
        usedPercent: 60,
      }),
      makeAntigravityProvider({
        instanceId: "antigravity_anticoordinator",
        displayName: "Antigravity Coordinator",
        email: "JACCOB@example.com",
        checkedAt: "2026-03-17T19:10:00.000Z",
        usedPercent: 10,
      }),
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/coordinator/${encodeURIComponent(projectKey)}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect.element(page.getByTestId("project-coordinator-hub")).toBeVisible();
  await page.getByRole("button", { name: "Usage limits" }).click();

  const popover = page.getByRole("dialog", { name: "Usage limits" });
  await expect.element(popover).toBeVisible();
  const headings = [...document.querySelectorAll('[data-slot="popover-popup"] h3')].map((node) =>
    node.textContent?.trim(),
  );
  expect(headings).toEqual([
    "Antigravity Coordinator · Antigravity",
    "Antigravity Work (antigravity_work)",
  ]);
  await expect.element(popover.getByText("75%").first()).toBeVisible();
  await expect.element(popover.getByText("40%").first()).toBeVisible();
});

it("a confirmed sidebar rename shows the new title while the server is saving it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rename-pending", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.metadata.update",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const row = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `[role="button"][data-sidebar-row="${threadKey}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  });
  await userEvent.click(page.elementLocator(row));
  await userEvent.keyboard("{F2}");
  const input = await vi.waitFor(() => {
    const element = document.querySelector<HTMLInputElement>(
      `[data-sidebar-row="${threadKey}"] input`,
    );
    expect(element).toHaveFocus();
    return element!;
  });
  await userEvent.fill(page.elementLocator(input), "Deployment tasks");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.metadata.update"),
  );

  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${threadKey}"] input`)).toBeNull(),
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).toContain(
    "Deployment tasks",
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).not.toContain(
    thread.title,
  );
});

it("/fork in an embedded side chat forks from its last completed response", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-fork", 1);
  const sideChat = { ...threadWithHistory("side-fork", 1), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  await expect.element(page.getByText(`Answer 0 for ${sideChat.id}.`)).toBeVisible();

  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  await userEvent.click(sideEditor);
  await insertText("/fork");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(
      dispatchedCommands().find((command) => command.type === "thread.fork"),
      "side chat /fork dispatches thread.fork",
    ).toEqual(
      expect.objectContaining({
        sourceThreadId: sideChat.id,
        sourcePoint: { type: "run", runId: sideChat.runs[0]!.id },
      }),
    );
  });
  await expect
    .element(page.getByRole("textbox", { name: `Message ${sideChat.title} fork`, exact: true }))
    .toBeVisible();
  expect(readComposerDraftPrompt(sideChatRef)).toBe("");
});

it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  using _environment = installFakeEnvironment([thread, aliasThread], { acceptCommands: true });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await userEvent.keyboard("{Escape}");
  await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await vi.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );
});

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** A Claude thread whose 250k-token context went cold long ago, with its native thread kept for handoff. */
function coldClaudeThread(threadId = "thread-claude") {
  const thread = threadWithHistory(threadId, 3, {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  });
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-claude"),
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE,
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: CLAUDE_DRIVER, nativeId: "native-claude", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: { usedTokens: 250_000, maxTokens: 1_000_000 },
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  return { ...thread, providerThreads: [providerThread] };
}

it("sends a Codex follow-up on a cold Claude thread without compacting first", async () => {
  const thread = coldClaudeThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(compactAndSend).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  await expect.element(compactAndSend).not.toBeInTheDocument();
  // Picking a model leaves the composer's settings menu open.
  await userEvent.keyboard("{Escape}");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "keep going");
  await userEvent.keyboard("{Enter}");

  const messages = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch"
        ? [{ text: command.text, instanceId: command.modelSelection?.instanceId }]
        : [],
    );
  const sent = { text: "keep going", instanceId: CODEX_PROVIDER.instanceId };
  await vi.waitFor(() => expect(messages()).toContainEqual(sent));
  expect(messages()).toEqual([sent]);
});

async function openBootstrapThread(codex: Record<string, unknown>) {
  const thread = { ...threadWithHistory("thread-bootstrap", 0), title: "New thread" };
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([thread], { providers: [codex, CLAUDE_PROVIDER], acceptCommands: true }),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  return stack.move();
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});
