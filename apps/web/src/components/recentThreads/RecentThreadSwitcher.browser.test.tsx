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
import { act, fakeTimers, render } from "../../../test/render";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { RecentThreadSwitcher } from "./RecentThreadSwitcher";
import { readThreadVisits } from "./recentThreadVisitsStore";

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
    component: function DraftPage() {
      const { draftId } = draftRoute.useParams();
      const typedDraftId = DraftId.make(draftId);
      const prompt = useComposerDraftStore(
        (store) => store.draftsByThreadKey[typedDraftId]?.prompt ?? "",
      );
      return (
        <div>
          <p>{`Draft ${draftId}`}</p>
          <textarea
            data-testid="draft-composer"
            value={prompt}
            onChange={(event) =>
              useComposerDraftStore.getState().setPrompt(typedDraftId, event.target.value)
            }
          />
        </div>
      );
    },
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

function createTestRegistry() {
  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    atoms.push(atom);
    return Atom.initialValue(atom, value);
  };
  const registry = AtomRegistry.make({
    initialValues: [
      seed(primaryServerKeybindingsAtom, TEST_KEYBINDINGS),
      seed(environmentThreadShells.visibleThreadShellsAtom, ALL_THREADS),
      seed(environmentThreadShells.liveNavigationThreadShellsAtom, ALL_THREADS),
      ...ALL_THREADS.map((thread) =>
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

it("round-trips back to an unsent draft with its text intact, skips empty drafts, and hands a sent draft's slot to its thread", async () => {
  const { router, app } = await renderAfterVisitingThreeThreads();
  await using _app = app;
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const draftId = DraftId.make("draft-unsent");
  const emptyDraftId = DraftId.make("draft-empty");
  const draftStore = useComposerDraftStore.getState();
  using _cleanupDrafts = {
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().clearDraftThread(draftId);
      useComposerDraftStore.getState().clearDraftThread(emptyDraftId);
    },
  };
  draftStore.setProjectDraftThreadId(projectRef, draftId);

  // Visit B then A so A is the previous thread before opening the draft.
  for (const thread of [threadB, threadA]) {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
      }),
    );
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  }

  // Open a new draft, type an unsent message, tap Ctrl+Tab to A, then tap Ctrl+Tab back.
  await act(() => router.navigate({ to: "/draft/$draftId", params: { draftId } }));
  const draftComposer = page.getByTestId("draft-composer");
  await expect.element(draftComposer).toBeVisible();
  await userEvent.click(draftComposer);
  await userEvent.keyboard("Check the retry loop");
  await expect.element(draftComposer).toHaveValue("Check the retry loop");

  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf(threadA)));

  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(`/draft/${draftId}`));
  await expect.element(draftComposer).toHaveValue("Check the retry loop");

  // Holding Ctrl+Tab shows the draft row with its preview and Unsent draft label.
  await userEvent.keyboard("{Control>}{Tab}{Tab}");
  await expect.element(recentThreads()).toBeVisible();
  const options = recentThreads().getByRole("option");
  await expect.element(options.nth(0)).toHaveAccessibleName(/Check the retry loop.*Unsent draft/);
  await userEvent.keyboard("{Escape}{/Control}");

  // An empty draft is skipped: Ctrl+Tab from it goes to the non-empty draft, not back to empty.
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, emptyDraftId);
  await act(() => router.navigate({ to: "/draft/$draftId", params: { draftId: emptyDraftId } }));
  await expect.element(page.getByText(`Draft ${emptyDraftId}`)).toBeVisible();
  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(`/draft/${draftId}`));

  // A draft sent after it was left gives its recent slot to the thread it became, listed once.
  await act(() =>
    useComposerDraftStore
      .getState()
      .markDraftThreadPromoting(draftId, scopeThreadRef(ENVIRONMENT_ID, threadC.id)),
  );
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: threadA.id },
    }),
  );
  await userEvent.keyboard("{Control>}{Tab}{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf(threadC)));
});
