import appCss from "~/index.css?inline";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  PluginCardError,
  type PluginLiveState,
  type PluginRun,
  type PluginRunMessage,
  type PluginRunRole,
  type PluginRunSendInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// Preload the lazy route so ChatView's first compiler transform happens outside test timeouts.
import "~/components/ChatView";
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  dropConnection,
  fakeDriver,
} from "../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../test/render";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { type ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { pluginLiveStateAtomFamily } from "~/rpc/pluginCards";
import { readEnvironment } from "~/state/environments";
import { environmentShell } from "~/state/shell";

// The inline details card takes its width from the stylesheet; the rest of this file relies on
// unstyled layout, so only the tests that need the card load it.
function applyAppStylesheet(): Disposable {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it("opens Lineage in the right panel alongside the Slack tab", async () => {
  using _styles = applyAppStylesheet();
  const parent = threadWithHistory("lineage-parent", 1);
  const child = {
    ...threadWithHistory("lineage-child", 1),
    providerSubagentOf: parent.id,
  };
  await page.viewport(1920, 1200);
  using _environment = installFakeEnvironment([parent, child]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const ref = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const store = useRightPanelStore.getState();
  store.openSlack(ref);
  store.setThreadPanelOpen(ref, "inline", true);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot supplies the thread route.
    router: false,
  });
  await screen.getByRole("button", { name: "Open subagents in panel" }).click();

  const panel = screen.getByTestId("thread-subagents-panel");
  await expect.element(panel.getByText(child.title, { exact: true })).toBeVisible();
  const rightPanel = page.elementLocator(panel.element().closest("[data-preview-panel-mode]")!);
  await expect
    .element(rightPanel.getByRole("button", { name: "Slack", exact: true }))
    .toBeVisible();
});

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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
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
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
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
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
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
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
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
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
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
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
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
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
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

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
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

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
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
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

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
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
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

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [deletedPath] }));
  await router.load();
  const leftDeletedThread = new Promise<string>((resolve) => {
    const unsubscribe = router.history.subscribe(() => {
      if (router.history.location.pathname === deletedPath) return;
      unsubscribe();
      resolve(router.history.location.pathname);
    });
  });
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  expect(await leftDeletedThread).toBe("/");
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
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${delegated.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

// Null shows the real handoff notice; the fake environment's shell carries no handoff to show.
const handoffBanner = vi.hoisted(() => ({ item: null as ComposerBannerStackItem | null }));

vi.mock(import("~/components/chat/ThreadHandoffBanner"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useThreadHandoffBannerItem: (shell) => {
      const real = actual.useThreadHandoffBannerItem(shell);
      return handoffBanner.item ?? real;
    },
  };
});

const RUN_AT = "2026-01-01T00:00:00.000Z";

/** Opens the thread wide, with the inline details card closed: it takes the status card's slot. */
async function showRunStatusCard(threadId: ThreadId) {
  await page.viewport(1280, 900);
  useRightPanelStore
    .getState()
    .setThreadPanelOpen(scopeThreadRef(ENVIRONMENT_ID, threadId), "inline", false);
}

/** Serves the environment's live plugin state from what the test pushes, until disposed. */
function serveLiveState() {
  let queue: Queue.Queue<PluginLiveState, PluginCardError> | null = null;
  const answer = answerRpc(WS_METHODS.pluginCardsSubscribeLive, () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const next = yield* Queue.unbounded<PluginLiveState, PluginCardError>();
        queue = next;
        return Stream.fromQueue(next);
      }),
    ),
  );
  // Earlier views in this file left the shared subscription on an unanswered stream.
  appAtomRegistry.refresh(pluginLiveStateAtomFamily({ environmentId: ENVIRONMENT_ID, input: {} }));
  const opened = async () => {
    await vi.waitFor(() => expect(queue).not.toBeNull());
    return queue!;
  };
  return {
    push: async (state: PluginLiveState) => {
      const target = await opened();
      await act(() => {
        Queue.offerUnsafe(target, state);
      });
    },
    fail: async () => {
      const target = await opened();
      await act(() => {
        Queue.failCauseUnsafe(target, Cause.fail(new PluginCardError({ reason: "dp-failed" })));
      });
    },
    [Symbol.dispose]: () => answer[Symbol.dispose](),
  };
}

function pairRun(
  slug: string,
  threads: Readonly<Record<PluginRunRole, ReadonlyArray<ThreadId>>>,
  messages: ReadonlyArray<PluginRunMessage> = [],
): PluginRun {
  const roleState = (role: PluginRunRole) => ({
    role,
    sessionId: `${slug}-${role}`,
    threadId: threads[role].at(-1) ?? null,
    incarnation: threads[role].length,
    incarnations: threads[role].length,
    threadIds: threads[role],
    model: null,
    name: null,
    paneId: null,
    attachCommand: `dp attach ${slug} ${role}`,
  });
  return {
    slug,
    dir: `/workspace/.dispatch/${slug}`,
    state: "running",
    stateReason: null,
    stateAt: RUN_AT,
    admission: "open",
    done: false,
    needsPersonCount: 0,
    flags: [],
    flagsAt: null,
    lastCheckIn: null,
    spend: { usd: 1.5, ceilingUsd: 20, state: "exact", asOf: RUN_AT },
    roles: { driver: roleState("driver"), supervisor: roleState("supervisor") },
    messages,
    updatedAt: RUN_AT,
    closedAt: null,
  };
}

function runMessage(
  slug: string,
  id: string,
  to: PluginRunRole,
  text: string,
  status: PluginRunMessage["status"],
): PluginRunMessage {
  return {
    id,
    slug,
    to,
    text,
    sentText: null,
    filePath: null,
    attachmentCount: 0,
    status,
    reason: null,
    detail: null,
    targetSessionId: null,
    attempts: status === "queued" ? 0 : 1,
    createdAt: RUN_AT,
    updatedAt: RUN_AT,
    deliveredAt: status === "delivered" ? RUN_AT : null,
  };
}

function supervisorQuestion(slug: string, question: string): PluginLiveState["decisions"][number] {
  return {
    cardId: `${slug}-decision`,
    decisionId: `${slug}-decision`,
    dir: `/workspace/.dispatch/${slug}`,
    kind: "question",
    question,
    initiative: slug,
    part: "part-1",
    threadId: null,
    needsPerson: true,
    raisedAt: RUN_AT,
    applyAfter: null,
  };
}

function liveState(
  input: Partial<Pick<PluginLiveState, "runs" | "decisions" | "cliSessions">>,
): PluginLiveState {
  return {
    asOf: RUN_AT,
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
    runs: [],
    dispatch: {
      checkedAt: RUN_AT,
      dp: {
        status: "ok",
        path: "/usr/local/bin/dp",
        version: "1.0.0",
        minimumVersion: "1.0.0",
        detail: null,
      },
      tmux: { available: true, version: "3.4", reason: null },
      claude: { found: true, version: "2.0.0" },
      messaging: { usable: true, reason: null },
      steering: { available: true, reason: null },
    },
    ...input,
  };
}

const runHeader = () => document.querySelector("[data-run-header-bar]");

const recipientToggle = (role: "Driver" | "Supervisor") =>
  page.getByRole("group", { name: "Send to" }).getByRole("button", { name: role, exact: true });

it("a pair's thread keeps the terminal guard until its run resolves, then stays greyed when live state fails", async () => {
  const driver = threadWithHistory("run-resolve-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await showRunStatusCard(driver.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  expect(runHeader()).toBeNull();

  const terminalSession = {
    threadId: driver.id,
    sessionId: "run-resolve-session",
    owner: "terminal" as const,
    status: "idle" as const,
    name: null,
    inTmux: true,
    backgroundWorkKept: false,
  };
  await live.push(liveState({ cliSessions: [terminalSession] }));
  await expect.element(page.getByText(/^Open in a terminal/)).toBeVisible();
  expect(runHeader()).toBeNull();

  const question = "Which base branch should wave two use?";
  const editorBeforeRun = page.getByTestId("composer-editor").element();
  const answerBeforeRun = page.getByText(`Answer 0 for ${driver.id}.`).element();
  await live.push(
    liveState({
      cliSessions: [terminalSession],
      runs: [pairRun("run-resolve", { driver: [driver.id], supervisor: [] })],
      decisions: [supervisorQuestion("run-resolve", question)],
    }),
  );
  await vi.waitFor(() => expect(runHeader()).not.toBeNull());
  // The same elements, not remounted copies: the composer keeps its focus and the timeline its scroll.
  expect(page.getByTestId("composer-editor").element()).toBe(editorBeforeRun);
  expect(page.getByText(`Answer 0 for ${driver.id}.`).element()).toBe(answerBeforeRun);
  // Take over moves to the pair menu, and sending goes through dispatch instead.
  await expect.element(page.getByText(/^Open in a terminal/)).not.toBeInTheDocument();
  await expect.element(recipientToggle("Supervisor")).toHaveAttribute("aria-pressed", "true");
  const reply = page.getByRole("region", { name: "Pair status" }).getByRole("button", {
    name: "Reply",
  });
  await expect.element(reply).toBeEnabled();

  await live.fail();
  await expect.element(reply).toBeDisabled();
  expect(runHeader()).not.toBeNull();
  await expect.element(page.getByText(question)).toBeVisible();
});

it("a thread's terminal session holds Send only once its status settles, sits below a handoff notice, and a dropped take-over keeps the last known state", async () => {
  const thread = threadWithHistory("cli-session-thread", 1);
  using _environment = installFakeEnvironment([thread]);
  using live = serveLiveState();
  handoffBanner.item = {
    id: "thread-handoff:cli-session-thread:pending",
    variant: "info",
    icon: null,
    title: "Moving to Laptop when this turn ends",
  };
  using _handoff = { [Symbol.dispose]: () => (handoffBanner.item = null) };
  const takeOvers: unknown[] = [];
  using _takeOver = answerRpc(WS_METHODS.cliSessionsTakeOver, (input: unknown) => {
    takeOvers.push(input);
    // The reply is lost with the connection, so whether the server took over is unknown.
    return Effect.interrupt;
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ship it");
  const submit = page.getByRole("button", { name: "Submit message" });
  const heldSend = page.getByRole("button", { name: "Open in a terminal", exact: true });

  // Loading: nothing is known yet, so nothing is held.
  await expect.element(submit).toBeEnabled();
  expect(page.getByText(/^Open in a terminal/).query()).toBeNull();

  await live.push(liveState({ cliSessions: [] }));
  await expect.element(submit).toBeEnabled();
  expect(page.getByText(/^Open in a terminal/).query()).toBeNull();

  await live.push(
    liveState({
      cliSessions: [
        {
          threadId: thread.id,
          sessionId: "cli-session",
          owner: "terminal",
          status: "idle",
          name: null,
          inTmux: true,
          backgroundWorkKept: false,
        },
      ],
    }),
  );
  await expect.element(page.getByText("Open in a terminal · idle")).toBeVisible();
  await expect.element(heldSend).toBeDisabled();
  const handoffNotice = page.getByText("Moving to Laptop when this turn ends").element();
  const sessionNotice = page.getByText("Open in a terminal · idle").element();
  expect(handoffNotice.compareDocumentPosition(sessionNotice)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );

  await page.getByRole("button", { name: "Take over" }).click();
  await vi.waitFor(() => expect(takeOvers).toEqual([{ threadId: thread.id }]));
  await live.fail();
  await expect.element(page.getByRole("button", { name: "Take over" })).toBeEnabled();
  await expect.element(page.getByText("Open in a terminal · idle")).toBeVisible();
  await expect.element(heldSend).toBeDisabled();
});

it("a terminal-session status that fails to load holds nothing", async () => {
  const thread = threadWithHistory("cli-session-failed", 1);
  using _environment = installFakeEnvironment([thread]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await live.fail();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ship it");

  await expect.element(page.getByRole("button", { name: "Submit message" })).toBeEnabled();
  expect(page.getByText(/^Open in a terminal/).query()).toBeNull();
});

it("an earlier driver session shows the run's chrome and sent messages, and other threads stay plain", async () => {
  const earlier = threadWithHistory("run-chrome-driver-1", 1);
  const quiet = threadWithHistory("run-chrome-quiet", 1);
  const unrelated = threadWithHistory("run-chrome-unrelated", 1);
  const current = ThreadId.make("run-chrome-driver-2");
  using _environment = installFakeEnvironment([earlier, quiet, unrelated]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await showRunStatusCard(earlier.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${earlier.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await live.push(
    liveState({
      runs: [
        pairRun(
          "run-chrome",
          { driver: [earlier.id, current], supervisor: [ThreadId.make("run-chrome-supervisor")] },
          [
            runMessage("run-chrome", "m-1", "supervisor", "Keep the API stable.", "delivered"),
            runMessage("run-chrome", "m-2", "driver", "Rebase before the gate.", "queued"),
          ],
        ),
        pairRun("run-quiet", { driver: [], supervisor: [quiet.id] }),
      ],
    }),
  );

  await expect.element(page.getByText("Earlier session")).toBeVisible();
  expect(
    page.getByRole("link", { name: "Open the current driver" }).element().getAttribute("href"),
  ).toContain(current);
  await expect.element(page.getByRole("region", { name: "Pair status" })).toBeVisible();
  await expect.element(page.getByText("Keep the API stable.")).toBeVisible();
  await expect.element(page.getByText("Delivered", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Rebase before the gate.")).toBeVisible();
  await expect.element(page.getByText("Queued · sends when the session is idle")).toBeVisible();
  await expect.element(recipientToggle("Supervisor")).toBeVisible();

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${quiet.id}` }));
  await expect.element(page.getByText(`Answer 0 for ${quiet.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(runHeader()).not.toBeNull());
  expect(document.querySelector("[data-run-message-status]")).toBeNull();

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${unrelated.id}` }));
  await expect.element(page.getByText(`Answer 0 for ${unrelated.id}.`)).toBeVisible();
  expect(runHeader()).toBeNull();
  expect(page.getByRole("region", { name: "Pair status" }).query()).toBeNull();
  expect(page.getByRole("group", { name: "Send to" }).query()).toBeNull();
});

it("a run send queues through dispatch, and an unconfirmed one keeps the draft and resends with the same request", async () => {
  const supervisor = threadWithHistory("run-send-supervisor", 1);
  using _environment = installFakeEnvironment([supervisor]);
  using live = serveLiveState();
  const sends: PluginRunSendInput[] = [];
  using _sends = answerRpc(WS_METHODS.pluginCardsSendRunMessage, (input: PluginRunSendInput) => {
    sends.push(input);
    // The first reply is lost with the connection, so the server may or may not have queued it.
    return sends.length === 1
      ? Effect.interrupt
      : Effect.succeed({
          message: runMessage(input.slug, "m-sent", input.to, input.text, "queued"),
        });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${supervisor.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await live.push(
    liveState({
      runs: [
        pairRun("run-send", {
          driver: [ThreadId.make("run-send-driver")],
          supervisor: [supervisor.id],
        }),
      ],
    }),
  );
  await expect.element(recipientToggle("Supervisor")).toHaveAttribute("aria-pressed", "true");
  const draft = () =>
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, supervisor.id))
      ?.prompt ?? "";

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Ship wave two{Enter}");
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  await expect
    .element(
      page.getByText("Couldn't confirm the message was queued. Sending again won't duplicate it."),
    )
    .toBeVisible();
  expect(draft()).toBe("Ship wave two");
  expect(runHeader()).not.toBeNull();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(sends[0]).toMatchObject({ slug: "run-send", to: "supervisor", text: "Ship wave two" });
  expect(sends[1]!.clientRequestId).toBe(sends[0]!.clientRequestId);
  await vi.waitFor(() => expect(draft()).toBe(""));
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");
});

it("Message supervisor and Reply address the supervisor and focus the composer", async () => {
  const driver = threadWithHistory("run-reply-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await showRunStatusCard(driver.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const question = "Should the migration run before the deploy?";
  await live.push(
    liveState({
      runs: [
        pairRun("run-reply", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-reply-supervisor")],
        }),
      ],
      decisions: [supervisorQuestion("run-reply", question)],
    }),
  );
  const editor = page.getByTestId("composer-editor");

  await recipientToggle("Driver").click();
  await expect.element(recipientToggle("Driver")).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Message supervisor" }).click();
  await expect.element(recipientToggle("Supervisor")).toHaveAttribute("aria-pressed", "true");
  await expect.element(editor).toHaveFocus();

  await recipientToggle("Driver").click();
  await page
    .getByRole("region", { name: "Pair status" })
    .getByRole("button", { name: "Reply" })
    .click();
  await expect.element(recipientToggle("Supervisor")).toHaveAttribute("aria-pressed", "true");
  await expect.element(editor).toHaveFocus();
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, driver.id))
      ?.prompt,
  ).toBe(`> ${question}\n\n`);
});

/** Resubscribes the shared connection's server config, which an earlier test in this file loaded. */
function reloadServerConfig() {
  const label = `environment-data:server:config-projection:${ENVIRONMENT_ID}`;
  for (const atom of appAtomRegistry.getNodes().keys()) {
    if (typeof atom !== "string" && atom.label?.[0] === label) appAtomRegistry.refresh(atom);
  }
}

it("a rate-limited run shows its banner in the composer", async () => {
  const driver = threadWithHistory("run-limited-driver", 1);
  using _environment = installFakeEnvironment([driver], {
    providers: [
      CODEX_PROVIDER,
      {
        ...CLAUDE_PROVIDER,
        usageLimits: {
          checkedAt: RUN_AT,
          windows: [
            {
              id: "five-hour",
              kind: "session",
              label: "5-hour",
              usedPercent: 100,
              resetsAt: "2099-01-01T00:00:00.000Z",
            },
          ],
        },
      },
    ],
  });
  reloadServerConfig();
  using _restoreConfig = { [Symbol.dispose]: reloadServerConfig };
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  await live.push(
    liveState({
      runs: [
        pairRun("run-limited", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-limited-supervisor")],
        }),
      ],
    }),
  );

  await expect
    .element(page.getByText(/the run can't act on them until the window resets\.$/))
    .toBeVisible();
  expect(runHeader()).not.toBeNull();
});

/** Resubscribes the shell, which still lists the threads of the first case in this file to load it. */
async function reloadShell(threadId: ThreadId) {
  appAtomRegistry.refresh(environmentShell.stateAtom(ENVIRONMENT_ID));
  await vi.waitFor(() =>
    expect(
      Option.getOrNull(
        appAtomRegistry.get(environmentShell.stateValueAtom(ENVIRONMENT_ID)).snapshot,
      )?.threads.map((thread) => thread.id),
    ).toContain(threadId),
  );
}

it("an offline run's banner replaces the environment banner, and its Retry now reconnects", async () => {
  const driver = threadWithHistory("run-offline-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  await live.push(
    liveState({
      runs: [
        pairRun("run-offline", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-offline-supervisor")],
        }),
      ],
    }),
  );
  await vi.waitFor(() => expect(runHeader()).not.toBeNull());
  // Offline, the thread view stays only for a thread the shell lists.
  await reloadShell(driver.id);

  using connection = await dropConnection();
  const runBanner = page.getByText(
    "It was running when last seen. Sending resumes when it's back.",
  );
  await expect.element(runBanner).toBeVisible();
  // The environment banner shows at once for an offline machine, so its absence is the filter.
  expect(readEnvironment(ENVIRONMENT_ID)?.connection.phase).toBe("error");
  expect(page.getByText(/ is offline$/).query()).toBeNull();
  expect(page.getByRole("button", { name: "Reconnect", exact: true }).query()).toBeNull();
  expect(runHeader()).not.toBeNull();

  connection.restore();
  await page.getByRole("button", { name: "Retry now" }).click();
  await expect.element(runBanner).not.toBeInTheDocument();
  expect(readEnvironment(ENVIRONMENT_ID)?.connection.phase).toBe("connected");
  expect(runHeader()).not.toBeNull();
});

it("the status card stays reachable beside the open inline details card", async () => {
  using _styles = applyAppStylesheet();
  const driver = threadWithHistory("run-card-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1280, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  await live.push(
    liveState({
      runs: [
        pairRun("run-card", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-card-supervisor")],
        }),
      ],
    }),
  );

  const statusCard = page.getByRole("region", { name: "Pair status" });
  await expect.element(statusCard).toBeVisible();
  expect(document.querySelector('[data-thread-details-panel="inline"]')).not.toBeNull();
});

it("a device awaiting approval keeps its environment banner in the run view", async () => {
  const { ConnectionTransientError } = await import("@t3tools/client-runtime/connection");
  const driver = threadWithHistory("run-approval-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  await live.push(
    liveState({
      runs: [
        pairRun("run-approval", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-approval-supervisor")],
        }),
      ],
    }),
  );
  await vi.waitFor(() => expect(runHeader()).not.toBeNull());
  await reloadShell(driver.id);

  using _connection = await dropConnection();
  await expect
    .element(page.getByText("It was running when last seen. Sending resumes when it's back."))
    .toBeVisible();
  // The next attempt is turned away until the host approves this device.
  using _pending = vi.spyOn(fakeDriver, "connect").mockImplementation(() =>
    Effect.fail(
      new ConnectionTransientError({
        reason: "approval-pending",
        detail: "This device is waiting for approval on the host.",
      }),
    ),
  );
  await page.getByRole("button", { name: "Retry now" }).click();
  await expect.element(page.getByText(/is waiting to approve this device$/)).toBeVisible();
  expect(readEnvironment(ENVIRONMENT_ID)?.connection.awaitingApproval).toBe(true);
  expect(runHeader()).not.toBeNull();
});
