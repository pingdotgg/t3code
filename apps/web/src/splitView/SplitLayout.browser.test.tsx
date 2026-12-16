import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { dropThreadContext, THREAD_CONTEXT_DROP_EVENT } from "~/components/chat/threadContextDrag";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { dispatchSnapShotComposerFocus } from "~/lib/desktopSnapShot";
import { getRouter } from "~/router";
import type { ThreadRouteTarget } from "~/threadRoutes";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
import { EMPTY_LAYOUT, paneCount, type SplitLayout } from "./splitLayout";
import { dropSplitDrag } from "./splitDrag";
import { useSplitViewStore } from "./splitViewStore";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Pop-outs are desktop-only; the pane drag handle is checked as the desktop build renders it.
vi.mock("~/threadPopoutStore", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  threadPopoutsSupported: true,
}));

const STORAGE_KEY = "t3code:split-view:v1";

const server = (threadId: string): ThreadRouteTarget => ({
  kind: "server",
  threadRef: scopeThreadRef(ENVIRONMENT_ID, threadId as never),
});

const pathOf = (threadId: string) => `/${ENVIRONMENT_ID}/${threadId}`;

function layoutOf(targets: ReadonlyArray<ThreadRouteTarget>, activeIndex: number): SplitLayout {
  return {
    columns: targets.map((target, index) => ({
      id: `column-${index}`,
      size: 1 / targets.length,
      panes: [{ id: `pane-${index}`, target, size: 1 }],
    })),
    activePaneId: `pane-${activeIndex}`,
  };
}

async function openSplit(options: {
  threads: ReadonlyArray<FakeThread>;
  layout: SplitLayout;
  route: string;
}) {
  await page.viewport(1600, 1000);
  await using stack = new AsyncDisposableStack();
  stack.defer(() => {
    useSplitViewStore.setState({ layout: EMPTY_LAYOUT });
    localStorage.removeItem(STORAGE_KEY);
  });
  stack.use(installFakeEnvironment(options.threads, { acceptCommands: true }));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  useSplitViewStore.setState({ layout: options.layout });
  const router = getRouter(createMemoryHistory({ initialEntries: [options.route] }));
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  return { app: stack.move(), router, threads: options.threads };
}

const paneElement = (id: string) =>
  document.querySelector<HTMLElement>(`[data-split-pane="${id}"]`);
const editorIn = (id: string) =>
  paneElement(id)?.querySelector<HTMLElement>('[data-testid="composer-editor"]') ?? null;
const closeButtonIn = (id: string) =>
  paneElement(id)?.querySelector<HTMLElement>('button[aria-label="Close pane"]') ?? null;
const activePaneId = () => useSplitViewStore.getState().layout.activePaneId;

const twoThreads = () => [threadWithHistory("thread-a", 1), threadWithHistory("thread-b", 1)];
const twoPaneLayout = (activeIndex = 0) =>
  layoutOf([server("thread-a"), server("thread-b")], activeIndex);

it("renders two independent ChatViews for a 2-pane layout", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;

  await vi.waitFor(() => {
    expect(document.querySelectorAll("[data-split-pane]")).toHaveLength(2);
    expect(editorIn("pane-0")).not.toBeNull();
    expect(editorIn("pane-1")).not.toBeNull();
  });
  expect(paneElement("pane-0")?.textContent).toContain("Answer 0 for thread-a.");
  expect(paneElement("pane-1")?.textContent).toContain("Answer 0 for thread-b.");
});

it("typing in one pane's composer leaves the other empty", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  await userEvent.click(editorIn("pane-0")!);
  await userEvent.keyboard("hello from a");

  await vi.waitFor(() => expect(editorIn("pane-0")?.textContent).toContain("hello from a"));
  expect(editorIn("pane-1")?.textContent ?? "").not.toContain("hello");
});

it("every pane renders a close button, and an inactive one closes its own pane", async () => {
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;

  await vi.waitFor(() => {
    expect(closeButtonIn("pane-0")).not.toBeNull();
    expect(closeButtonIn("pane-1")).not.toBeNull();
  });

  await userEvent.click(closeButtonIn("pane-1")!);

  await vi.waitFor(() => expect(paneCount(useSplitViewStore.getState().layout)).toBe(0));
  expect(router.history.location.pathname).toBe(pathOf("thread-a"));
});

it("a pane header shows a drag-to-window handle for server panes", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;

  const handleIn = (id: string) =>
    paneElement(id)?.querySelector('button[aria-label="Drag to a new window"]') ?? null;
  await vi.waitFor(() => {
    expect(handleIn("pane-0")).not.toBeNull();
    expect(handleIn("pane-1")).not.toBeNull();
  });
});

it("a pane without a chat header can still be closed", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: {
      columns: [
        {
          id: "column-0",
          size: 0.5,
          panes: [{ id: "pane-0", target: server("thread-a"), size: 1 }],
        },
        { id: "column-1", size: 0.5, panes: [{ id: "pane-1", target: null, size: 1 }] },
      ],
      activePaneId: "pane-0",
    },
    route: pathOf("thread-a"),
  });
  await using _app = app;

  await vi.waitFor(() => expect(closeButtonIn("pane-1")).not.toBeNull());
  await userEvent.click(closeButtonIn("pane-1")!);
  await vi.waitFor(() => expect(paneCount(useSplitViewStore.getState().layout)).toBe(0));
});

it("clicking an inactive pane activates it and navigates to its thread", async () => {
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  await userEvent.click(editorIn("pane-1")!);

  await vi.waitFor(() => {
    expect(router.history.location.pathname).toBe(pathOf("thread-b"));
    expect(activePaneId()).toBe("pane-1");
  });
});

it("closes an inactive pane whose thread goes missing", async () => {
  const threads = [...twoThreads(), threadWithHistory("thread-c", 1)];
  const { app, router } = await openSplit({
    threads,
    layout: layoutOf([server("thread-a"), server("thread-b"), server("thread-c")], 0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-2")).not.toBeNull());

  using _deleted = installFakeEnvironment([
    threads[0]!,
    threads[1]!,
    { ...threads[2]!, deleted: true as const },
  ]);

  await vi.waitFor(() => expect(paneElement("pane-2")).toBeNull());
  expect(paneCount(useSplitViewStore.getState().layout)).toBe(2);
  expect(activePaneId()).toBe("pane-0");
  expect(router.history.location.pathname).toBe(pathOf("thread-a"));
});

it("restores the active pane when the route is home", async () => {
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(1),
    route: "/",
  });
  await using _app = app;

  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf("thread-b")));
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());
  expect(activePaneId()).toBe("pane-1");
  // One replace from "/" to the thread: the history never grew past its first entry.
  expect(router.history.length).toBe(1);
});

it("last pane returns to single view", async () => {
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(closeButtonIn("pane-0")).not.toBeNull());

  await userEvent.click(closeButtonIn("pane-0")!);

  await vi.waitFor(() => {
    expect(paneElement("root")).not.toBeNull();
    expect(router.history.location.pathname).toBe(pathOf("thread-b"));
  });
  // Replace, so Back cannot bring a closed pane's thread back into the remaining pane.
  expect(router.history.length).toBe(1);
  expect(document.querySelectorAll("[data-split-pane]")).toHaveLength(1);
  expect(useSplitViewStore.getState().layout).toEqual(EMPTY_LAYOUT);
  await vi.waitFor(() => expect(editorIn("root")).not.toBeNull());
});

function seedDraftPane() {
  const draftId = DraftId.make("draft-promoted");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  return draftId;
}

function promoteDraft(draftId: DraftId, threadId: string) {
  useComposerDraftStore.setState((state) => {
    const { [draftId]: _removed, ...draftThreadsByThreadKey } = state.draftThreadsByThreadKey;
    return {
      draftThreadsByThreadKey,
      promotedDraftRedirects: {
        ...state.promotedDraftRedirects,
        [draftId]: scopeThreadRef(ENVIRONMENT_ID, threadId as never),
      },
    };
  });
}

it("a draft promoted while its pane is inactive becomes a server pane in place", async () => {
  const draftId = seedDraftPane();
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: layoutOf([server("thread-a"), { kind: "draft", draftId }], 0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  promoteDraft(draftId, "thread-b");

  await vi.waitFor(() =>
    expect(useSplitViewStore.getState().layout.columns[1]?.panes[0]?.target).toEqual(
      server("thread-b"),
    ),
  );
  expect(activePaneId()).toBe("pane-0");
  expect(router.history.location.pathname).toBe(pathOf("thread-a"));
  expect(paneCount(useSplitViewStore.getState().layout)).toBe(2);
});

it("a promoted draft pane survives a reload", async () => {
  const draftId = seedDraftPane();
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: layoutOf([server("thread-a"), { kind: "draft", draftId }], 0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());
  promoteDraft(draftId, "thread-b");
  await vi.waitFor(() =>
    expect(useSplitViewStore.getState().layout.columns[1]?.panes[0]?.target).toEqual(
      server("thread-b"),
    ),
  );

  // The store is module state, so a reload is its persisted snapshot read back into it.
  const snapshot = localStorage.getItem(STORAGE_KEY)!;
  useSplitViewStore.setState({ layout: EMPTY_LAYOUT });
  localStorage.setItem(STORAGE_KEY, snapshot);
  await useSplitViewStore.persist.rehydrate();

  expect(useSplitViewStore.getState().layout.columns[1]?.panes[0]?.target).toEqual(
    server("thread-b"),
  );
});

it("two panes do not both handle a paste or a global shortcut", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(1),
    route: pathOf("thread-b"),
  });
  await using _app = app;
  await vi.waitFor(() => {
    expect(editorIn("pane-0")).not.toBeNull();
    expect(editorIn("pane-1")).not.toBeNull();
  });

  // A stray paste goes to the composer of the active pane only, not the first pane mounted.
  const data = new DataTransfer();
  data.setData("text/plain", "pasted text");
  document.body.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
  );
  await vi.waitFor(() => expect(editorIn("pane-1")?.textContent).toContain("pasted text"));
  expect(editorIn("pane-0")?.textContent ?? "").not.toContain("pasted");

  // The window-wide focus request lands in the active pane, not the last pane mounted.
  await userEvent.click(editorIn("pane-0")!);
  await vi.waitFor(() => expect(activePaneId()).toBe("pane-0"));
  (document.activeElement as HTMLElement | null)?.blur();
  dispatchSnapShotComposerFocus();
  await vi.waitFor(() =>
    expect(paneElement("pane-0")?.contains(document.activeElement)).toBe(true),
  );
  expect(paneElement("pane-1")?.contains(document.activeElement)).toBe(false);
});

it("dragging a sidebar thread to a pane's right edge opens it in a new column", async () => {
  const { app } = await openSplit({
    threads: [...twoThreads(), threadWithHistory("thread-c", 1)],
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  // Without app CSS the panes stack, so bring the pane's middle into the viewport.
  paneElement("pane-1")!.scrollIntoView({ block: "center" });
  const rect = paneElement("pane-1")!.getBoundingClientRect();
  const point = { x: rect.right - 4, y: Math.min(rect.top + rect.height / 2, innerHeight / 2) };
  const navigate = vi.fn();
  const item = {
    kind: "thread",
    threadRef: scopeThreadRef(ENVIRONMENT_ID, "thread-c" as never),
  } as const;
  const handled = dropSplitDrag(point, item, { onNew: () => Promise.resolve(null), navigate });

  expect(handled).toBe(true);
  expect(paneCount(useSplitViewStore.getState().layout)).toBe(3);
  expect(navigate).toHaveBeenCalledWith(server("thread-c"));
  await vi.waitFor(() => expect(document.querySelectorAll("[data-split-pane]")).toHaveLength(3));
});

it("dropping on a composer attaches context, no new pane", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  const composer = paneElement("pane-1")!.querySelector<HTMLElement>("[data-thread-context-drop]");
  expect(composer).not.toBeNull();
  const received = vi.fn();
  composer!.scrollIntoView({ block: "center" });
  composer!.addEventListener(THREAD_CONTEXT_DROP_EVENT, received);
  const rect = composer!.getBoundingClientRect();
  const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, "thread-a" as never);
  const navigate = vi.fn();

  const split = dropSplitDrag(
    point,
    { kind: "thread", threadRef },
    { onNew: () => Promise.resolve(null), navigate },
  );
  expect(split).toBe(false);
  expect(dropThreadContext(point, [threadRef])).toBe(true);

  expect(received).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
  expect(paneCount(useSplitViewStore.getState().layout)).toBe(2);
});
