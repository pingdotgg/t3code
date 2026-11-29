import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  PluginCardError,
  type PluginLiveState,
  type PluginRun,
  type PluginRunMessage,
  type PluginRunRole,
  type PluginRunSendInput,
  RunId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "~/diffPanelStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { environmentContextRecord } from "~/lib/composerContextRecords";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { usePromptStashStore } from "~/promptStashStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { pluginLiveStateAtomFamily } from "~/rpc/pluginCards";
import { readEnvironment } from "~/state/environments";
import { environmentShell } from "~/state/shell";
import { environmentThreadDetails } from "~/state/threads";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerAssetUrls,
  answerRpc,
  assistantItem,
  dispatchedCommands,
  dropConnection,
  emitThreadEvent,
  fakeDriver,
  hasPendingAssetUrl,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  threadWithQuestion,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../test/render";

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

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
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

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("a machine chip stashed in one thread restores with its machine in another", async () => {
  const other = threadWithHistory("thread-stash-restore", 1);
  const asking = threadWithQuestion("thread-stash-question", "Which file should change?");
  using _environment = installFakeEnvironment([other, asking]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-stash-machine");
  const machine = environmentContextRecord(EnvironmentId.make("environment-build"), "Build box");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-stash-machine"),
  });
  drafts.setPrompt(draftId, "Deploy on ");
  drafts.addEnvironmentContexts(draftId, [machine]);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  const pressStashShortcut = async () => {
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  };
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  // A draft can't stash until the shell snapshot lists its project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await pressStashShortcut();
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));

  // An answer carries no machines, so an open question refuses the restore and keeps the entry.
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${asking.id}` });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Answer 0 for thread-stash-restore.")).toBeVisible();
  await pressStashShortcut();

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, other.id))
      ?.environmentContexts,
  ).toEqual([machine]);
  expect(
    useComposerDraftStore.getState().getComposerDraft(draftId)?.environmentContexts ?? [],
  ).toEqual([]);
});

it("a question that opens while a stashed file is checked keeps a machine stash", async () => {
  const thread = threadWithHistory("thread-stash-late-question", 1);
  const asking = threadWithQuestion("thread-stash-late-question", "Which file should change?");
  const [request] = asking.runtimeRequests ?? [];
  const question = asking.items.at(-1);
  if (!request || !question) throw new Error("threadWithQuestion has no question");
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  usePromptStashStore.getState().stashEntry({
    id: "stash-late-question",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Deploy on ",
    attachments: [],
    files: [
      {
        id: "file-notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        attachmentId: "attachment-notes",
        environmentId: ENVIRONMENT_ID,
      },
    ],
    droppedImageNames: [],
    records: [environmentContextRecord(EnvironmentId.make("environment-build"), "Build box")],
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-stash-late-question.")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));

  // The question opens while the restore still waits on the server's file check.
  await vi.waitFor(() => expect(hasPendingAssetUrl()).toBe(true));
  await emitThreadEvent(thread.id, { type: "turn-item.updated", payload: question });
  await emitThreadEvent(thread.id, { type: "runtime-request.updated", payload: request });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await answerAssetUrls();

  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);
  usePromptStashStore.getState().takeEntry("stash-late-question");
});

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

it("an interrupted image-only first send of a new thread says it may not have been sent", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-image-only-interrupted");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-image-only-interrupted"),
    });
  // A dropped connection interrupts a new thread's launch, which is not resent.
  using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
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

  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  await userEvent.keyboard("next draft");
  await expect.element(editor).toHaveTextContent("next draft");
  launch.release();

  await expect.element(page.getByText("Message may not have been sent")).toBeVisible();
  await expect.element(editor).toHaveTextContent("next draft");
  // With no text there is nothing to copy.
  expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
});

it("opens the thread actions menu for an older settled thread the shell leaves out", async () => {
  const thread = { ...threadWithHistory("older-settled", 1), olderSettled: true as const };
  using _environment = installFakeEnvironment([thread]);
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
  await expect.element(page.getByText("older-settled: question 0")).toBeVisible();

  await page.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  // Without a bound the poll runs to the test deadline and reports a bare timeout.
  await expect
    .element(page.getByRole("menuitem", { name: "Rename thread" }), { timeout: 5_000 })
    .toBeVisible();
});

it("retains each thread's diff selection when returning from another thread or Settings", async () => {
  const a = threadWithHistory("diff-selection-a", 1);
  const b = threadWithHistory("diff-selection-b", 1);
  using _environment = installFakeEnvironment([a, b]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const aRef = scopeThreadRef(ENVIRONMENT_ID, a.id);
  const bRef = scopeThreadRef(ENVIRONMENT_ID, b.id);
  useRightPanelStore.getState().open(aRef, "diff");
  useRightPanelStore.getState().open(bRef, "diff");
  useDiffPanelStore.getState().selectBranchBaseRef(bRef, "origin/release");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${a.id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  await act(() => useDiffPanelStore.getState().selectGitScope(aRef, "unstaged"));

  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: b.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${b.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, bRef)).toEqual({
    kind: "branch",
    baseRef: "origin/release",
  });
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef)).toEqual({
    kind: "unstaged",
  });

  await act(() => useDiffPanelStore.getState().selectTurn(aRef, a.runs[0]!.id));
  await act(() => router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(
    selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef),
  ).toMatchObject({
    kind: "turn",
    turnId: a.runs[0]!.id,
  });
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

it("opening a thread or returning to the window on a touch tablet does not focus the composer", async () => {
  const realMatchMedia = window.matchMedia.bind(window);
  using _touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  const first = threadWithHistory("thread-29469-a", 1);
  const second = threadWithHistory("thread-29469-b", 1);
  using _environment = installFakeEnvironment([first, second]);
  // iPad Pro 11 in landscape: the desktop layout, above max-sm.
  await page.viewport(1194, 834);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();

  // Fake frames hold the next thread entry's focus frame until the test advances it.
  using _timers = fakeTimers();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: second.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();
  vi.advanceTimersToNextFrame();
  // Focusing the editor raises the on-screen keyboard, which shrinks the page on iPadOS.
  expect(document.activeElement).not.toBe(composer.element());

  // ChatView waits two frames after window focus before refocusing the composer.
  window.dispatchEvent(new FocusEvent("focus"));
  vi.advanceTimersToNextFrame();
  vi.advanceTimersToNextFrame();
  expect(document.activeElement).not.toBe(composer.element());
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
  await cdp().send("HeapProfiler.collectGarbage");

  // The thread keeps its latest structure, and the timeline may remember the one before it.
  const kept = shown.slice(0, -2).flatMap((structure, round) => (structure.deref() ? [round] : []));
  expect(kept).toEqual([]);
});

it("a shortcut conditioned on rightPanelOpen sees the thread's open right panel", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("thread-panel-shortcut", 1);
  using _environment = installFakeEnvironment([thread], {
    keybindings: mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "ctrl+t", command: "rightPanel.new", when: "rightPanelOpen && !terminalFocus" },
        { key: "ctrl+t", command: "rightPanel.toggle", when: "!rightPanelOpen" },
      ]),
    ),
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
  const composer = page.getByTestId("composer-editor");
  const toggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await page.getByRole("button", { name: /^Files/ }).click();
  await composer.click();
  await userEvent.keyboard("{Control>}t{/Control}");
  await expect.element(page.getByRole("menuitem", { name: /Files/ })).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});

it("selecting a side-chat tab focuses that side chat's composer", async () => {
  const parent = threadWithHistory("focus-parent", 1);
  // The shell loaded by the file's first test stays; a family read serves side chats added later.
  const sideChat = (name: string) => ({
    ...threadWithHistory(name, 1),
    sideChatOf: parent.id,
    olderSettled: true as const,
  });
  const side = sideChat("focus-side");
  const otherSide = sideChat("focus-other-side");
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, side, otherSide]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openSideChat(parentRef, otherSide.id);
  useRightPanelStore.getState().openSideChat(parentRef, side.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  const mainEditor = screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true });
  const sideEditor = screen.getByRole("textbox", { name: `Message ${side.title}`, exact: true });
  await expect.element(sideEditor).toBeVisible();
  await userEvent.click(mainEditor);
  await userEvent.keyboard("main draft");

  await userEvent.click(screen.getByRole("button", { name: otherSide.title, exact: true }));
  const otherEditor = screen.getByRole("textbox", {
    name: `Message ${otherSide.title}`,
    exact: true,
  });
  await expect.element(otherEditor).toHaveFocus();
  await userEvent.keyboard("other draft");
  await expect.element(otherEditor).toHaveTextContent("other draft");

  await userEvent.click(screen.getByRole("button", { name: side.title, exact: true }));
  await expect.element(sideEditor).toHaveFocus();
  await expect.element(mainEditor).toHaveTextContent("main draft");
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
