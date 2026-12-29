import stylesheet from "~/index.css?inline";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { deriveTimelineWorking } from "~/components/ChatView.logic";
import { environmentCatalog } from "~/connection/catalog";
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
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import { getRouter } from "~/router";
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
  assistantItem,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  pushThreadEvent,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { trackPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { act, fakeTimers, render, stubGlobal } from "../../test/render";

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

function hostClockAhead(aheadMs: number): Disposable {
  recordServerClock(ENVIRONMENT_ID, {
    serverTimeMs: aheadMs,
    requestedAtMs: 0,
    receivedAtMs: 0,
  });
  return {
    [Symbol.dispose]: () =>
      recordServerClock(ENVIRONMENT_ID, {
        serverTimeMs: undefined,
        requestedAtMs: 0,
        receivedAtMs: 0,
      }),
  };
}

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
  using _hostClock = hostClockAhead(120_000);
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
  await expect.element(setup.getByText(/^\d\.\ds$/).first()).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it("reports a first send that stopped because the user left, and keeps the draft", async () => {
  using _environment = installFakeEnvironment([]);
  const workspace = Promise.withResolvers<{
    envMode: "local" | "worktree";
    startFromOrigin: boolean;
  }>();
  // A worktree launch waits for the project's layout commands.
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  const draftId = DraftId.make("draft-leave-after-send");
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const other = threadWithHistory("leave-after-send-other", 1);
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId: ThreadId.make("thread-leave-after-send"),
    envMode: "local",
  });
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  const launch = vi.fn(() => Effect.never);
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
  await using app = await openApp(`/draft/${draftId}`);
  trackPendingWorkspaceDefault(
    draftId,
    projectRef,
    { envMode: "local", startFromOrigin: false },
    workspace.promise,
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("send after leaving");
  await userEvent.keyboard("{Enter}");
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
  );
  workspace.resolve({ envMode: "worktree", startFromOrigin: false });
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Open draft", exact: true }));
  await expect.element(editor).toHaveTextContent("send after leaving");
  expect(launch).not.toHaveBeenCalled();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Message not sent")).not.toBeInTheDocument();
});

it("a waiting send follows Auto balance to another machine, but not a project switch", async () => {
  const other = EnvironmentId.make("environment-render-other");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: ProjectId.make("project-docs"), title: "docs" }],
    repositoryIdentity: {
      canonicalKey: "github.com/render/render",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/render/render",
      },
    },
  });
  let busy = other;
  let reading: Promise<unknown> = Promise.resolve();
  using _resources = answerRpc(WS_METHODS.serverGetHostResources, (_input, environmentId) =>
    Effect.promise(() => reading).pipe(
      Effect.as({
        sampledAt: 0,
        cpuUtilization: environmentId === busy ? 0.9 : 0.1,
        cpuCount: 8,
        availableMemoryBytes: 8_000,
        totalMemoryBytes: 16_000,
      }),
    ),
  );
  const launchedOn: EnvironmentId[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (_input, environmentId) => {
    launchedOn.push(environmentId);
    return Effect.never;
  });
  const draftId = DraftId.make("draft-auto-moves");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-moves"),
      envMode: "local",
      workspaceExplicit: true,
    });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, other);
  });
  await using app = await openApp(`/draft/${draftId}`);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    loadBalancingEnabled: true,
  });
  const connectionId = "bearer:other";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ environmentId: other, label: "Other", connectionId }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: other,
        label: "Other",
        httpBaseUrl: "http://other.test",
        wsBaseUrl: "ws://other.test",
      }),
      credential: new BearerConnectionCredential({ token: "token" }),
    }),
  );
  const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);
  await vi.waitFor(() => expect(draft()?.loadBalancedEnvironmentId).toBe(ENVIRONMENT_ID));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("run where there is room");
  busy = ENVIRONMENT_ID;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launchedOn).toEqual([other]));
  expect(page.getByText("Message not sent").query()).toBeNull();

  using _files = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "t3.json",
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    }),
  );
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const store = useComposerDraftStore.getState();
  const changedNotice = page.getByText(/^Draft changed while preparing this message/);
  for (const wait of ["pick", "base"] as const) {
    const switched = DraftId.make(`draft-project-switch-${wait}`);
    const loaded = Promise.withResolvers<void>();
    store.setProjectDraftThreadId(projectRef, switched, {
      threadId: ThreadId.make(`thread-project-switch-${wait}`),
      envMode: "worktree",
      workspaceExplicit: true,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: ENVIRONMENT_ID,
    });
    // A model picked by hand moves along, so the switch itself is no edit.
    store.setModelSelection(
      switched,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      { explicit: true },
    );
    const listRefs = vi.fn((_input: never, _environmentId: EnvironmentId) =>
      Effect.promise(() => loaded.promise).pipe(Effect.as({ refs: [] })),
    );
    using _refs = answerRpc(WS_METHODS.vcsListRefs, listRefs);
    if (wait === "pick") reading = loaded.promise;
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId: switched } });
    await expect.element(editor).toHaveTextContent("");
    await userEvent.click(editor);
    await insertText("start in the right place");
    await userEvent.keyboard("{Enter}");
    if (wait === "base")
      await vi.waitFor(() => expect(listRefs).toHaveBeenCalledWith(expect.anything(), other));
    await userEvent.click(page.getByRole("combobox", { name: "render" }));
    await userEvent.click(page.getByRole("option", { name: /docs\s*On / }));
    await vi.waitFor(() => expect(store.getDraftSession(switched)?.environmentId).toBe(other));
    loaded.resolve();
    // The message was meant for the first project, so nothing may start in the picked one.
    await expect.element(changedNotice).toBeVisible();
    expect(launchedOn).toEqual([other]);
  }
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

it("a message sends in browsers without Promise.withResolvers, such as Safari before 17.4", async () => {
  const thread = threadWithHistory("send-old-safari", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Hi?");

  const withResolvers = Object.getOwnPropertyDescriptor(Promise, "withResolvers")!;
  using _oldSafari = {
    [Symbol.dispose]: () => Object.defineProperty(Promise, "withResolvers", withResolvers),
  };
  Reflect.deleteProperty(Promise, "withResolvers");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(editor).not.toHaveTextContent("Hi?");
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

it.each([390, 920])("one-click effort on matching model slugs at %i", async (width) => {
  await using stack = new AsyncDisposableStack();
  const { innerWidth, innerHeight } = window;
  stack.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, 844);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  stack.defer(() => style.remove());
  const thread = threadWithHistory("quick-effort-" + width, 0);
  const providers = ["codex", "work"].map((instanceId) => ({
    ...CODEX_PROVIDER,
    instanceId,
    displayName: instanceId === "work" ? "Work" : "Personal",
    models: [
      ...CODEX_PROVIDER.models,
      // Overflow matters: Chromium puts scrollable lists in the native tab order.
      ...Array.from({ length: 4 }, (_, i) => ({
        ...CODEX_PROVIDER.models[0]!,
        slug: `extra-${i}`,
        name: `Extra ${i}`,
      })),
    ].map((model) => ({
      ...model,
      name: instanceId === "work" ? "Work " + model.name : model.name,
      capabilities: {
        optionDescriptors: [
          {
            id: instanceId === "work" ? "work_level" : "reasoningEffort",
            role: "reasoning",
            type: "select",
            label: "Reasoning",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
              { id: "ultra", label: "Ultra" },
              { id: "persistent", label: "persistent" },
            ],
          },
          { id: "fastMode", type: "boolean", label: "Fast", currentValue: false },
        ],
      },
    })),
  }));
  const settings = {
    favorites: providers.flatMap((provider) =>
      provider.models.map((model) => ({ provider: provider.instanceId, model: model.slug })),
    ),
    providerInstances: { work: { driver: "codex", enabled: true, config: {} } },
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers,
    settings,
  });
  const favorites = vi.fn(() => Effect.succeed(settings));
  using _save = answerRpc(WS_METHODS.serverUpdateSettings, favorites);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    effortDisplay: "label",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  (editor.element() as HTMLElement).focus();
  await userEvent.keyboard("draft /model ");
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toHaveFocus();
  const work = page.getByRole("option", { name: /Work GPT-5\.5/ });
  const personal = page.getByRole("option", { name: /GPT-5\.5.*Personal/ });
  await page
    .getByRole("toolbar", { name: "Providers" })
    .getByRole("button", { name: "Favorites" })
    .click();
  await expect.element(search).toHaveFocus();
  await expect.element(work).toBeVisible();
  const levels = page.getByRole("slider", { name: "Reasoning" });
  const initial = levels.element().getAttribute("aria-valuetext");
  const labels = document.querySelectorAll("[data-model-picker-effort] button[tabindex='-1']");
  expect(labels).toHaveLength(7);
  for (const label of labels) expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1);
  await expect
    .element(page.getByRole("toolbar", { name: "Providers" }))
    .toHaveAttribute("aria-orientation", "horizontal");
  await userEvent.keyboard("{ArrowDown}{Alt>}{Enter}{/Alt}");
  await vi.waitFor(() =>
    expect(favorites).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          setModelFavorites: [expect.objectContaining({ favorite: false })],
        }),
      }),
    ),
  );
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  await expect.element(levels).toHaveFocus();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await vi.waitFor(() =>
    expect(document.activeElement?.closest("[data-model-picker-sidebar]")).not.toBeNull(),
  );
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(search).toHaveFocus();
  for (const row of [work, personal, work]) await row.hover();
  const effort = work.getByRole("button", { name: "Reasoning: Max" });
  await effort.hover();
  await expect.element(work.getByText("Max")).toBeVisible();
  expect(levels.element().getAttribute("aria-valuetext")).toBe(initial);
  const picks = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");
  expect(picks()).toHaveLength(0);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  await page.screenshot({ path: `__screenshots__/quick-effort-${width}.png` });
  await effort.click();
  await expect.element(editor).toHaveFocus();
  const selected = {
    instanceId: "work",
    model: "gpt-5.5",
    options: [{ id: "work_level", value: "max" }],
  };
  // Changing instances stays local until send; an intermediate write can replace a live session.
  expect(picks()).toHaveLength(0);
  await userEvent.keyboard("/model ");
  await expect.element(levels).toHaveAttribute("aria-valuetext", "Max");
  const permissionButton = document.querySelector<HTMLButtonElement>(
    "[data-composer-permissions-trigger]",
  );
  if (!permissionButton) throw new Error("Missing permissions");
  await userEvent.click(permissionButton);
  const permissions = page.getByRole("slider", { name: "Permissions" });
  await expect.element(permissions).toHaveFocus();
  await userEvent.keyboard("{Home}");
  await expect.element(permissions).toHaveAttribute("aria-valuetext", "Supervised");
  await page.screenshot({ path: `__screenshots__/permissions-${width}.png` });
  await userEvent.keyboard("{Escape}");
  await expect.element(permissions).not.toBeInTheDocument();
  await expect.element(search).toBeVisible();
  expect(dispatchedCommands().some((command) => command.type === "thread.runtime-mode.set")).toBe(
    false,
  );
  await userEvent.keyboard("{Escape}");
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("kept{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "draft kept",
        modelSelection: expect.objectContaining({
          instanceId: "work",
          model: "gpt-5.5",
          options: expect.arrayContaining(selected.options),
        }),
      }),
    ),
  );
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

it.each([390, 920])("keyboard model and effort picker at %i", async (width) => {
  await using stack = new AsyncDisposableStack();
  const { innerWidth, innerHeight } = window;
  stack.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, 844);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  stack.defer(() => style.remove());
  const thread = threadWithHistory("model-rail-" + width, 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [
      {
        ...CODEX_PROVIDER,
        models: CODEX_PROVIDER.models.map((model) => ({
          ...model,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                type: "select",
                label: "Reasoning",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        })),
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    effortDisplay: "label",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  if (width === 390) {
    const expand = page.getByRole("button", { name: "Expand composer" });
    await expect.element(expand).toBeVisible();
    (expand.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
  }
  await expect.element(editor).toBeVisible();
  (editor.element() as HTMLElement).focus();
  await userEvent.keyboard(
    "Keep  safe{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}/model",
  );
  await expect.element(page.getByRole("option", { name: /^\/model/ })).toBeVisible();
  await userEvent.keyboard(" ");
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("none-such{Escape}");
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("/model gpt");
  await expect.element(search).toHaveValue("gpt");
  await expect.element(page.getByRole("option", { name: /GPT-5.5/ })).toBeVisible();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("slider", { name: "Choose model" })).not.toBeInTheDocument();
  const slider = page.getByRole("slider", { name: "Reasoning" });
  await userEvent.keyboard("{Tab}");
  await expect.element(slider).toHaveFocus();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{Home}{ArrowDown}");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="option"][data-highlighted]')?.textContent).toContain(
      "GPT-5.5",
    ),
  );
  await userEvent.keyboard("{Enter}");
  await expect.element(editor).toHaveFocus();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("Missing model trigger");
  await vi.waitFor(() => expect(trigger.textContent).toContain("GPT-5.5"));
  const levels = ["Low", "Medium", "High"];
  const current = levels.findIndex((level) => trigger.textContent.includes(level));
  expect(current).toBeGreaterThanOrEqual(0);
  for (const shift of [false, true]) {
    for (let i = 1; i <= 3; i++) {
      await userEvent.keyboard(shift ? "{Shift>}{Tab}{/Shift}" : "{Tab}");
      await expect.element(editor).toHaveFocus();
      await vi.waitFor(() =>
        expect(trigger.textContent).toContain(levels[(current + (shift ? -i : i) + 3) % 3]),
      );
    }
  }
  await userEvent.keyboard("draft{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "message.dispatch",
          text: "Keep draft safe",
          modelSelection: expect.objectContaining({ model: "gpt-5.5" }),
        }),
      ]),
    ),
  );
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("{Escape}{Tab}");
  await expect.element(editor).not.toHaveFocus();
});

it("sends the draft once at the fastest speed, then sends normally and leaves the queue head available", async () => {
  const history = threadWithHistory("speed-shortcut", 2);
  const head = { ...history.runs[1]!, status: "queued" as const, queueHeld: true };
  using _environment = installFakeEnvironment([{ ...history, runs: [history.runs[0]!, head] }], {
    acceptCommands: true,
    providers: [
      {
        ...CODEX_PROVIDER,
        models: CODEX_PROVIDER.models.map((model) => ({
          ...model,
          capabilities: {
            optionDescriptors: [
              {
                id: "serviceTier",
                type: "select",
                label: "Speed",
                options: [
                  { id: "default", label: "Standard", isDefault: true },
                  { id: "priority", label: "Fast" },
                  { id: "ultrafast", label: "Ultrafast" },
                ],
              },
              {
                id: "reasoningEffort",
                type: "select",
                label: "Reasoning",
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "ultra", label: "Ultra" },
                ],
              },
            ],
          },
        })),
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${history.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Speed draft");
  const mod = navigator.platform.includes("Mac") ? "Meta" : "Control";
  const chord = `{${mod}>}{Shift>}{Enter}{/Shift}{/${mod}}`;
  await userEvent.keyboard(chord);
  const sends = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await vi.waitFor(() => expect(sends()).toHaveLength(1));
  expect(sends()[0]).toMatchObject({
    text: "Speed draft",
    turnSpeed: {
      speed: { id: "serviceTier", value: "ultrafast" },
      effort: { id: "reasoningEffort", value: "ultra" },
    },
  });
  await expect.element(editor).toHaveTextContent("");
  await userEvent.click(editor);
  await insertText("Ordinary draft");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sends()).toHaveLength(2));
  expect(sends()[1]?.text).toBe("Ordinary draft");
  expect(sends()[1]?.turnSpeed).toBeUndefined();
  expect(sends()[0]?.modelSelection).toEqual(sends()[1]?.modelSelection);
  expect(dispatchedCommands().some((command) => command.type === "queued-run.start")).toBe(false);
  await userEvent.click(editor);
  await userEvent.keyboard(chord);
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.start", runId: head.id }),
    ),
  );
  expect(sends()).toHaveLength(2);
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

it("a mounted thread view lets go of the thread structures it has replaced", async () => {
  // Items are shared with the fixture, so a reopen's snapshot also carries the earlier updates.
  const history = threadWithHistory("updated", 3);
  const items = [...history.items];
  const updated = { ...history, items };
  const other = threadWithHistory("other", 3);
  using _environment = installFakeEnvironment([updated, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const open = async (threadId: ThreadId, text: string) => {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      }),
    );
    await expect.element(page.getByText(text).first()).toBeVisible();
  };
  const structureAtom = environmentThreadDetails.quietThreadAtom(
    scopeThreadRef(ENVIRONMENT_ID, updated.id),
  );

  // Each round, a new answer arrives while the thread is shown, then the user switches away.
  const shown: Array<WeakRef<object>> = [];
  await open(other.id, "Answer 2 for other.");
  for (let round = 0; round < 6; round++) {
    await open(updated.id, round === 0 ? "Answer 2 for updated." : `Update ${round - 1}.`);
    const update = assistantItem(
      updated.id,
      RunId.make("updated-run-2"),
      `updated-update-${round}`,
      6 + round,
      `Update ${round}.`,
    );
    items.push(update);
    await act(() => emitThreadEvent(updated.id, { type: "turn-item.updated", payload: update }));
    await expect.element(page.getByText(`Update ${round}.`)).toBeVisible();
    shown.push(new WeakRef(appAtomRegistry.get(structureAtom)!.projection));
    await open(other.id, "Answer 2 for other.");
  }
  // The thread keeps its latest structure, and the timeline may remember the one before it.
  // Pending work can hold an old structure briefly on a slow machine, so collect until it settles.
  await vi.waitFor(async () => {
    await cdp().send("HeapProfiler.collectGarbage");
    const kept = shown
      .slice(0, -2)
      .flatMap((structure, round) => (structure.deref() ? [round] : []));
    expect(kept).toEqual([]);
  });
});

it("selects an ACP skill after /swarm and dispatches it with the active team", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  stack.defer(() => style.remove());
  const instanceId = ProviderInstanceId.make("local-omp");
  const thread = threadWithHistory("swarm-skill", 0, { instanceId, model: "gpt-5.4" });
  const provider = {
    ...CODEX_PROVIDER,
    instanceId,
    driver: "acpRegistry",
    displayName: "OMP",
    skills: [{ name: "delulu", path: "acp://skill/delulu", scope: "agent", enabled: true }],
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [provider],
    settings: {
      providerInstances: {
        [instanceId]: {
          driver: "acpRegistry",
          enabled: true,
          config: { source: "local", commandPath: "omp", commandArgs: ["acp"] },
        },
      },
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await page.getByRole("button", { name: "Use automatic swarm" }).click();
  await page.getByTestId("composer-editor").click();
  await insertText("/swarm $delulu");
  const skill = page.getByText("Provider Skill", { exact: true });
  await expect.element(skill).toBeVisible();
  await expect.element(page.getByText("delulu", { exact: true })).toBeVisible();
  await page.screenshot({ path: "__screenshots__/swarm-skill.png" });
  await skill.click();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "$delulu",
        context: expect.objectContaining({ team: expect.objectContaining({ mode: "swarm" }) }),
      }),
    ),
  );
});

it("renders the dedicated All Hands stream and routes human replies without starting the normal composer", async () => {
  const parent = threadWithHistory("parent-discussion", 0);
  const room = threadWithHistory("forum:room:discussion", 0);
  using _environment = installFakeEnvironment([parent, room], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${room.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByRole("region", { name: "All Hands discussion" })).toBeVisible();
  const target = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const now = DateTime.makeUnsafe(1000);
  const common = {
    threadId: room.id,
    nodeId: null,
    runId: null,
    streaming: false,
    createdAt: now,
    updatedAt: now,
    attachments: [],
    creationSource: "server",
    createdBy: "agent",
    role: "assistant",
  } as const;
  await act(() =>
    emitThreadEvent(room.id, {
      type: "message.updated",
      payload: {
        ...common,
        id: MessageId.make("topic"),
        text: "Which route?",
        forum: {
          sequence: 1,
          author: parent.id,
          kind: "open",
          requestId: "open",
          roster: {
            mode: "forum",
            kind: "code",
            autoSize: false,
            pool: [],
            skills: [],
            sources: [],
            evaluation: "none",
            synthesis: false,
            helpers: [
              {
                id: "6f482735-367c-4a2b-b546-25d5e4d9403e",
                role: "Reviewer",
                instructions: "",
                target,
              },
            ],
            forum: { chair: target, evaluator: "decision", autonomous: false, maxPosts: 12 },
          },
        },
      },
    }),
  );
  await expect.element(page.getByText("Context handoff")).toBeVisible();
  await act(() =>
    emitThreadEvent(room.id, {
      type: "message.updated",
      payload: {
        ...common,
        id: MessageId.make("finding"),
        text: "#2 · Reviewer · finding\n\nUse the bypass.",
        forum: {
          sequence: 2,
          author: ThreadId.make("forum:peer:discussion:0"),
          kind: "finding",
          requestId: "post",
        },
      },
    }),
  );
  await expect.element(page.getByText("Use the bypass.")).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Reply to message #2" }).click();
  await page.getByRole("textbox", { name: "Reply to All Hands" }).fill("Show evidence");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: room.id,
        text: "Show evidence",
        context: expect.objectContaining({ forumReplyTo: 2 }),
      }),
    ),
  );
});

it("keeps All Hands on a refused send and consumes it only after a successful retry", async () => {
  const thread = threadWithHistory("all-hands-retry", 0);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await insertText("Which route?");
  await page.getByRole("button", { name: "Configure swarm" }).click();
  await page.getByRole("button", { name: "All Hands", exact: true }).click();
  await page.getByRole("button", { name: "Apply once" }).click();
  const applied = page.getByRole("button", { name: "Remove All Hands from draft" });
  await expect.element(applied).toBeVisible();
  expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(false);
  {
    using refusal = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      Effect.fail(new LaunchRefused()),
    );
    await editor.click();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(refusal.calls).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          text: "Which route?",
          context: expect.objectContaining({ team: expect.objectContaining({ mode: "forum" }) }),
        }),
      ),
    );
    refusal.release();
    await expect.element(editor).toHaveTextContent("Which route?");
    await expect.element(applied).toBeVisible();
  }
  await editor.click();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "Which route?",
        context: expect.objectContaining({ team: expect.objectContaining({ mode: "forum" }) }),
      }),
    ),
  );
  await expect.element(applied).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Use automatic swarm" }))
    .toHaveAttribute("aria-pressed", "false");
});

it("shows only observed activity under its Swarm request and opens that run in Hive", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  stack.defer(() => style.remove());
  const thread = threadWithHistory("request-activity", 2);
  const latest = thread.runs[1]!;
  const team = {
    mode: "swarm",
    autoSize: true,
    helpers: [],
    kind: "code",
    pool: [],
    skills: [],
    sources: [],
    evaluation: "lead",
    synthesis: true,
  } as const;
  using _environment = installFakeEnvironment(
    [
      {
        ...thread,
        items: thread.items.map((item) =>
          item.type === "user_message"
            ? { ...item, context: { version: 1 as const, records: [], team } }
            : item,
        ),
      },
    ],
    { acceptCommands: true },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  // Expand the earlier completed task folded by the task accordion so both Swarm cards are visible.
  await expect.element(page.getByText("No helper tasks recorded for this turn.")).toBeVisible();
  const collapsedTaskToggle = document.querySelector<HTMLButtonElement>(
    'button[data-task-accordion-id][aria-expanded="false"]',
  );
  if (collapsedTaskToggle) {
    await page.elementLocator(collapsedTaskToggle).click();
  }
  await expect.element(page.getByText("No helper tasks recorded for this turn.")).toHaveLength(2);
  const agent = {
    id: NodeId.make("observed-worker"),
    threadId: thread.id,
    runId: latest.id,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned" as const,
    createdBy: "agent" as const,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: latest.providerInstanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make("observed-worker-thread"),
    nativeTaskRef: null,
    prompt: "",
    title: "Check imports",
    model: null,
    status: "running" as const,
    result: null,
    startedAt: latest.requestedAt,
    completedAt: null,
    updatedAt: latest.requestedAt,
  };

  await act(() => emitThreadEvent(thread.id, { type: "subagent.updated", payload: agent }));
  await expect.element(page.getByText("1 Running", { exact: true })).toBeVisible();
  await expect.element(page.getByText("No helper tasks recorded for this turn.")).toHaveLength(1);
  const rows = document.querySelectorAll("[data-swarm-request]");
  expect(rows[0]?.textContent).not.toContain("Check imports");
  expect(rows[1]?.textContent).toContain("Check imports");
  await page.screenshot({ path: "__screenshots__/swarm-inline.png" });
  await page.elementLocator(rows[1]!).getByRole("button", { name: "Hive" }).click();
  const hive = page.getByRole("dialog", { name: "Swarm" });
  await expect.element(hive.getByText("Check imports", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await act(() =>
    emitThreadEvent(thread.id, {
      type: "subagent.updated",
      payload: { ...agent, status: "failed" },
    }),
  );
  await expect.element(page.getByText("1 Failed", { exact: true })).toBeVisible();
  expect(rows[1]!.scrollWidth).toBeLessThanOrEqual(rows[1]!.clientWidth);
});

it("recovers Swarm Lead status and tracks helpers spawned by a retried continuation run", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  stack.defer(() => style.remove());
  const thread = threadWithHistory("swarm-lead-recovery", 1);
  const failedLead = { ...thread.runs[0]!, status: "failed" as const };
  const retriedLead = {
    ...thread.runs[0]!,
    id: RunId.make("run-lead-retry"),
    ordinal: failedLead.ordinal + 1,
    status: "running" as const,
    completedAt: null,
    restartContinuationOfRunId: failedLead.id,
  };
  const team = {
    mode: "swarm",
    autoSize: true,
    helpers: [],
    kind: "code",
    pool: [],
    skills: [],
    sources: [],
    evaluation: "lead",
    synthesis: true,
  } as const;
  using _environment = installFakeEnvironment(
    [
      {
        ...thread,
        runs: [failedLead],
        items: thread.items.map((item) =>
          item.type === "user_message"
            ? { ...item, context: { version: 1 as const, records: [], team } }
            : item,
        ),
      },
    ],
    { acceptCommands: true },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("Lead: Failed")).toBeVisible();

  await act(() => emitThreadEvent(thread.id, { type: "run.created", payload: retriedLead }));
  await expect.element(page.getByText("Lead: Running")).toBeVisible();
  await expect.element(page.getByText("Lead: Failed")).not.toBeInTheDocument();

  const helperAgent = {
    id: NodeId.make("retry-helper"),
    threadId: thread.id,
    runId: retriedLead.id,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned" as const,
    createdBy: "agent" as const,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: retriedLead.providerInstanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make("retry-helper-thread"),
    nativeTaskRef: null,
    prompt: "",
    title: "Verify migration",
    model: null,
    status: "running" as const,
    result: null,
    startedAt: retriedLead.requestedAt,
    completedAt: null,
    updatedAt: retriedLead.requestedAt,
  };
  await act(() => emitThreadEvent(thread.id, { type: "subagent.updated", payload: helperAgent }));
  await expect.element(page.getByText("1 Running", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Verify migration", { exact: true })).toBeVisible();

  // Rolled-back retry runs and their helpers must not leak into the Swarm card or Hive.
  const rolledBackLead = {
    ...retriedLead,
    id: RunId.make("run-lead-rolled-back"),
    ordinal: retriedLead.ordinal + 1,
    status: "rolled_back" as const,
    restartContinuationOfRunId: retriedLead.id,
  };
  await act(() => emitThreadEvent(thread.id, { type: "run.created", payload: rolledBackLead }));
  await act(() =>
    emitThreadEvent(thread.id, {
      type: "subagent.updated",
      payload: {
        ...helperAgent,
        id: NodeId.make("rolled-back-helper"),
        runId: rolledBackLead.id,
        childThreadId: ThreadId.make("rolled-back-helper-thread"),
        title: "Stale rolled-back helper",
      },
    }),
  );

  // Completing the retried Lead transitions the card out of Running to Done and Hive shows its helper.
  await act(() =>
    emitThreadEvent(thread.id, {
      type: "run.updated",
      payload: { ...retriedLead, status: "completed", completedAt: retriedLead.requestedAt },
    }),
  );
  await expect.element(page.getByText("Lead: Done")).toBeVisible();
  await expect.element(page.getByText("1 Running", { exact: true })).toBeVisible();

  const swarmCard = document.querySelector("[data-swarm-request]");
  expect(swarmCard).not.toBeNull();
  await page.elementLocator(swarmCard!).getByRole("button", { name: "Hive" }).click();
  const hive = page.getByRole("dialog", { name: "Swarm" });
  await expect.element(hive.getByText("Verify migration", { exact: true })).toBeVisible();
  await expect.element(hive.getByText("Stale rolled-back helper")).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
});

it("allows toggling Swarm Auto off and keeps it on across Enter when enabled", async () => {
  const thread = threadWithHistory("sticky-swarm", 0);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  const enable = page.getByRole("button", { name: "Use automatic swarm" });
  const disable = page.getByRole("button", { name: "Remove team from draft" });
  await enable.click();
  await disable.click();
  await expect.element(enable).toHaveAttribute("aria-pressed", "false");
  await enable.click();
  const history = threadWithHistory("sticky-swarm", 2);
  for (const [index, text] of ["Inspect this change", "Check the next change"].entries()) {
    await editor.click();
    await insertText(text);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          text,
          context: expect.objectContaining({
            team: expect.objectContaining({ mode: "swarm", autoSize: true }),
          }),
        }),
      ),
    );
    const sent = dispatchedCommands().find(
      (command) => command.type === "message.dispatch" && command.text === text,
    );
    if (sent?.type !== "message.dispatch") throw new Error("Missing dispatched message");
    await act(() =>
      emitThreadEvent(thread.id, {
        type: "run.created",
        payload: { ...history.runs[index]!, userMessageId: sent.messageId },
      }),
    );
    await expect.element(editor).not.toHaveTextContent(text);
    await expect.element(disable).toHaveAttribute("aria-pressed", "true");
    await expect.element(disable.getByText("Auto")).toBeVisible();
  }
  await page.screenshot({ path: "__screenshots__/swarm-after-enter.png" });
  await disable.click();
  await expect.element(enable).toHaveAttribute("aria-pressed", "false");
});

it.each([390, 920])("binds a helper effort without changing the lead at %i px", async (width) => {
  await using stack = new AsyncDisposableStack();
  const { innerWidth, innerHeight } = window;
  stack.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, 844);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  stack.defer(() => style.remove());
  const thread = threadWithHistory("team-pin-" + width, 0);
  const provider = {
    ...CODEX_PROVIDER,
    models: CODEX_PROVIDER.models.map((model) => ({
      ...model,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            role: "reasoning",
            type: "select",
            label: "Reasoning",
            options: [
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    })),
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [provider],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await insertText("Inspect this change");
  await page.getByRole("button", { name: "Configure swarm" }).click();
  const panel = page.getByRole("dialog", { name: "Swarm composer" });
  await panel.getByRole("button", { name: "Compare", exact: true }).click();
  await panel.getByText("Assignments", { exact: true }).click();
  await panel.getByRole("button", { name: "Choose helper model" }).first().click();
  const slider = page.getByRole("slider", { name: "Reasoning" });
  await page.getByPlaceholder("Search models...").click();
  await userEvent.keyboard("{Tab}");
  await expect.element(slider).toHaveFocus();
  await userEvent.keyboard("{End}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "High");
  await userEvent.keyboard("{Home}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Medium");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByPlaceholder("Search models...")).not.toBeInTheDocument();
  await panel.getByRole("button", { name: "Choose helper model" }).first().click();
  const row = page.getByRole("option", { name: /GPT-5\.5/ }).first();
  await row.hover();
  await row.getByRole("button", { name: "Reasoning: High" }).click();
  await expect.element(page.getByPlaceholder("Search models...")).not.toBeInTheDocument();
  await page.screenshot({ path: `__screenshots__/team-pinned-${width}.png` });
  await panel.getByRole("button", { name: "Review request" }).click();
  await page.getByRole("button", { name: "Apply to draft" }).click();
  expect(
    dispatchedCommands().some(
      (c) => c.type === "message.dispatch" || c.type === "thread.model-selection.set",
    ),
  ).toBe(false);
  await editor.click();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "Inspect this change",
        modelSelection: expect.objectContaining({ model: "gpt-5.4" }),
        context: expect.objectContaining({
          team: expect.objectContaining({
            mode: "compare",
            helpers: [
              expect.objectContaining({
                target: {
                  instanceId: "codex",
                  model: "gpt-5.5",
                  options: [{ id: "reasoningEffort", value: "high" }],
                },
              }),
              expect.not.objectContaining({ target: expect.anything() }),
            ],
          }),
        }),
      }),
    ),
  );
});

it.each([390, 920])("keeps workflow and Swarm on drafts and threads at %i px", async (width) => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  await using viewport = new AsyncDisposableStack();
  const { innerWidth, innerHeight } = window;
  viewport.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, 844);
  const thread = threadWithHistory(`hive-command-${width}`, 0);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make(`draft-hive-${width}`);
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make(`draft-hive-${width}`),
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  const checkBar = async (surface: string) => {
    await page.screenshot({ path: `__screenshots__/workflow-${surface}-${width}.png` });
    const bar = document.querySelector<HTMLElement>("[data-thread-workflow-status-bar]");
    expect(bar?.dataset.workflowState).toBe("uninitialized");
    expect(bar!.scrollWidth).toBeLessThanOrEqual(bar!.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    const shell = editor.element().closest<HTMLElement>('[data-slot="composer-shell"]')!;
    expect(shell.scrollWidth).toBeLessThanOrEqual(shell.clientWidth);
    return {
      composer: shell.querySelector('[data-slot="composer-host"]')!.getBoundingClientRect().height,
      bar: bar!.offsetHeight,
    };
  };
  const height = await checkBar("draft");
  const hive = page.getByRole("button", { name: "Hive", exact: true });
  await page.getByRole("button", { name: "Configure swarm" }).click();
  const panel = page.getByRole("dialog", { name: "Swarm composer" });
  await expect.element(panel.getByText("Team & roles")).toBeVisible();
  const size = panel.getByRole("slider", { name: "Number of helpers" });
  expect(panel.getByText("Team & roles").element().closest("details")?.open).toBe(false);
  expect(panel.element().scrollWidth).toBeLessThanOrEqual(panel.element().clientWidth + 1);
  await page.screenshot({ path: `__screenshots__/swarm-quick-${width}.png` });
  await panel.getByText("Team & roles").click();
  await expect.element(size).toBeVisible();
  await panel.getByRole("button", { name: "Apply to draft" }).click();
  await expect.element(page.getByRole("button", { name: "Remove team from draft" })).toBeVisible();
  expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(false);
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.team?.autoSize).toBe(true);
  await page.screenshot({ path: `__screenshots__/swarm-ready-${width}.png` });
  await page.getByRole("button", { name: "Configure swarm" }).click();
  await expect.element(panel).toBeVisible();
  await panel.getByRole("button", { name: "Compare", exact: true }).click();
  await panel.getByText("Assignments", { exact: true }).click();
  await expect.element(panel.getByRole("button", { name: "Choose helper model" })).toHaveLength(2);
  expect(panel.element().scrollWidth).toBeLessThanOrEqual(panel.element().clientWidth + 1);
  await page.screenshot({ path: `__screenshots__/team-compare-${width}.png` });
  await panel.getByRole("button", { name: "Review request" }).click();
  await page.getByRole("button", { name: "Apply to draft" }).click();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.team?.mode).toBe("compare");
  await page.getByRole("button", { name: "Remove team from draft" }).click();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.team ?? null).toBeNull();
  await hive.click();
  const start = page.getByRole("button", { name: /Start.*\/swarm/ });
  await expect.element(start).toBeEnabled();
  const dialog = page.getByRole("dialog", { name: "Swarm" }).element();
  expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  await page.screenshot({ path: `__screenshots__/swarm-idle-${width}.png` });
  await start.click();
  await expect.element(editor).toHaveTextContent("/swarm");
  await expect.element(editor).toHaveFocus();
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  await expect.element(editor).not.toHaveTextContent("/swarm");
  await expect.element(page.getByText("Syncing messages…")).not.toBeInTheDocument();
  expect(await checkBar("thread")).toEqual(height);
  await editor.click();
  await insertText("Inspect this change");
  await expect.element(editor).toHaveTextContent("Inspect this change");
  await hive.click();
  await expect.element(page.getByText("No agents yet")).toBeVisible();
  await page.getByRole("button", { name: /Start.*\/swarm/ }).click();
  await expect.element(editor).toHaveTextContent("/swarm Inspect this change");
  await expect.element(editor).toHaveFocus();
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
});

const planTable = "| Step | File |\n| --- | --- |\n| Check imports | module.ts |";
const formalMarkdown = "# Proposed change\n\n1. Update the module.";

function settledPlan(name: string, formal = false, modelSelection?: FakeThread["modelSelection"]) {
  const history = threadWithHistory(name, 2, modelSelection);
  const latest = history.runs[1]!;
  const rootNodeId = NodeId.make(name + "-root");
  const attempt = {
    id: RunAttemptId.make(name + "-attempt"),
    runId: latest.id,
    rootNodeId,
    attemptOrdinal: 1,
    providerInstanceId: latest.providerInstanceId,
    providerThreadId: ProviderThreadId.make(name),
    providerTurnId: null,
    reason: "initial",
    status: "completed",
    startedAt: latest.startedAt,
    completedAt: latest.completedAt,
    startedModes: { interactionMode: "plan", runtimeMode: "approval-required" },
  } as const;
  const note = {
    ...assistantItem(history.id, latest.id, name + "-note", 3, "Checking the module."),
    nodeId: NodeId.make(name + "-note"),
    phase: "commentary",
  } as const;
  const final = {
    ...assistantItem(history.id, latest.id, name + "-final", 4, planTable),
    nodeId: NodeId.make(name + "-final"),
    phase: "final_answer",
  } as const;
  const planId = PlanId.make(name + "-plan");
  const proposal = {
    ...final,
    type: "proposed_plan",
    id: TurnItemId.make(name + "-proposal"),
    ordinal: 5,
    nodeId: NodeId.make(name + "-proposal"),
    planId,
    markdown: formalMarkdown,
  } as const;
  const thread: FakeThread = {
    ...history,
    interactionMode: "plan",
    runtimeMode: "approval-required",
    runs: [history.runs[0]!, { ...latest, activeAttemptId: attempt.id }],
    attempts: [attempt],
    nodes: [note, final, ...(formal ? [proposal] : [])].map((item) => ({
      id: item.nodeId,
      threadId: history.id,
      runId: latest.id,
      parentNodeId: rootNodeId,
      rootNodeId,
      kind: item.type === "assistant_message" ? "assistant_message" : "plan",
      status: "completed",
      countsForRun: true,
      providerThreadId: attempt.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: latest.startedAt,
      completedAt: latest.completedAt,
    })),
    items: [...history.items.slice(0, -1), note, final, ...(formal ? [proposal] : [])],
    plans: formal
      ? [
          {
            id: planId,
            threadId: history.id,
            runId: latest.id,
            nodeId: proposal.nodeId,
            kind: "proposed_plan",
            status: "active",
            markdown: formalMarkdown,
          },
        ]
      : [],
  };
  return { thread, latest, final, attempt, planId };
}

async function mountPlanThread(
  thread: FakeThread,
  router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] })),
) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await router.load();
  return render(<AppRoot router={router} />, { router: false });
}

it.each(["Accept", "Accept as Orchestrator", "Accept as Worker", "Rethink", "Feedback"] as const)(
  "a reopened Plan reply handles %s in the current thread with the existing permissions",
  async (action) => {
    const native = action === "Accept as Orchestrator";
    const formal = native || action === "Accept as Worker";
    await using viewport = new AsyncDisposableStack();
    const { innerWidth, innerHeight } = window;
    viewport.defer(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1280, 800);
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const nativeModel = {
      instanceId: ProviderInstanceId.make("opencode"),
      model: "openai/gpt-5.4",
    };
    const { thread, final, planId, latest, attempt } = settledPlan(
      "plan-" + action.replaceAll(" ", "-"),
      formal,
      native ? nativeModel : undefined,
    );
    using _environment = installFakeEnvironment([thread], {
      acceptCommands: true,
      ...(native
        ? {
            settings: {
              providerInstances: { opencode: { driver: "opencode", enabled: true, config: {} } },
            },
            providers: [
              {
                ...CODEX_PROVIDER,
                instanceId: nativeModel.instanceId,
                driver: "opencode",
                showInteractionModeToggle: true,
                models: [{ ...CODEX_PROVIDER.models[0], slug: nativeModel.model }],
                slashCommands: [{ name: "Swarm" }],
              },
            ],
          }
        : {}),
    });
    await using _app = await mountDesktopPlanThread(thread);
    const accept = page.getByRole("button", { name: "Accept", exact: true });
    const rethink = page.getByRole("button", { name: "Rethink", exact: true });
    const chooser = page.getByRole("button", { name: "Plan acceptance options" });
    const hive = page.getByRole("dialog", { name: "Swarm" });
    await expect.element(rethink).toBeVisible();
    expect(accept.elements()).toHaveLength(1);
    expect(rethink.elements()).toHaveLength(1);
    const row = accept.element().closest("[data-timeline-row-kind]");
    expect(row?.getAttribute("data-timeline-row-kind")).toBe(formal ? "proposed-plan" : "message");
    if (!formal) expect(row?.getAttribute("data-message-id")).toBe(final.messageId);
    const editor = page.getByTestId("composer-editor");
    await editor.click();
    await insertText("Keep the public API");
    if (action === "Feedback") {
      await userEvent.keyboard("{Enter}");
    } else {
      using _uploads = acceptAttachmentUploads();
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([PNG], "saved.png", { type: "image/png" }));
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      await expect.element(page.getByRole("img", { name: "saved.png" })).toBeVisible();
      if (formal) {
        const trigger = chooser.element() as HTMLButtonElement;
        trigger.focus();
        await userEvent.keyboard("{ArrowDown}");
        const orchestrator = page.getByRole("menuitem", { name: /Accept as Orchestrator/ });
        const worker = page.getByRole("menuitem", { name: "Accept as Worker" });
        await expect.element(orchestrator).toHaveFocus();
        if (native) await page.screenshot({ path: "__screenshots__/plan-accept-options.png" });
        await userEvent.keyboard("{Escape}");
        await expect.element(chooser).toHaveFocus();
        expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(
          false,
        );
        await userEvent.keyboard("{ArrowDown}");
        await expect.element(orchestrator).toHaveFocus();
        if (action === "Accept as Worker") {
          await userEvent.keyboard("{ArrowDown}");
          await expect.element(worker).toHaveFocus();
        }
        await userEvent.keyboard("{Enter}");
      } else {
        const button = (action === "Rethink" ? rethink : accept).element();
        if (!(button instanceof HTMLButtonElement))
          throw new Error("Expected a plan action button");
        await act(() => {
          button.click();
          button.click();
        });
      }
    }
    const sends = () =>
      dispatchedCommands().filter((command) => command.type === "message.dispatch");
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    const message = sends()[0]!;
    expect(message).toMatchObject({ threadId: thread.id, attachments: [] });
    const modes = dispatchedCommands().filter(
      (command) => command.type === "thread.interaction-mode.set",
    );
    expect(
      dispatchedCommands().filter((command) => command.type === "thread.runtime-mode.set"),
    ).toEqual([]);
    if (action.startsWith("Accept")) {
      const body = "PLEASE IMPLEMENT THIS PLAN:\n" + (formal ? formalMarkdown : planTable);
      expect(message.text.endsWith(body)).toBe(true);
      expect(message.dispatchMode.type).toBe("start_immediately");
      if (native) expect(message.text).toBe("/Swarm " + body);
      else if (action === "Accept") expect(message.text).toMatch(/^Use T3 Code's delegate_task/);
      else
        expect(message.text).toMatch(/^Implement .* in this thread without delegating this turn/);
      expect(message.sourcePlanRef).toEqual(formal ? { threadId: thread.id, planId } : undefined);
      expect(modes.map((command) => command.interactionMode)).toEqual(["default"]);
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore
            .getState()
            .getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))?.interactionMode,
        ).toBe("default"),
      );
      expect(dispatchedCommands().indexOf(modes[0]!)).toBeLessThan(
        dispatchedCommands().indexOf(message),
      );
    } else {
      expect(modes).toEqual([]);
      expect(message.sourcePlanRef).toBeUndefined();
      if (action === "Feedback") expect(message.text).toBe("Keep the public API");
      else expect(message.text).toMatch(/revised plan.*do not implement/i);
    }
    if (action === "Accept" || native) {
      await expect.element(hive).toBeVisible();
      await expect.element(hive.getByText("No agents yet")).toBeVisible();
      const agent = {
        id: NodeId.make("observed-worker"),
        threadId: thread.id,
        runId: latest.id,
        parentNodeId: attempt.rootNodeId,
        origin: native ? ("provider_native" as const) : ("app_owned" as const),
        createdBy: "agent" as const,
        driver: ProviderDriverKind.make(native ? "opencode" : "codex"),
        providerInstanceId: latest.providerInstanceId,
        providerThreadId: null,
        childThreadId: ThreadId.make("observed-worker-thread"),
        nativeTaskRef: null,
        prompt: "",
        title: "Check imports",
        model: null,
        status: "running" as const,
        result: null,
        startedAt: latest.requestedAt,
        completedAt: null,
        updatedAt: latest.requestedAt,
      };
      await act(() => emitThreadEvent(thread.id, { type: "subagent.updated", payload: agent }));
      await hive.getByRole("button", { name: /^Members/ }).click();
      await expect.element(hive.getByRole("button", { name: /Check imports/ })).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await act(() =>
        emitThreadEvent(thread.id, {
          type: "subagent.updated",
          payload: { ...agent, status: "completed" },
        }),
      );
    }
    await expect.element(hive).not.toBeInTheDocument();
    if (action !== "Feedback") {
      expect(editor.element().textContent).toContain("Keep the public API");
      await expect.element(page.getByRole("img", { name: "saved.png" })).toBeVisible();
    }
  },
);

it("keeps Hive closed and the draft in Plan when acceptance is refused", async () => {
  const { thread } = settledPlan("refused-plan", true);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await mountPlanThread(thread);
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(true),
  );
  await rejectPendingCommand("Dispatch refused.");
  await expect.element(page.getByText("Dispatch refused.").first()).toBeVisible();
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
      ?.interactionMode,
  ).toBe("plan");
  expect(page.getByRole("dialog", { name: "Swarm" }).elements()).toHaveLength(0);
});

const ANTIGRAVITY_INSTANCE_ID = ProviderInstanceId.make("antigravity");
const ANTIGRAVITY_MODEL = "gemini-2.5-pro";
const ANTIGRAVITY_MODEL_NAME = "Gemini 2.5 Pro";

function makeAntigravityProvider(
  authStatus: "authenticated" | "unauthenticated" = "authenticated",
) {
  return {
    ...CODEX_PROVIDER,
    instanceId: ANTIGRAVITY_INSTANCE_ID,
    driver: "antigravity",
    displayName: "Antigravity",
    showInteractionModeToggle: false,
    auth: { status: authStatus },
    models: [
      { ...CODEX_PROVIDER.models[0]!, slug: ANTIGRAVITY_MODEL, name: ANTIGRAVITY_MODEL_NAME },
    ],
    slashCommands: [{ name: "swarm" }],
  };
}

function withCodexProviderThread(settled: ReturnType<typeof settledPlan>): FakeThread {
  const { thread, latest, attempt } = settled;
  return {
    ...thread,
    providerThreads: [
      {
        id: attempt.providerThreadId!,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: latest.providerInstanceId,
        providerSessionId: null,
        appThreadId: thread.id,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: `native-${thread.id}`,
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        contextUsage: null,
        nativeMetadata: null,
        goal: null,
        createdAt: latest.requestedAt,
        updatedAt: latest.requestedAt,
      },
    ],
  };
}

async function mountDesktopPlanThread(thread: FakeThread) {
  const stack = new AsyncDisposableStack();
  const { innerWidth, innerHeight } = window;
  stack.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  stack.defer(() => style.remove());
  stack.use(await mountPlanThread(thread));
  return stack;
}

async function switchComposerToAntigravity() {
  const picker = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!picker) throw new Error("Expected model picker");
  await userEvent.click(picker);
  await userEvent.type(page.getByPlaceholder("Search models..."), ANTIGRAVITY_MODEL_NAME);
  await page.getByRole("option", { name: ANTIGRAVITY_MODEL_NAME, exact: false }).click();
  await expect
    .element(page.getByRole("button", { name: ANTIGRAVITY_MODEL_NAME, exact: false }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Context handoff pending")).toBeVisible();
}

const USAGE_LIMIT_AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const USAGE_LIMIT_RESET_AT = "2099-01-01T00:00:00.000Z";
const ANTIGRAVITY_OPUS_MODEL = "claude-opus-4-6";
const ANTIGRAVITY_OPUS_MODEL_NAME = "Claude Opus 4.6";
const ANTIGRAVITY_FLASH_MODEL = "gemini-3-flash";
const ANTIGRAVITY_FLASH_MODEL_NAME = "Gemini 3 Flash";

function makeAntigravityModelsProvider() {
  const base = makeAntigravityProvider();
  const template = base.models[0]!;
  return {
    ...base,
    models: [
      { ...template, slug: ANTIGRAVITY_OPUS_MODEL, name: ANTIGRAVITY_OPUS_MODEL_NAME },
      { ...template, slug: ANTIGRAVITY_FLASH_MODEL, name: ANTIGRAVITY_FLASH_MODEL_NAME },
    ],
  };
}

function failedUsageLimitThread(): { readonly thread: FakeThread; readonly runId: RunId } {
  const history = threadWithHistory("usage-limit-retry", 1, {
    instanceId: ANTIGRAVITY_INSTANCE_ID,
    model: ANTIGRAVITY_OPUS_MODEL,
  });
  const rootNodeId = NodeId.make("usage-limit-root");
  const failedRun = {
    ...history.runs[0]!,
    status: "failed" as const,
    completedAt: USAGE_LIMIT_AT,
    rootNodeId,
  };
  const errorItem = {
    id: TurnItemId.make("usage-limit-error"),
    threadId: history.id,
    runId: failedRun.id,
    nodeId: rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    type: "error" as const,
    status: "failed" as const,
    title: "Usage limit reached",
    startedAt: USAGE_LIMIT_AT,
    completedAt: USAGE_LIMIT_AT,
    updatedAt: USAGE_LIMIT_AT,
    failure: {
      class: "usage_limit" as const,
      message:
        "third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits.",
      code: "usageLimitExceeded",
      retryable: null,
      resetAt: USAGE_LIMIT_RESET_AT,
    },
  };
  const providerSession = {
    id: ProviderSessionId.make("antigravity-session"),
    driver: ProviderDriverKind.make("antigravity"),
    providerInstanceId: ANTIGRAVITY_INSTANCE_ID,
    status: "ready" as const,
    cwd: "/workspace/render",
    model: ANTIGRAVITY_OPUS_MODEL,
    capabilities: {
      sessions: {
        supportsProviderSwitchingViaHandoff: true,
        supportsModelSwitchInSession: true,
      },
      turns: { supportsNativeResume: false },
    },
    createdAt: USAGE_LIMIT_AT,
    updatedAt: USAGE_LIMIT_AT,
    lastError: null,
  } as unknown as NonNullable<FakeThread["providerSessions"]>[number];
  return {
    runId: failedRun.id,
    thread: {
      ...history,
      modelSelection: { instanceId: ANTIGRAVITY_INSTANCE_ID, model: ANTIGRAVITY_OPUS_MODEL },
      runs: [failedRun],
      items: [...history.items, errorItem],
      providerSessions: [providerSession],
    },
  };
}

it("retries a usage-limit failure with the currently selected same-provider model", async () => {
  const { thread, runId } = failedUsageLimitThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    settings: {
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true, config: {} },
      },
    },
    providers: [CODEX_PROVIDER, makeAntigravityModelsProvider()],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();

  const picker = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!picker) throw new Error("Expected model picker");
  await userEvent.click(picker);
  await userEvent.type(page.getByPlaceholder("Search models..."), ANTIGRAVITY_FLASH_MODEL_NAME);
  await page.getByRole("option", { name: ANTIGRAVITY_FLASH_MODEL_NAME, exact: false }).click();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.model-selection.set",
        threadId: thread.id,
        modelSelection: { instanceId: ANTIGRAVITY_INSTANCE_ID, model: ANTIGRAVITY_FLASH_MODEL },
      }),
    ),
  );

  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const sends = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await vi.waitFor(() =>
    expect(sends()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        manualContinuationOfRunId: runId,
        modelSelection: { instanceId: ANTIGRAVITY_INSTANCE_ID, model: ANTIGRAVITY_FLASH_MODEL },
        dispatchMode: { type: "start_immediately" },
      }),
    ]),
  );
});

it("retries a usage-limit failure on a newly selected provider", async () => {
  const { thread, runId } = failedUsageLimitThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    settings: {
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true, config: {} },
      },
    },
    providers: [CODEX_PROVIDER, makeAntigravityModelsProvider()],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();

  const picker = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!picker) throw new Error("Expected model picker");
  await userEvent.click(picker);
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.5");
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Context handoff pending")).toBeVisible();

  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const sends = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await vi.waitFor(() =>
    expect(sends()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        manualContinuationOfRunId: runId,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
        dispatchMode: { type: "start_immediately" },
      }),
    ]),
  );
});

it.each([
  { action: "Accept" as const, formal: false },
  { action: "Accept as Orchestrator" as const, formal: true },
  { action: "Accept as Worker" as const, formal: true },
  { action: "Rethink" as const, formal: false },
])(
  "handles %s on a Codex Plan reply after switching the composer to Antigravity",
  async ({ action, formal }) => {
    const settled = settledPlan("handoff-plan-" + action.replaceAll(" ", "-"), formal);
    const thread = withCodexProviderThread(settled);
    using _environment = installFakeEnvironment([thread], {
      acceptCommands: true,
      settings: {
        providerInstances: {
          antigravity: { driver: "antigravity", enabled: true, config: {} },
        },
      },
      providers: [CODEX_PROVIDER, makeAntigravityProvider()],
    });
    await using _app = await mountDesktopPlanThread(thread);
    await switchComposerToAntigravity();

    const editor = page.getByTestId("composer-editor");
    await editor.click();
    await insertText("Keep the public API");
    using _uploads = acceptAttachmentUploads();
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "saved.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "saved.png" })).toBeVisible();

    if (formal) {
      const chooser = page.getByRole("button", { name: "Plan acceptance options" });
      (chooser.element() as HTMLButtonElement).focus();
      await userEvent.keyboard("{ArrowDown}");
      const orchestrator = page.getByRole("menuitem", { name: /Accept as Orchestrator/ });
      const worker = page.getByRole("menuitem", { name: "Accept as Worker" });
      await expect.element(orchestrator).toHaveFocus();
      if (action === "Accept as Worker") {
        await userEvent.keyboard("{ArrowDown}");
        await expect.element(worker).toHaveFocus();
      }
      await userEvent.keyboard("{Enter}");
    } else {
      await page.getByRole("button", { name: action, exact: true }).click();
    }

    const sends = () =>
      dispatchedCommands().filter((command) => command.type === "message.dispatch");
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    const message = sends()[0]!;
    expect(message).toMatchObject({
      threadId: thread.id,
      attachments: [],
      modelSelection: { instanceId: ANTIGRAVITY_INSTANCE_ID, model: ANTIGRAVITY_MODEL },
      dispatchMode: { type: "start_immediately" },
    });
    expect(
      dispatchedCommands().filter((command) => command.type === "thread.runtime-mode.set"),
    ).toEqual([]);
    const modes = dispatchedCommands().filter(
      (command) => command.type === "thread.interaction-mode.set",
    );
    const hive = page.getByRole("dialog", { name: "Swarm" });
    if (action === "Rethink") {
      expect(modes).toEqual([]);
      expect(message.sourcePlanRef).toBeUndefined();
      expect(message.text).toMatch(/revised plan.*do not implement/i);
      expect(hive.elements()).toHaveLength(0);
    } else {
      const body = "PLEASE IMPLEMENT THIS PLAN:\n" + (formal ? formalMarkdown : planTable);
      expect(message.text).toBe(
        action === "Accept as Worker"
          ? `Implement this plan directly in this thread without delegating this turn.\n\n${body}`
          : `/swarm ${body}`,
      );
      expect(message.sourcePlanRef).toEqual(
        formal ? { threadId: thread.id, planId: settled.planId } : undefined,
      );
      expect(modes.map((command) => command.interactionMode)).toEqual(["default"]);
      expect(dispatchedCommands().indexOf(modes[0]!)).toBeLessThan(
        dispatchedCommands().indexOf(message),
      );
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore
            .getState()
            .getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))?.interactionMode,
        ).toBe("default"),
      );
      if (action === "Accept as Worker") {
        expect(hive.elements()).toHaveLength(0);
      } else {
        await expect.element(hive).toBeVisible();
        await userEvent.keyboard("{Escape}");
      }
    }
    expect(editor.element().textContent).toContain("Keep the public API");
    await expect.element(page.getByRole("img", { name: "saved.png" })).toBeVisible();
  },
);

it("keeps plan actions available after an interrupted follow-up across a provider handoff", async () => {
  const settled = settledPlan("interrupted-handoff-plan", true);
  const baseThread = withCodexProviderThread(settled);
  const interruptedRunId = RunId.make("interrupted-handoff-plan-run-3");
  const interruptedRun = {
    ...settled.latest,
    id: interruptedRunId,
    ordinal: settled.latest.ordinal + 1,
    status: "interrupted" as const,
    activeAttemptId: null,
  };
  const thread: FakeThread = {
    ...baseThread,
    interactionMode: "default",
    runs: [...baseThread.runs, interruptedRun],
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    settings: {
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true, config: {} },
      },
    },
    providers: [CODEX_PROVIDER, makeAntigravityProvider()],
  });
  await using _app = await mountDesktopPlanThread(thread);

  const accept = page.getByRole("button", { name: "Accept", exact: true });
  const rethink = page.getByRole("button", { name: "Rethink", exact: true });
  await expect.element(accept).toBeVisible();
  await expect.element(rethink).toBeVisible();

  await accept.click();
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter((command) => command.type === "message.dispatch"),
    ).toHaveLength(1),
  );
  const message = dispatchedCommands().find((command) => command.type === "message.dispatch")!;
  expect(message.sourcePlanRef).toEqual({ threadId: thread.id, planId: settled.planId });
});

it("exposes Accept and Rethink on a completed Antigravity plan reply", async () => {
  const settled = settledPlan("antigravity-plan-reply", false, {
    instanceId: ANTIGRAVITY_INSTANCE_ID,
    model: ANTIGRAVITY_MODEL,
  });
  using _environment = installFakeEnvironment([settled.thread], {
    acceptCommands: true,
    settings: {
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true, config: {} },
      },
    },
    providers: [CODEX_PROVIDER, makeAntigravityProvider()],
  });
  await using _app = await mountDesktopPlanThread(settled.thread);
  const accept = page.getByRole("button", { name: "Accept", exact: true });
  const rethink = page.getByRole("button", { name: "Rethink", exact: true });
  await expect.element(accept).toBeVisible();
  await expect.element(rethink).toBeVisible();
  await accept.click();

  const sends = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await vi.waitFor(() => expect(sends()).toHaveLength(1));
  expect(sends()[0]!).toMatchObject({
    threadId: settled.thread.id,
    modelSelection: { instanceId: ANTIGRAVITY_INSTANCE_ID, model: ANTIGRAVITY_MODEL },
    text: `/swarm PLEASE IMPLEMENT THIS PLAN:\n${planTable}`,
    dispatchMode: { type: "start_immediately" },
  });
  expect(
    dispatchedCommands()
      .filter((command) => command.type === "thread.interaction-mode.set")
      .map((command) => command.interactionMode),
  ).toEqual(["default"]);
  await expect.element(page.getByRole("dialog", { name: "Swarm" })).toBeVisible();
});

it("keeps Hive closed and the draft in Plan when Antigravity handoff acceptance is refused", async () => {
  const settled = settledPlan("refused-antigravity-handoff", true);
  const thread = withCodexProviderThread(settled);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
    settings: {
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true, config: {} },
      },
    },
    providers: [CODEX_PROVIDER, makeAntigravityProvider()],
  });
  await using _app = await mountPlanThread(thread);
  await switchComposerToAntigravity();

  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(true),
  );
  await rejectPendingCommand("Dispatch refused.");
  await expect.element(page.getByText("Dispatch refused.").first()).toBeVisible();
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
      ?.interactionMode,
  ).toBe("plan");
  expect(page.getByRole("dialog", { name: "Swarm" }).elements()).toHaveLength(0);
});

it("surfaces providerSendBlockReason when an unauthenticated Antigravity destination blocks Plan acceptance", async () => {
  const settled = settledPlan("blocked-antigravity-handoff", true);
  const thread = withCodexProviderThread(settled);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  useComposerDraftStore
    .getState()
    .setModelSelection(
      threadRef,
      { instanceId: ANTIGRAVITY_INSTANCE_ID, model: ANTIGRAVITY_MODEL },
      { explicit: true },
    );
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    settings: {
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true, config: {} },
      },
    },
    providers: [CODEX_PROVIDER, makeAntigravityProvider("unauthenticated")],
  });
  await using _app = await mountPlanThread(thread);
  await expect.element(page.getByText("Context handoff pending")).toBeVisible();
  const blockMessage = "Sign in to Antigravity in provider settings before sending.";
  expect(page.getByText(blockMessage).elements()).toHaveLength(0);

  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await expect.element(page.getByText(blockMessage).first()).toBeVisible();
  expect(
    dispatchedCommands().filter(
      (command) =>
        command.type === "message.dispatch" || command.type === "thread.interaction-mode.set",
    ),
  ).toEqual([]);
  expect(page.getByRole("dialog", { name: "Swarm" }).elements()).toHaveLength(0);
});

it("stays on the new thread when an earlier plan acceptance finishes", async () => {
  const { thread } = settledPlan("leaving-plan");
  const other = settledPlan("next-plan").thread;
  using _environment = installFakeEnvironment([thread, other], { acceptCommands: true });
  const submitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  using _rpc = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      if (command.type === "message.dispatch") {
        submitted.resolve();
        return Effect.promise(() => release.promise).pipe(Effect.as({ sequence: 1 }));
      }
      return Effect.succeed({ sequence: 1 });
    },
  );
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await using _app = await mountPlanThread(thread, router);
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await submitted.promise;
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: other.id },
    }),
  );
  await expect.element(page.getByText("next-plan: question 1")).toBeVisible();
  release.resolve();
  await vi.waitFor(() =>
    expect(
      useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
        ?.interactionMode,
    ).toBe("default"),
  );
  expect(page.getByRole("dialog", { name: "Swarm" }).elements()).toHaveLength(0);
  await expect.element(page.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
});

it("turning Plan off dismisses reply actions without dispatching", async () => {
  const { thread } = settledPlan("exit-plan");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await mountPlanThread(thread);
  const rethink = page.getByRole("button", { name: "Rethink", exact: true });
  await expect.element(rethink).toBeVisible();
  const picker = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!picker) throw new Error("Expected model picker");
  await userEvent.click(picker);
  await page.getByRole("button", { name: "Plan", exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(rethink).not.toBeInTheDocument();
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
});

it("Escape then Tab leaves the empty editor without stopping a running turn", async () => {
  const { thread } = settledPlan("escape-tab");
  const fixture = {
    ...thread,
    runs: [thread.runs[0]!, { ...thread.runs[1]!, status: "running" as const, completedAt: null }],
  };
  using _environment = installFakeEnvironment([fixture], { acceptCommands: true });
  await using _app = await mountPlanThread(fixture);
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await userEvent.keyboard("{Escape}{Tab}");
  await expect.element(editor).not.toHaveFocus();
  const stops = () =>
    dispatchedCommands().filter(
      (command) => command.type === "thread.stop" || command.type === "run.interrupt",
    );
  expect(stops()).toHaveLength(0);
  const interrupt = page.getByRole("button", { name: "Stop generation" }).first();
  await expect.element(interrupt).toBeVisible();
  await page.getByText("Check imports", { exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(stops()).toHaveLength(1));
});

it.each(["running", "failed", "default", "user_input", "command"] as const)(
  "a %s turn keeps the Plan reply actions out of the timeline",
  async (state) => {
    const { thread, latest, attempt, final } = settledPlan("blocked-plan-" + state);
    const fixture = { ...thread };
    if (state === "running" || state === "failed") {
      fixture.runs = [thread.runs[0]!, { ...thread.runs[1]!, status: state }];
    } else if (state === "default") {
      fixture.attempts = [
        { ...attempt, startedModes: { ...attempt.startedModes, interactionMode: "default" } },
      ];
    } else {
      const requestId = RuntimeRequestId.make(state);
      fixture.runtimeRequests = [
        {
          id: requestId,
          kind: state,
          status: "pending",
          nodeId: attempt.rootNodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          responseCapability: { type: "message" },
          createdAt: latest.requestedAt,
          resolvedAt: null,
        },
      ];
      const base = {
        ...final,
        id: TurnItemId.make(state),
        ordinal: 5,
        requestId,
        nodeId: attempt.rootNodeId,
      };
      fixture.items = [
        ...thread.items,
        state === "command"
          ? {
              ...base,
              type: "approval_request",
              requestKind: "command",
              prompt: "Check the module?",
            }
          : {
              ...base,
              type: "user_input_request",
              questions: [
                {
                  id: "q",
                  header: "Module",
                  question: "Which module?",
                  options: [{ label: "Core", description: "Core module" }],
                  multiSelect: false,
                },
              ],
            },
      ];
    }
    using _environment = installFakeEnvironment([fixture], { acceptCommands: true });
    await using _app = await mountPlanThread(fixture);
    await expect.element(page.getByText("Check imports", { exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: "Rethink", exact: true }).elements()).toHaveLength(0);
    if (state === "user_input")
      await expect.element(page.getByText("Which module?").first()).toBeVisible();
    if (state === "command")
      await expect.element(page.getByText("Check the module?").first()).toBeVisible();
    if (state === "running") {
      await page.getByTestId("composer-editor").click();
      await insertText("Include the tests in the plan");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() =>
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            text: "Include the tests in the plan",
          }),
        ),
      );
      expect(
        dispatchedCommands().some((command) => command.type === "thread.interaction-mode.set"),
      ).toBe(false);
    }
  },
);

it.each([
  { label: "plain-Markdown", formal: false },
  { label: "formal proposed_plan", formal: true },
] as const)(
  "keeps Accept and Rethink actionable after a completed /compact run for a $label plan reply",
  async ({ formal }) => {
    const settled = settledPlan(`compact-${formal ? "formal" : "plain"}`, formal);
    const compactRunId = RunId.make(`${settled.thread.id}-compact-run`);
    const compactUserMessageId = MessageId.make(`${settled.thread.id}-compact-user`);
    const compactAt = settled.latest.completedAt ?? settled.latest.requestedAt;
    const compactRun = {
      ...settled.latest,
      id: compactRunId,
      ordinal: 3,
      userMessageId: compactUserMessageId,
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: compactAt,
      startedAt: compactAt,
      completedAt: compactAt,
    } as const;
    const compactUser = {
      id: TurnItemId.make(`${settled.thread.id}-compact-user-item`),
      threadId: settled.thread.id,
      runId: compactRunId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 6,
      status: "completed",
      title: null,
      startedAt: compactAt,
      completedAt: compactAt,
      updatedAt: compactAt,
      type: "user_message",
      messageId: compactUserMessageId,
      text: "/compact",
      attachments: [],
      inputIntent: "turn_start",
      createdBy: "user",
      creationSource: "web",
    } as const;
    const compaction = {
      id: TurnItemId.make(`${settled.thread.id}-compaction-item`),
      threadId: settled.thread.id,
      runId: compactRunId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 7,
      status: "completed",
      title: null,
      startedAt: compactAt,
      completedAt: compactAt,
      updatedAt: compactAt,
      type: "compaction",
      driver: ProviderDriverKind.make("claude"),
      beforeTokenCount: 100_000,
      afterTokenCount: 20_000,
    } as const;
    const thread: FakeThread = {
      ...settled.thread,
      runs: [...settled.thread.runs, compactRun],
      items: [...settled.thread.items, compactUser, compaction],
    };

    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    await using _app = await mountDesktopPlanThread(thread);

    await expect.element(page.getByText(/Context compacted/)).toBeVisible();
    const accept = page.getByRole("button", { name: "Accept", exact: true });
    const rethink = page.getByRole("button", { name: "Rethink", exact: true });
    await expect.element(accept).toBeVisible();
    await expect.element(rethink).toBeVisible();
    expect(
      accept.element().closest("[data-timeline-row-kind]")?.getAttribute("data-timeline-row-kind"),
    ).toBe(formal ? "proposed-plan" : "message");

    await accept.click();
    const sends = () =>
      dispatchedCommands().filter((command) => command.type === "message.dispatch");
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]!).toMatchObject({ threadId: thread.id });
    expect(sends()[0]!.sourcePlanRef).toEqual(
      formal ? { threadId: thread.id, planId: settled.planId } : undefined,
    );
    expect(sends()[0]!.text).toContain(
      `PLEASE IMPLEMENT THIS PLAN:\n${formal ? formalMarkdown : planTable}`,
    );
  },
);

it("/plan switches the picker and sends the task in provider plan mode", async () => {
  const thread = threadWithHistory("plan-command", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("/plan");
  await page.getByRole("option", { name: /^\/plan/ }).click();
  const picker = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!picker) throw new Error("composer model picker trigger missing");
  await userEvent.click(picker);
  const plan = page.getByRole("button", { name: "Plan", exact: true });
  await expect.element(plan).toHaveAttribute("aria-pressed", "true");
  await plan.click();
  await expect.element(plan).toHaveAttribute("aria-pressed", "false");
  await userEvent.keyboard("{Escape}");
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
  await userEvent.click(editor);
  await insertText("/plan Map the imports");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "thread.interaction-mode.set", interactionMode: "plan" }),
        expect.objectContaining({ type: "message.dispatch", text: "Map the imports" }),
      ]),
    ),
  );
});

it("/orchestrate sends delegation instructions and restores the command and image on rejection", async () => {
  const thread = threadWithHistory("orchestrate-command", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  using _uploads = acceptAttachmentUploads();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  const image = page.getByRole("img", { name: "shot.png" });
  await expect.element(image).toBeVisible();
  await insertText("/orchestrate Review the image");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: expect.stringMatching(/delegate_task[\s\S]*Review the image$/),
        attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      }),
    ),
  );
  await rejectPendingCommand("Dispatch refused.");
  await expect.element(editor).toHaveTextContent("/orchestrate Review the image");
  await expect.element(image).toBeVisible();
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
  // Chips are buttons, which the rich text copy drops as controls.
  const pasted = new DOMParser().parseFromString(
    userClipboardData.getData("text/html"),
    "text/html",
  );
  expect(pasted.body.textContent).toBe(`Check ${terminalRecord.label} please`);
  expect(pasted.querySelector("button, svg")).toBeNull();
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

it("the context meter drops Claude's limit when Codex is picked, before any message is sent", async () => {
  const thread = coldClaudeThread("thread-context-meter");
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`, () =>
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      threadDetailsItems: { context: true },
    }),
  );
  const toggleDetails = page.getByRole("button", { name: "Toggle thread details panel" });
  await toggleDetails.click();
  const claudeContext = page.getByText("250k / 1m", { exact: true });
  await expect.element(claudeContext).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByText("Context handoff pending")).toBeVisible();
  // Using the picker dismissed the details popover.
  await userEvent.keyboard("{Escape}");
  await expect.element(toggleDetails).toHaveAttribute("aria-pressed", "false");
  await toggleDetails.click();
  await expect.element(page.getByText("Local checkout", { exact: true })).toBeVisible();
  await expect.element(claudeContext).not.toBeInTheDocument();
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

it("folds large logs containing thread links in both focused and redirected pastes", async () => {
  const thread = threadWithHistory("paste-thread-link", 1);
  using _environment = installFakeEnvironment([thread]);
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const log = "retrying build job\n".repeat(2_000);
  const pasteLog = (target: Element, environment: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/${environment}/${thread.id}\n${log}`,
    );
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  pasteLog(editor.element(), ENVIRONMENT_ID);
  await expect.element(editor.getByText("pasted-text.txt")).toBeVisible();
  (editor.element() as HTMLElement).blur();
  pasteLog(document.body, "unavailable");
  await expect.element(editor.getByText("pasted-text-2.txt")).toBeVisible();
  expect(editor.element().textContent).not.toContain("retrying build job");
});

// ChatView calls this once per render, so its calls count the screen's renders.
vi.mock(import("~/components/ChatView.logic"), async (original) => {
  const logic = await original();
  return { ...logic, deriveTimelineWorking: vi.fn(logic.deriveTimelineWorking) };
});

it("a tool call's start and finish reach the timeline without rendering the chat screen", async () => {
  const history = threadWithHistory("tools", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = {
    ...history,
    runs: [run],
    pendingBackgroundTasks: [
      {
        kind: "monitor" as const,
        taskId: "pull-request-watch:github.com/example/repo#1",
        description: "Watching pull request #1",
      },
    ],
  };
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await expect.element(page.getByText(/Watching pull request #1/)).toBeVisible();
  const command = (id: string, ordinal: number, status: "running" | "completed") =>
    pushThreadEvent({
      id: EventId.make(`event-${id}-${status}`),
      type: "turn-item.updated",
      threadId: thread.id,
      occurredAt: thread.items[0]!.updatedAt,
      payload: {
        ...thread.items[0]!,
        id: TurnItemId.make(id),
        ordinal,
        status,
        completedAt: status === "completed" ? thread.items[0]!.updatedAt : null,
        type: "command_execution",
        input: id === "warm-up" ? "pwd" : `ls ${id}`,
        output: "",
        exitCode: status === "completed" ? 0 : null,
      } as never,
    } as never);

  const delivered = () =>
    appAtomRegistry
      .get(
        environmentThreadDetails.quietVisibleTurnItemsAtom(
          scopeThreadRef(ENVIRONMENT_ID, thread.id),
        ),
      )
      .map((row) => [row.item.id, row.item.status]);
  // The first tool row releases what the open thread still holds; the count starts after it.
  command("warm-up", 2, "running");
  command("warm-up", 2, "completed");
  await vi.waitFor(() => expect(delivered()).toContainEqual(["warm-up", "completed"]));
  const renders = vi.mocked(deriveTimelineWorking);
  renders.mockClear();

  for (const [index, id] of ["first", "second"].entries()) {
    command(id, index + 3, "running");
    command(id, index + 3, "completed");
  }
  await vi.waitFor(() => expect(delivered()).toContainEqual(["second", "completed"]));
  await expect.element(page.getByText("Ran ls")).toBeVisible();
  expect(renders, "ChatView rendered for a tool status change").not.toHaveBeenCalled();
});

// regression: #65493
it("opening the sidebar sheet with its shortcut closes the composer model picker", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-65493", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(700, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  await userEvent.click(trigger);
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toBeVisible();

  await userEvent.keyboard("{ControlOrMeta>}b{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mobile="true"][data-open]')).not.toBeNull(),
  );
  await expect.element(search).not.toBeInTheDocument();
});

it("the Cite shortcut quotes HTML preview text when the last input in the chat was a click", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("cite-preview", 1);
  const reply = thread.items[1]!;
  const html =
    injectHtmlRenderBootstrap(`<!doctype html><html><body style="margin:0;font:20px sans-serif"><span>Revenue</span><script>
    parent.postMessage({ loaded: true }, "*");
    addEventListener("message", ({ data }) => {
      if (data.params?.shortcuts?.some(({ key }) => key === "u")) parent.postMessage({ canCite: true }, "*");
    });
  </script></body></html>`);
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({
      // The open comment swallows the query the app adds to the URL.
      relativeUrl: `data:text/html,${encodeURIComponent(`${html}${HTML_RENDER_SELECTION_SCRIPT}<!--`)}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    }),
  );
  using _environment = installFakeEnvironment(
    [
      {
        ...thread,
        items: [
          thread.items[0]!,
          {
            id: TurnItemId.make("cite-preview-render"),
            threadId: thread.id,
            runId: reply.runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: reply.startedAt,
            completedAt: reply.completedAt,
            updatedAt: reply.updatedAt,
            type: "dynamic_tool",
            toolName: "mcp__t3-code__html_render",
            input: { title: "Chart", height: 200 },
            output: {
              structuredContent: {
                htmlRender: { attachmentId: "cite-preview.html", title: "Chart", height: 200 },
              },
              content: [],
            },
          },
          { ...reply, ordinal: 2 },
        ],
      },
    ],
    {
      keybindings: [
        ...DEFAULT_RESOLVED_KEYBINDINGS,
        {
          command: "chat.citeSelection",
          shortcut: {
            key: "u",
            ctrlKey: true,
            shiftKey: true,
            altKey: false,
            metaKey: false,
            modKey: false,
          },
        },
      ],
    },
  );
  let loaded = false;
  let canCite = false;
  const listener = new AbortController();
  using _listener = { [Symbol.dispose]: () => listener.abort() };
  window.addEventListener(
    "message",
    ({ data }) => {
      loaded ||= data?.loaded === true;
      canCite ||= data?.canCite === true;
    },
    { signal: listener.signal },
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const chart = page.getByTitle("Chart");
  await expect.element(chart).toBeInTheDocument();
  // The frame loads lazily, once it is on screen.
  chart.element().scrollIntoView();
  await vi.waitFor(() => expect(loaded).toBe(true));
  await userEvent.click(page.getByText("ran the tests"));
  await userEvent.dblClick(chart, { position: { x: 20, y: 10 } });
  await expect
    .element(page.getByRole("button", { name: "Cite selection in composer" }))
    .toBeVisible();
  await vi.waitFor(() => expect(canCite).toBe(true));

  const windowFocused = new Promise((resolve) =>
    window.addEventListener("focus", resolve, { once: true }),
  );
  const chord = { modifiers: 10, key: "U", code: "KeyU", windowsVirtualKeyCode: 85 };
  {
    using _timers = fakeTimers();
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "rawKeyDown" });
    await windowFocused;
    // ChatView refocuses the composer two frames after window focus.
    await act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "keyUp" });
  }

  await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Revenue");
  // regression: #67468
  await expect.element(page.getByPlaceholder("Add an optional comment...")).toBeVisible();
});
