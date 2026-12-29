import { RegistryContext } from "@effect/atom-react";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { scopeProject, scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  RouterProvider,
} from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { registerCommands } from "~/shortcuts/dispatcher";
import { environmentSummaries } from "~/state/presentation";
import { environmentProjects } from "~/state/projects";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import {
  closeAllThreadPopouts,
  closeThreadPopout,
  openThreadPopout,
  useThreadPopoutStore,
} from "~/threadPopoutStore";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { RecentThreadSwitcher } from "./RecentThreadSwitcher";
import { isRecentThreadSwitcherOpen, readThreadVisits } from "./recentThreadVisitsStore";

const ENVIRONMENT_ID = EnvironmentId.make("environment-render");
const PROJECT_ID = ProjectId.make("project-render");
const CODEX = ProviderInstanceId.make("codex");
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

// Users can bind Ctrl+Tab back to the recent thread switcher.
const TEST_KEYBINDINGS = compileResolvedKeybindingsConfig([
  { key: "ctrl+tab", command: "thread.recent.next" },
  { key: "ctrl+shift+tab", command: "thread.recent.previous" },
  { key: "ctrl+j", command: "thread.recent.next" },
  { key: "ctrl+shift+j", command: "thread.recent.previous" },
  { key: "ctrl+k", command: "thread.recent.previous" },
  { key: "ctrl+s", command: "composer.stash" },
]);

const PROJECT = scopeProject(ENVIRONMENT_ID, {
  id: PROJECT_ID,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  projectIcon: { kind: "monogram", text: "R", color: "blue" },
  scripts: [],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
});

function threadShell(name: string) {
  const id = ThreadId.make(name);
  return scopeThreadShell(ENVIRONMENT_ID, {
    id,
    projectId: PROJECT_ID,
    title: `Thread ${name}`,
    providerInstanceId: CODEX,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make(`${name}-run-0`),
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: 2,
    visibleItemCount: 2,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: AT,
    deletedAt: null,
  });
}

const threadA = threadShell("thread-a");
const threadB = threadShell("thread-b");
const threadC = threadShell("thread-c");
const ALL_THREADS = [threadA, threadB, threadC] as const;

const pathOf = (thread: { readonly id: string }) => `/${ENVIRONMENT_ID}/${thread.id}`;
const threadKeyOf = (thread: { readonly id: ThreadId }) =>
  scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));

function createTestRouter(onStash: () => void) {
  const rootRoute = createRootRoute({
    component: function RootLayout() {
      return (
        <>
          <RecentThreadSwitcher />
          <Outlet />
        </>
      );
    },
  });

  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
    component: function ThreadPage() {
      const { threadId } = threadRoute.useParams();
      return (
        <div>
          <p>{`Answer 0 for ${threadId}.`}</p>
          <textarea
            data-testid="composer-editor"
            ref={(node) => {
              if (!node) return;
              // Registers after RecentThreadSwitcher mounts, mirroring useComposerStash.
              return registerCommands(
                { "composer.stash": onStash },
                { capture: true, keybindings: () => TEST_KEYBINDINGS },
              );
            }}
          />
        </div>
      );
    },
  });

  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    beforeLoad: () => {
      throw redirect({ to: "/settings/general" });
    },
  });

  const settingsGeneralRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/general",
    component: () => <div>Settings</div>,
  });

  const draftRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/draft/$draftId",
    component: () => <div>Draft page</div>,
  });

  return createRouter({
    routeTree: rootRoute.addChildren([
      threadRoute,
      draftRoute,
      settingsRoute,
      settingsGeneralRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [pathOf(threadA)] }),
    disableGlobalCatchBoundary: true,
  });
}

function createTestRegistry(threads: ReadonlyArray<typeof threadA> = ALL_THREADS) {
  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    atoms.push(atom);
    return Atom.initialValue(atom, value);
  };
  const registry = AtomRegistry.make({
    initialValues: [
      seed(primaryServerKeybindingsAtom, TEST_KEYBINDINGS),
      seed(environmentThreadShells.visibleThreadShellsAtom, threads),
      seed(environmentThreadShells.liveNavigationThreadShellsAtom, threads),
      ...threads.map((thread) =>
        seed(
          environmentThreadShells.quietThreadShellAtom(
            scopeThreadRef(thread.environmentId, thread.id),
          ),
          thread,
        ),
      ),
      seed(environmentProjects.projectsAtom, [PROJECT]),
      seed(sidebarProviderEntriesAtom, new Map()),
      seed(environmentSummaries.identitiesAtom, [
        { environmentId: ENVIRONMENT_ID, label: "Render scenarios" },
      ]),
      seed(
        environmentSummaries.machineByIdAtom,
        new Map<EnvironmentId, EnvironmentMachineKind>([[ENVIRONMENT_ID, "server"]]),
      ),
    ],
  });
  for (const atom of atoms) registry.mount(atom);
  return registry;
}

/** Visits A, B and C in turn, then focuses C's composer. */
async function renderAfterVisitingThreeThreads() {
  const onStash = vi.fn();
  const registry = createTestRegistry();
  const router = createTestRouter(onStash);
  await router.load();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  stack.use(
    await render(
      <RegistryContext value={registry}>
        <RouterProvider router={router} />
      </RegistryContext>,
      {
        // Test provides its own router with thread and /settings redirect routes.
        router: false,
      },
    ),
  );
  for (const thread of [threadA, threadB, threadC]) {
    if (thread !== threadA) {
      await act(() =>
        router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
        }),
      );
    }
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  }
  const composer = page.getByTestId("composer-editor");
  await userEvent.click(composer);
  return { router, composer, onStash, app: stack.move() };
}

const recentThreads = () => page.getByRole("listbox", { name: "Recent threads" });

it("taps back to the previous thread without drawing the list", async () => {
  const { router, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;
  // Opening Settings redirects to /settings/general; later thread visits must still be recorded.
  await act(() => router.navigate({ to: "/settings" }));
  for (const thread of [threadA, threadB]) {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
      }),
    );
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  }
  using _timers = fakeTimers();

  await userEvent.keyboard("{Control>}{Tab}");
  await act(() => vi.advanceTimersByTime(199));
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  await userEvent.keyboard("{/Control}");
  await act(() => vi.advanceTimersByTime(300));

  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf(threadA)));
  expect(document.querySelector('[role="listbox"]')).toBeNull();
});

it("shows the list on a held second Tab and opens the highlighted thread on release", async () => {
  const { router, composer, onStash, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;
  await userEvent.keyboard("draft");
  const keysReachingComposer: string[] = [];
  composer.element().addEventListener("keydown", (event) => {
    if (event instanceof KeyboardEvent) keysReachingComposer.push(event.key);
  });

  await userEvent.keyboard("{Control>}{Tab}{Tab}");
  await expect.element(recentThreads()).toBeVisible();
  // The composer's stash scope registers after the switcher's, so it would run first.
  await userEvent.keyboard("s");
  expect(onStash).not.toHaveBeenCalled();
  expect(keysReachingComposer).toEqual(["Control"]);
  await expect.element(composer).toHaveValue("draft");
  const options = recentThreads().getByRole("option");
  await expect.element(options.nth(2)).toHaveAttribute("aria-selected", "true");
  await expect.element(options.nth(2)).toHaveAccessibleName(/Thread thread-a/);
  await userEvent.keyboard("{/Control}");

  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf(threadA)));
  await expect.element(recentThreads()).not.toBeInTheDocument();
});

it("follows both configured reverse shortcuts while Ctrl stays held", async () => {
  const { router, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;

  await userEvent.keyboard("{Control>}j{Shift>}j{/Shift}");
  const selected = recentThreads().getByRole("option", { selected: true });
  await expect.element(selected).toHaveAccessibleName(/Thread thread-c/);
  await userEvent.keyboard("k");
  await expect.element(selected).toHaveAccessibleName(/Thread thread-a/);
  await userEvent.keyboard("{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf(threadA)));
});

it("cancels on Escape, window blur and a press before the list shows", async () => {
  const { router, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;

  await userEvent.keyboard("{Control>}{Tab}{Tab}");
  await expect.element(recentThreads()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(recentThreads()).not.toBeInTheDocument();
  await userEvent.keyboard("{/Control}");
  expect(router.history.location.pathname).toBe(pathOf(threadC));

  await userEvent.keyboard("{Control>}{Tab}{Tab}");
  await expect.element(recentThreads()).toBeVisible();
  await act(() => window.dispatchEvent(new Event("blur")));
  await expect.element(recentThreads()).not.toBeInTheDocument();
  await userEvent.keyboard("{/Control}");
  expect(router.history.location.pathname).toBe(pathOf(threadC));

  using _timers = fakeTimers();
  await userEvent.keyboard("{Control>}{Tab}");
  await act(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  await userEvent.keyboard("{/Control}");
  expect(router.history.location.pathname).toBe(pathOf(threadC));
});

it("returns to the starting thread on two taps before the first switch resolves", async () => {
  const { router, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;
  const paths: string[] = [];
  using _history = {
    [Symbol.dispose]: router.history.subscribe(({ location }) => paths.push(location.pathname)),
  };
  const tap = () => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true, bubbles: true }),
    );
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control", code: "ControlLeft" }));
  };

  let visitedBeforeResolving: readonly string[] = [];
  await act(() => {
    tap();
    visitedBeforeResolving = readThreadVisits().slice(0, 2);
    tap();
  });

  // The visit counts as soon as the switch starts, so the second tap sees where the first went.
  expect(visitedBeforeResolving).toEqual([threadKeyOf(threadB), threadKeyOf(threadC)]);

  await vi.waitFor(() => expect(paths).toEqual([pathOf(threadB), pathOf(threadC)]));
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(pathOf(threadC)));
});

it("taps back to an unsent draft with text", async () => {
  const { router, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;
  const draftId = DraftId.make("draft-unsent");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearDraftThread(draftId),
  };
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  drafts.setPrompt(draftId, "Check the retry loop");

  await act(() => router.navigate({ to: "/draft/$draftId", params: { draftId } }));
  await expect.element(page.getByText("Draft page")).toBeVisible();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: threadA.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${threadA.id}.`)).toBeVisible();

  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(`/draft/${draftId}`));

  // The draft is the open row now, so a tap leaves it and the held list still names it.
  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf(threadA)));
  await userEvent.keyboard("{Control>}{Tab}{Tab}{Shift>}{Tab}{/Shift}");
  await expect
    .element(recentThreads().getByRole("option", { selected: true }))
    .toHaveAccessibleName(/^Check the retry loop, .*Unsent draft, 2 of 4$/);
  await userEvent.keyboard("{Escape}{/Control}");

  // Emptied, it leaves the sidebar and the switcher.
  act(() => drafts.setPrompt(draftId, ""));
  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf(threadC)));
});

const loadStubPopoutChat: Parameters<typeof openThreadPopout>[1] = async () => ({
  ChatView: () => null,
  ensurePierreIconSprite: () => {},
});

function installDesktopPopoutBridge() {
  const revealWindow = vi.fn(async () => {});
  const revealThreadPopout = vi.fn(async (_name: string) => {});
  const stub = stubGlobal("desktopBridge", {
    allowThreadPopout: async () => {},
    revealWindow,
    revealThreadPopout,
  });
  return {
    revealWindow,
    revealThreadPopout,
    [Symbol.dispose]: () => stub[Symbol.dispose](),
  };
}

function dispatchPopoutKey(
  popoutWindow: Window,
  type: "keydown" | "keyup",
  init: KeyboardEventInit,
) {
  const EventCtor = (popoutWindow as unknown as typeof globalThis).KeyboardEvent;
  const target = type === "keydown" ? popoutWindow.document.body : popoutWindow;
  target.dispatchEvent(new EventCtor(type, { bubbles: true, cancelable: true, ...init }));
}

it("switches between pop-out and main windows with Ctrl+Tab and portals the list into the active pop-out", async () => {
  const { router, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;
  using bridge = installDesktopPopoutBridge();
  using _popouts = { [Symbol.dispose]: closeAllThreadPopouts };

  const refA = scopeThreadRef(ENVIRONMENT_ID, threadA.id);
  const refB = scopeThreadRef(ENVIRONMENT_ID, threadB.id);
  expect(await openThreadPopout(refA, loadStubPopoutChat)).toBe(true);
  expect(await openThreadPopout(refB, loadStubPopoutChat)).toBe(true);
  const popoutA = useThreadPopoutStore
    .getState()
    .popouts.find((p) => p.key === threadKeyOf(threadA))!;
  const popoutB = useThreadPopoutStore
    .getState()
    .popouts.find((p) => p.key === threadKeyOf(threadB))!;

  // Focusing windows records visits in order: main (C), pop-out A, pop-out B => [B, A, C].
  await act(() => {
    window.dispatchEvent(new Event("focus"));
    popoutA.window.dispatchEvent(new Event("focus"));
    popoutB.window.dispatchEvent(new Event("focus"));
  });
  expect(readThreadVisits().slice(0, 3)).toEqual([
    threadKeyOf(threadB),
    threadKeyOf(threadA),
    threadKeyOf(threadC),
  ]);

  const onPopoutStash = vi.fn();
  using _popoutStash = {
    [Symbol.dispose]: registerCommands(
      { "composer.stash": onPopoutStash },
      { view: popoutB.window, capture: true, keybindings: () => TEST_KEYBINDINGS },
    ),
  };

  // Holding Ctrl+Tab+Tab then Shift+Tab in pop-out B portals the list into pop-out B and selects A.
  await act(() => {
    dispatchPopoutKey(popoutB.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
    dispatchPopoutKey(popoutB.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
    dispatchPopoutKey(popoutB.window, "keydown", {
      key: "Tab",
      code: "Tab",
      ctrlKey: true,
      shiftKey: true,
    });
  });
  const popoutListbox = await vi.waitFor(() => {
    const listbox = popoutB.popups.querySelector('[role="listbox"]');
    expect(listbox).not.toBeNull();
    return listbox!;
  });
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  const options = popoutListbox.querySelectorAll('[role="option"]');
  expect(options).toHaveLength(3);
  expect(options[0]?.getAttribute("aria-label")).toMatch(/Thread thread-b.*current/);
  expect(options[1]?.getAttribute("aria-selected")).toBe("true");
  expect(options[1]?.getAttribute("aria-label")).toMatch(/Thread thread-a/);

  // Capture-phase commands registered in the pop-out stay blocked while the list is open.
  await act(() => {
    dispatchPopoutKey(popoutB.window, "keydown", { key: "s", code: "KeyS", ctrlKey: true });
  });
  expect(onPopoutStash).not.toHaveBeenCalled();

  // Releasing Ctrl reveals pop-out A without navigating or raising the main window.
  await act(() => {
    dispatchPopoutKey(popoutB.window, "keyup", { key: "Control", code: "ControlLeft" });
  });
  expect(bridge.revealThreadPopout).toHaveBeenCalledWith(popoutA.name);
  expect(bridge.revealWindow).not.toHaveBeenCalled();
  expect(router.history.location.pathname).toBe(pathOf(threadC));
  expect(popoutB.popups.querySelector('[role="listbox"]')).toBeNull();

  // Move the main window off thread C, then switch from pop-out A to thread C: main raises and navigates.
  await act(() => router.navigate({ to: "/settings" }));
  await expect.element(page.getByText("Settings")).toBeVisible();
  await act(() => {
    popoutA.window.dispatchEvent(new Event("focus"));
  });
  await act(() => {
    dispatchPopoutKey(popoutA.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
    dispatchPopoutKey(popoutA.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
  });
  await vi.waitFor(() => expect(popoutA.popups.querySelector('[role="listbox"]')).not.toBeNull());
  await act(() => {
    dispatchPopoutKey(popoutA.window, "keyup", { key: "Control", code: "ControlLeft" });
  });
  await vi.waitFor(() => expect(bridge.revealWindow).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf(threadC)));
  expect(popoutA.popups.querySelector('[role="listbox"]')).toBeNull();

  // From main window on thread C, tapping Ctrl+Tab reveals pop-out A without leaving thread C.
  bridge.revealThreadPopout.mockClear();
  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  expect(bridge.revealThreadPopout).toHaveBeenCalledWith(popoutA.name);
  expect(router.history.location.pathname).toBe(pathOf(threadC));
});

it("honors per-window modals, cancels on pop-out blur or close, and tears down pop-out listeners", async () => {
  const { router, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;
  using bridge = installDesktopPopoutBridge();
  using _popouts = { [Symbol.dispose]: closeAllThreadPopouts };

  const refB = scopeThreadRef(ENVIRONMENT_ID, threadB.id);
  expect(await openThreadPopout(refB, loadStubPopoutChat)).toBe(true);
  const popoutB = useThreadPopoutStore
    .getState()
    .popouts.find((p) => p.key === threadKeyOf(threadB))!;
  const removeSpy = vi.spyOn(popoutB.window, "removeEventListener");
  await act(() => {
    popoutB.window.dispatchEvent(new Event("focus"));
  });

  // A modal in the main window does not block Ctrl+Tab in the pop-out.
  const mainModal = document.createElement("div");
  mainModal.setAttribute("data-slot", "dialog-popup");
  mainModal.setAttribute("data-open", "");
  document.body.appendChild(mainModal);
  using _mainModal = { [Symbol.dispose]: () => mainModal.remove() };

  await act(() => {
    dispatchPopoutKey(popoutB.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
    dispatchPopoutKey(popoutB.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
  });
  await vi.waitFor(() => expect(popoutB.popups.querySelector('[role="listbox"]')).not.toBeNull());

  // Blurring the pop-out cancels the switcher without switching.
  await act(() => {
    popoutB.window.dispatchEvent(new Event("blur"));
  });
  expect(popoutB.popups.querySelector('[role="listbox"]')).toBeNull();
  expect(isRecentThreadSwitcherOpen()).toBe(false);
  expect(bridge.revealWindow).not.toHaveBeenCalled();

  // A pointer press in the pop-out before the list shows cancels it.
  {
    using _timers = fakeTimers();
    const PopoutPointerEvent = (popoutB.window as unknown as typeof globalThis).PointerEvent;
    await act(() => {
      dispatchPopoutKey(popoutB.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
    });
    expect(isRecentThreadSwitcherOpen()).toBe(true);
    await act(() => {
      popoutB.window.document.body.dispatchEvent(
        new PopoutPointerEvent("pointerdown", { bubbles: true }),
      );
      dispatchPopoutKey(popoutB.window, "keyup", { key: "Control", code: "ControlLeft" });
    });
    expect(isRecentThreadSwitcherOpen()).toBe(false);
    expect(bridge.revealWindow).not.toHaveBeenCalled();
  }

  // A modal open inside the pop-out blocks Ctrl+Tab in that pop-out.
  const popoutModal = document.createElement("div");
  popoutModal.setAttribute("data-slot", "dialog-popup");
  popoutModal.setAttribute("data-open", "");
  popoutB.popups.appendChild(popoutModal);
  await act(() => {
    dispatchPopoutKey(popoutB.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
    dispatchPopoutKey(popoutB.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
  });
  expect(popoutB.popups.querySelector('[role="listbox"]')).toBeNull();
  expect(isRecentThreadSwitcherOpen()).toBe(false);
  popoutModal.remove();

  // Closing the pop-out while the switcher is open cancels it and removes every window listener.
  await act(() => {
    dispatchPopoutKey(popoutB.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
    dispatchPopoutKey(popoutB.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
  });
  await vi.waitFor(() => expect(popoutB.popups.querySelector('[role="listbox"]')).not.toBeNull());
  expect(isRecentThreadSwitcherOpen()).toBe(true);

  await act(() => {
    closeThreadPopout(refB);
  });
  expect(isRecentThreadSwitcherOpen()).toBe(false);
  const removedTypes = removeSpy.mock.calls.map(([type]) => type);
  expect(removedTypes).toEqual(expect.arrayContaining(["keyup", "focus", "blur", "pointerdown"]));
  expect(router.history.location.pathname).toBe(pathOf(threadC));
});

it("treats a popped-out main route as covered and preserves MRU when closing a pop-out", async () => {
  const { router, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;
  using bridge = installDesktopPopoutBridge();
  using _popouts = { [Symbol.dispose]: closeAllThreadPopouts };

  const refA = scopeThreadRef(ENVIRONMENT_ID, threadA.id);
  const refB = scopeThreadRef(ENVIRONMENT_ID, threadB.id);

  // Main window stays on thread A after popping it out; row 0 is covered (not Current) and
  // selecting it reveals pop-out A instead of being a no-op.
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: threadA.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${threadA.id}.`)).toBeVisible();
  expect(await openThreadPopout(refA, loadStubPopoutChat)).toBe(true);
  const popoutA = useThreadPopoutStore
    .getState()
    .popouts.find((p) => p.key === threadKeyOf(threadA))!;
  await act(() => {
    popoutA.window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
  });
  expect(readThreadVisits()[0]).toBe(threadKeyOf(threadA));

  {
    using _timers = fakeTimers();
    await userEvent.keyboard("{Control>}{Tab}");
    await act(() => vi.advanceTimersByTime(200));
    const options = recentThreads().getByRole("option");
    await expect.element(options.nth(0)).toHaveAttribute("aria-selected", "true");
    await expect.element(options.nth(0)).toHaveAccessibleName(/^Thread thread-a,(?!.*current)/);
    await userEvent.click(options.nth(0));
    await userEvent.keyboard("{/Control}");
  }
  expect(bridge.revealThreadPopout).toHaveBeenCalledWith(popoutA.name);
  await expect.element(recentThreads()).not.toBeInTheDocument();

  // Main window on C, pop-outs A and B open, visits [B, A, C]: returning B to the main window
  // (closeThreadPopout then navigate to B) must not spuriously record C before B.
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: threadC.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${threadC.id}.`)).toBeVisible();
  expect(await openThreadPopout(refB, loadStubPopoutChat)).toBe(true);
  const popoutB = useThreadPopoutStore
    .getState()
    .popouts.find((p) => p.key === threadKeyOf(threadB))!;
  await act(() => {
    window.dispatchEvent(new Event("focus"));
    popoutA.window.dispatchEvent(new Event("focus"));
    popoutB.window.dispatchEvent(new Event("focus"));
  });
  expect(readThreadVisits().slice(0, 3)).toEqual([
    threadKeyOf(threadB),
    threadKeyOf(threadA),
    threadKeyOf(threadC),
  ]);

  await act(() => {
    closeThreadPopout(refB);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: threadB.id },
    });
    window.dispatchEvent(new Event("focus"));
  });
  await expect.element(page.getByText(`Answer 0 for ${threadB.id}.`)).toBeVisible();
  expect(readThreadVisits().slice(0, 3)).toEqual([
    threadKeyOf(threadB),
    threadKeyOf(threadA),
    threadKeyOf(threadC),
  ]);
  bridge.revealThreadPopout.mockClear();
  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  expect(bridge.revealThreadPopout).toHaveBeenCalledWith(popoutA.name);

  // Closing pop-out B while the OS focuses pop-out A must not insert main window's thread C.
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: threadC.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${threadC.id}.`)).toBeVisible();
  expect(await openThreadPopout(refB, loadStubPopoutChat)).toBe(true);
  const popoutB2 = useThreadPopoutStore
    .getState()
    .popouts.find((p) => p.key === threadKeyOf(threadB))!;
  await act(() => {
    window.dispatchEvent(new Event("focus"));
    popoutA.window.dispatchEvent(new Event("focus"));
    popoutB2.window.dispatchEvent(new Event("focus"));
  });
  await act(() => {
    closeThreadPopout(refB);
    popoutA.window.dispatchEvent(new Event("focus"));
  });
  expect(readThreadVisits().slice(0, 3)).toEqual([
    threadKeyOf(threadA),
    threadKeyOf(threadB),
    threadKeyOf(threadC),
  ]);
  bridge.revealWindow.mockClear();
  await act(() => {
    dispatchPopoutKey(popoutA.window, "keydown", { key: "Tab", code: "Tab", ctrlKey: true });
    dispatchPopoutKey(popoutA.window, "keyup", { key: "Control", code: "ControlLeft" });
  });
  await vi.waitFor(() => expect(bridge.revealWindow).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf(threadB)));
});

it("reveals the only openable thread's pop-out when Ctrl+Tab is pressed in the main window", async () => {
  const registry = createTestRegistry([threadA]);
  const router = createTestRouter(vi.fn());
  await router.load();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  stack.use(
    await render(
      <RegistryContext value={registry}>
        <RouterProvider router={router} />
      </RegistryContext>,
      { router: false },
    ),
  );
  await expect.element(page.getByText(`Answer 0 for ${threadA.id}.`)).toBeVisible();
  using bridge = installDesktopPopoutBridge();
  using _popouts = { [Symbol.dispose]: closeAllThreadPopouts };

  const refA = scopeThreadRef(ENVIRONMENT_ID, threadA.id);
  expect(await openThreadPopout(refA, loadStubPopoutChat)).toBe(true);
  const popoutA = useThreadPopoutStore
    .getState()
    .popouts.find((p) => p.key === threadKeyOf(threadA))!;
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });

  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  expect(bridge.revealThreadPopout).toHaveBeenCalledWith(popoutA.name);
});
