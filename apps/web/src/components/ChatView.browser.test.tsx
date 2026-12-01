import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  IssueTrackerKind,
  ORCHESTRATION_V2_WS_METHODS,
  PluginCardError,
  type PluginLiveState,
  type PluginRun,
  type PluginRunMessage,
  type PluginRunRole,
  type PluginRunSendInput,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderUploadFeedbackError,
  RunId,
  ThreadId,
  WS_METHODS,
  type IssueDetail,
  type IssueRef,
  type OrchestrationV2ProviderThread,
  type ProviderUploadFeedbackInput,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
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
import stylesheet from "~/index.css?inline";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("opens a linked Linear issue from an inactive thread's sidebar badge", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const first = threadWithHistory("issue-first", 1);
  const linked = threadWithHistory("issue-linked", 1);
  const issueRef = {
    projectId: PROJECT_ID,
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "WEB",
    key: "WEB-123",
  } satisfies IssueRef;
  const issue: ThreadIssueLink = {
    ...issueRef,
    url: "https://linear.app/example/issue/WEB-123/add-keyboard-support",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    displayKey: "#123",
    title: "Add keyboard support",
  };
  const completed = {
    ...issue,
    key: "WEB-124",
    displayKey: "WEB-124",
    url: "https://linear.app/example/issue/WEB-124/keep-tabs-visible",
    title: "Keep tabs visible",
  };
  const grouped = threadWithHistory("issue-grouped", 1);
  using _environment = installFakeEnvironment([
    first,
    {
      ...linked,
      issues: [issue],
      pullRequests: [
        {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 124,
          url: "https://github.com/pingdotgg/t3code/pull/124",
          source: "manual",
          linkedAt: "2026-01-01T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    },
    { ...grouped, issues: [completed, issue] },
  ]);
  const liveTitle = "Add keyboard shortcuts to the sidebar";
  using _detail = answerRpc(WS_METHODS.issuesDetail, (input: IssueRef) => {
    const isCompleted = input.key === completed.key;
    expect(input).toEqual({ ...issueRef, key: isCompleted ? completed.key : issue.key });
    return Effect.succeed({
      ...(isCompleted ? completed : issue),
      title: isCompleted ? completed.title : liveTitle,
      author: { login: "sam", name: null, avatarUrl: null },
      state: isCompleted
        ? { category: "closed", closeReason: "completed", name: "Done" }
        : { category: "open", name: "Open" },
      createdAt: issue.linkedAt,
      updatedAt: issue.linkedAt,
      closedAt: null,
      assignees: isCompleted
        ? []
        : ["Alex Chen", "Jules Park", "Maya Ito", "Kit Ross"].map((name) => ({
            login: name.split(" ")[0]!.toLowerCase(),
            name,
            avatarUrl: null,
          })),
      labels: [],
      commentCount: 3,
      projectTitle: "render",
      writable: false,
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        labels: false,
        assignees: false,
        reactions: false,
        templates: false,
        linkedPullRequests: !isCompleted,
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
      body: isCompleted
        ? ""
        : Array.from({ length: 40 }, (_, index) => `Reproduction step ${index + 1}`).join("\n\n"),
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: isCompleted
        ? []
        : [
            {
              repository: "pingdotgg/t3code",
              number: 124,
              url: "https://github.com/pingdotgg/t3code/pull/124",
              title: "Fix keyboard shortcuts",
              state: "open",
              isDraft: false,
              closesIssue: false,
            },
          ],
    } satisfies IssueDetail);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const badge = page.getByRole("button", {
    name: `Issue ${issue.displayKey}: ${issue.title}, Open`,
  });
  await expect.element(badge).toBeVisible();
  expect(badge.element().querySelector("span")).toHaveClass(/text-emerald-600/);
  expect(badge.element()).toHaveTextContent("123");
  expect(badge.element()).not.toHaveTextContent("#");
  const prBadge = page.getByRole("link", { name: "PR #124, status pending" });
  await expect.element(prBadge).toHaveTextContent("124");
  for (const control of [badge, prBadge]) {
    expect(control.element().querySelector("span")).toHaveClass(
      "contents",
      "text-xs",
      "tabular-nums",
    );
  }
  const groupedBadge = page.getByRole("button", { name: "2 linked issues" });
  // A bare count would read as the issue number of a single linked issue.
  await expect.element(groupedBadge).toHaveTextContent("+2");
  await vi.waitFor(() =>
    expect(groupedBadge.element().querySelector("span")).toHaveClass(/text-emerald-600/),
  );
  await userEvent.hover(badge);
  const issueName = `Issue ${issue.displayKey}: ${liveTitle}`;
  const previewLink = page.getByRole("link", { name: issueName });
  await userEvent.hover(previewLink.getByText("sam", { exact: true }));
  await expect.element(previewLink).toBeVisible();
  const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  await act(() => previewLink.element().dispatchEvent(contextMenu));
  expect(contextMenu.defaultPrevented).toBe(false);
  await userEvent.click(badge);
  const issueRow = page
    .getByRole("region", { name: "Linked issues" })
    .getByRole("link", { name: issueName });
  await expect.element(issueRow.getByRole("img", { name: "Open" })).toBeVisible();
  await expect
    .element(
      issueRow.getByRole("img", {
        name: "Assignees: Alex Chen, Jules Park, Maya Ito, and Kit Ross",
      }),
    )
    .toBeVisible();
  await issueRow.getByRole("img", { name: /^Assignees:/ }).hover();
  await expect
    .element(page.getByText("Assignees: Alex Chen, Jules Park, Maya Ito, and Kit Ross"))
    .toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "3 comments" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "Linear" })).toBeVisible();
  await expect.element(issueRow.getByText(issue.scope, { exact: true })).toBeVisible();
  await userEvent.click(issueRow);
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${linked.id}`);
  await expect.element(page.getByRole("heading", { name: liveTitle })).toBeVisible();
  const linkedPr = page.getByRole("button", { name: /Fix keyboard shortcuts/ });
  const issueScroller = () =>
    linkedPr.element().closest<HTMLElement>("[data-pull-request-summary-scroll]")!;
  const prRow = await linkedPr.findElement();
  await expect.element(page.getByText("Reproduction step 40", { exact: true })).toBeVisible();
  prRow.scrollIntoView({ block: "center" });
  const issueScrollTop = issueScroller().scrollTop;
  expect(issueScrollTop).toBeGreaterThan(0);
  await userEvent.click(linkedPr);
  await expect.element(linkedPr).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: issue.key, exact: true }));
  await vi.waitFor(() => expect(issueScroller().scrollTop).toBe(issueScrollTop));
  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, linked.id)));
  await expect
    .element(
      page.getByRole("region", { name: "Thread details" }).getByRole("link", {
        name: issueName,
        exact: true,
      }),
    )
    .toBeVisible();
});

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

it("a failed image-only first send of a new thread keeps the new draft", async () => {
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

  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await expect.element(editor).toHaveTextContent("next draft");
  // With no text there is nothing to copy.
  expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
});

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
  using _environment = installFakeEnvironment([thread]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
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
  await userEvent.keyboard("{Meta>}t{/Meta}");
  await expect.element(page.getByRole("menuitem", { name: /Files/ })).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});

it("Cmd+W closes the selected right-panel tabs together", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("thread-close-selected-tabs", 1);
  using _environment = installFakeEnvironment([thread]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const panels = useRightPanelStore.getState();
  panels.open(threadRef, "diff");
  panels.openFile(threadRef, "notes.md");
  panels.openFile(threadRef, "routes.ts");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const tab = (name: string) => page.getByRole("button", { name, exact: true });
  await userEvent.click(tab("notes.md"), { modifiers: ["Shift"] });
  await expect.element(tab("notes.md")).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Meta>}w{/Meta}");
  await expect.element(tab("notes.md")).not.toBeInTheDocument();
  await expect.element(tab("routes.ts")).not.toBeInTheDocument();
  await expect.element(tab("Diff")).toHaveAttribute("aria-pressed", "true");

  await userEvent.keyboard("{Meta>}w{/Meta}");
  await expect.element(tab("Diff")).not.toBeInTheDocument();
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
  useRightPanelStore.getState().openThread(parentRef, otherSide.id);
  useRightPanelStore.getState().openThread(parentRef, side.id);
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

it("a subagent tab shows its read-only bar under no header of its own", async () => {
  const parent = threadWithHistory("subagent-parent", 1);
  const subagent = {
    ...threadWithHistory("subagent-child", 1),
    providerSubagentOf: parent.id,
    olderSettled: true as const,
  };
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, subagent]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openThread(parentRef, subagent.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const pane = screen.getByTestId("side-thread-pane");
  // No header of its own: the tab names it, and only a side chat has actions to put in one.
  await expect.element(pane.getByRole("heading", { name: subagent.title })).not.toBeInTheDocument();
  await expect.element(pane.getByText("Runs on its own")).toBeVisible();
  await expect.element(pane.getByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${subagent.title}`, exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true }))
    .toBeVisible();
});

it("/feedback with a pending reply runs as feedback and keeps the reply when the upload fails", async () => {
  const history = threadWithHistory("feedback-reply", 1);
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  // Without an active provider thread, `/feedback` asks for a first message instead.
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-feedback"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: null,
    appThreadId: history.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  const thread = { ...history, providerThreads: [providerThread] };
  // The upload queues behind the thread's visit command, which must be answered.
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const uploads: ProviderUploadFeedbackInput[] = [];
  using _upload = answerRpc(
    WS_METHODS.providerUploadFeedback,
    (input: ProviderUploadFeedbackInput) => {
      uploads.push(input);
      return Effect.fail(new ProviderUploadFeedbackError({ threadId: input.threadId }));
    },
  );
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
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  const replyBar = page.getByText("Replying to", { exact: true });
  await expect.element(replyBar).toBeVisible();
  const running = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  await act(() => emitThreadEvent(thread.id, { type: "run.updated", payload: running }));
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("/feedback slow");
  // Pressing it runs feedback, so it does not offer to steer the running turn.
  await expect.element(page.getByRole("button", { name: "Submit message" })).toBeVisible();
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() => expect(uploads).toEqual([{ threadId: thread.id, reason: "slow" }]));
  await expect
    .element(page.getByText("Could not send feedback to OpenAI", { exact: false }).first())
    .toBeVisible();
  await expect.element(replyBar).toBeVisible();
  expect(editor.element().textContent).toBe("");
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

it("opening Settings without a page event closes the composer model picker and permissions menu", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-29219");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-29219"),
    });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  await userEvent.click(trigger);
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toBeVisible();

  // The desktop menu's open-settings accelerator navigates with no key or pointer event in the page.
  await act(() => router.navigate({ to: "/settings" }));
  await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect.element(search).not.toBeInTheDocument();

  await act(() => router.navigate({ to: "/draft/$draftId", params: { draftId } }));
  await page.getByRole("button", { name: /^Permissions: / }).click();
  // The modal Settings dialog aria-hides everything outside it, so match text, not role.
  const permissions = page.getByText("Allow commands and edits without prompts.").last();
  await expect.element(permissions).toBeVisible();
  await act(() => router.navigate({ to: "/settings" }));
  await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect.element(permissions).not.toBeInTheDocument();
});

it("a new thread on a branch with changes opens them from thread details", async () => {
  using _environment = installFakeEnvironment([]);
  using _status = answerRpc(WS_METHODS.subscribeVcsStatus, () =>
    Stream.concat(
      Stream.make({
        _tag: "snapshot" as const,
        local: {
          isRepo: true,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: "feature",
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          branchChanges: { baseRef: "main", insertions: 150, deletions: 97 },
        },
        remote: null,
      }),
      Stream.never,
    ),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-43905");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-43905"),
      // Its own checkout, so the status subscription is this test's and not an earlier one's.
      worktreePath: "/workspace/render-43905",
    });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const changesRow = page.getByRole("button", { name: /^Changes\s*vs main\s*\+150/ });
  // The row already shows the branch's totals, so it has to open them.
  await expect.element(changesRow).toBeEnabled();

  await changesRow.click();
  // The panel reads the draft's checkout; without one it asks for a thread instead.
  await expect.element(page.getByText("Loading changes...")).toBeVisible();
});

async function renderRunningThread(name: string) {
  const thread = threadWithHistory(name, 1);
  const environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const running = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  await act(() => emitThreadEvent(thread.id, { type: "run.updated", payload: running }));
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  return {
    editor: page.getByTestId("composer-editor"),
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

it("/clear after an unresolved context reference shows plain send during a running turn", async () => {
  await using view = await renderRunningThread("clear-dangling-reference");
  await userEvent.click(view.editor);
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "[Reply](t3-context://v1/response/response_gone) ");
  view.editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await insertText("/clear ");

  // Enter strips the reference and runs `/clear` locally, so it must not offer to steer.
  await expect.element(page.getByRole("button", { name: "Submit message" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Your next message starts a fresh session")).toBeVisible();
});

it("/clear with a still-compressing image offers to steer or queue during a running turn", async () => {
  await using view = await renderRunningThread("clear-compressing-image");
  const compressed = Promise.withResolvers<void>();
  compression.gate = compressed.promise;
  using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
  using _uploads = acceptAttachmentUploads();
  await userEvent.click(view.editor);
  await insertText("/clear ");
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  view.editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));

  // Enter waits for the image and sends `/clear` with it to the agent, not as a local command.
  await expect.element(page.getByRole("button", { name: /^(Steer|Queue) message$/ })).toBeVisible();
  compressed.resolve();
});

it("the alternate steer shortcut sends the first queued message from an empty composer", async () => {
  const history = threadWithHistory("steer-first-queued", 3);
  const [active, first, second] = history.runs;
  const thread = {
    ...history,
    runs: [
      { ...active!, status: "starting" as const, startedAt: null, completedAt: null },
      ...[first!, second!].map((run) => ({
        ...run,
        status: "queued" as const,
        startedAt: null,
        completedAt: null,
      })),
    ],
    items: history.items.filter((item) => item.type === "user_message"),
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    followUpBehavior: "queue",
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
  await expect.element(page.getByRole("button", { name: "Send now" }).first()).toBeEnabled();
  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");

  await vi.waitFor(() => {
    expect(
      dispatchedCommands().filter((command) => command.type === "queued-message.promote-to-steer"),
    ).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        queuedRunId: first!.id,
        targetRunId: active!.id,
      }),
    ]);
  });
});

it("picking /clear while editing a queued message does not arm a fresh session", async () => {
  const name = "clear-queued-edit";
  const history = threadWithHistory(name, 2);
  const thread = {
    ...history,
    runs: [
      { ...history.runs[0]!, status: "running" as const, completedAt: null },
      { ...history.runs[1]!, status: "queued" as const, startedAt: null, completedAt: null },
    ],
    items: history.items.filter((item) => item.id !== `${name}-assistant-1`),
  };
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
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("/");
  await expect.element(page.getByRole("option", { name: /^\/model/ })).toBeVisible();

  // The queued edit owns the composer, as on mobile, so /clear must not arm the next send.
  expect(page.getByRole("option", { name: /^\/clear/ }).query()).toBeNull();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  await expect
    .element(page.getByText("Your next message starts a fresh session"))
    .not.toBeInTheDocument();
});
