<<<<<<< HEAD
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type AssistantCitation,
  type PluginLiveDecision,
  type PluginLiveState,
} from "@t3tools/contracts";
||||||| 163c174803
import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
=======
>>>>>>> 48308f146c
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import {
<<<<<<< HEAD
  assistantCitationFromLocation,
  assistantCitationNavigation,
} from "../../lib/assistantCitationNavigation";
import { SidebarProvider } from "../ui/sidebar";
import {
  isSidebarUtilityPage,
||||||| 163c174803
  assistantCitationFromLocation,
  assistantCitationNavigation,
} from "../../lib/assistantCitationNavigation";
import {
=======
>>>>>>> 48308f146c
  startMainAppLocationTracking,
  useCloseAppModal,
  useNavigateToMainApp,
} from "./mainAppLocation";
import { SidebarChromeFooter } from "./SidebarChrome";

type LiveResult = AsyncResult.AsyncResult<PluginLiveState, string>;

const liveSources = vi.hoisted(() => new Map<string, Atom.Writable<LiveResult>>());
const knownEnvironments = vi.hoisted(() => ({
  listed: [] as string[],
  connected: [] as string[],
  issuesSupported: false,
}));

vi.mock(import("~/rpc/pluginCards"), async (importOriginal) => ({
  ...(await importOriginal()),
  pluginLiveStateAtomFamily: (({ environmentId }: { environmentId: string }) =>
    liveSources.get(environmentId)!) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useConnectedEnvironmentIds: () => knownEnvironments.connected.map((id) => EnvironmentId.make(id)),
  useEnvironmentIdentities: () =>
    knownEnvironments.listed.map((id) => ({ environmentId: EnvironmentId.make(id), label: id })),
  useIssuesSupported: () => knownEnvironments.issuesSupported,
}));

const THREAD_PATH = "/environment-one/thread-one";

function ReturnControls() {
  const closeAppModal = useCloseAppModal();
  const navigateToMainApp = useNavigateToMainApp();
  return (
    <>
      <button type="button" onClick={() => void closeAppModal()}>
        Close modal
      </button>
      <button type="button" onClick={() => void navigateToMainApp()}>
        Back to app
      </button>
    </>
  );
}

// The tracker records on onResolved, which the router emits only once React commits the page.
async function settled(router: AnyRouter, navigation: Promise<void>) {
  await navigation;
  await vi.waitFor(() =>
    expect(router.state.resolvedLocation?.href).toBe(router.state.location.href),
  );
}

describe("main app return location", () => {
  it("closes Usage without leaving the current document when the app started with history", async () => {
    await using screen = await render(<ReturnControls />, { router: "/" });
    const router = screen.router!;
    await settled(router, router.navigate({ href: THREAD_PATH }));
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
    using go = vi.spyOn(router.history, "go");

    await settled(router, router.navigate({ href: "/usage" }));
    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
<<<<<<< HEAD
    expect(go).not.toHaveBeenCalled();
  });

  it("returns to the thread without re-opening the quote source it was opened at", async () => {
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    const returnLocation = async (from: string, control: string) => {
      await settled(router, router.navigate(assistantCitationNavigation(citation, null)));
      expect(assistantCitationFromLocation(router.state.location.href)).toEqual(citation);
      await settled(router, router.navigate({ href: from }));
      await userEvent.click(screen.getByRole("button", { name: control }));
      await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
      return router.state.location.href;
    };

    const closingUsage = await returnLocation("/usage", "Close modal");
    const sidebarBack = await returnLocation("/pull-requests", "Back to app");
    const boardBack = await returnLocation("/board", "Back to app");
    const slackBack = await returnLocation("/slack", "Back to app");

    expect({ closingUsage, sidebarBack, boardBack, slackBack }).toEqual({
      closingUsage: THREAD_PATH,
      sidebarBack: THREAD_PATH,
      boardBack: THREAD_PATH,
      slackBack: THREAD_PATH,
    });
||||||| 163c174803
    expect(go).not.toHaveBeenCalled();
  });

  it("returns to the thread without re-opening the quote source it was opened at", async () => {
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    const returnLocation = async (from: string, control: string) => {
      await settled(router, router.navigate(assistantCitationNavigation(citation, null)));
      expect(assistantCitationFromLocation(router.state.location.href)).toEqual(citation);
      await settled(router, router.navigate({ href: from }));
      await userEvent.click(screen.getByRole("button", { name: control }));
      await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
      return router.state.location.href;
    };

    const closingUsage = await returnLocation("/usage", "Close modal");
    const sidebarBack = await returnLocation("/pull-requests", "Back to app");

    expect({ closingUsage, sidebarBack }).toEqual({
      closingUsage: THREAD_PATH,
      sidebarBack: THREAD_PATH,
    });
=======
    // Only the thread's own entry, never the entry before this document.
    expect(go.mock.calls).toEqual([[-1]]);
>>>>>>> 48308f146c
  });

  it("leaves no stop on Settings for history back after it closes", async () => {
    const otherThreadPath = "/environment-one/thread-two";
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ href: otherThreadPath }));
    await settled(router, router.navigate({ href: "/settings/general" }));
    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(otherThreadPath));

    router.history.forward();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(otherThreadPath));
    router.history.back();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
    router.history.forward();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(otherThreadPath));
    router.history.forward();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(otherThreadPath));
  });
});

describe("sidebar Board entry", () => {
  let environmentCount = 0;

  function decision(id: string, overrides: Partial<PluginLiveDecision> = {}): PluginLiveDecision {
    return {
      cardId: `dispatch.decision:/repo#${id}`,
      decisionId: id,
      dir: "/repo",
      kind: "choice",
      question: `Question ${id}?`,
      initiative: "alpha",
      part: "core",
      threadId: null,
      needsPerson: true,
      raisedAt: "2026-11-21T09:00:00Z",
      applyAfter: null,
      waitsOnPerson: true,
      ...overrides,
    };
  }

  function liveState(decisions: ReadonlyArray<PluginLiveDecision>): PluginLiveState {
    return {
      asOf: "2026-11-21T09:00:00Z",
      initiatives: [],
      children: [],
      decisions,
      waitingThreadIds: [],
    };
  }

  function footer() {
    knownEnvironments.listed = [];
    knownEnvironments.connected = [];
    const registry = AtomRegistry.make();
    return {
      [Symbol.dispose]: () => registry.dispose(),
      environment({ listed = true, connected = true } = {}) {
        const environmentId = `board-environment-${++environmentCount}`;
        // Kept alive so a read delivered before the footer mounts is not reset.
        const source = Atom.make<LiveResult>(AsyncResult.initial()).pipe(Atom.keepAlive);
        liveSources.set(environmentId, source);
        if (listed) knownEnvironments.listed.push(environmentId);
        if (connected) knownEnvironments.connected.push(environmentId);
        return {
          deliver: (decisions: ReadonlyArray<PluginLiveDecision>) =>
            act(() => registry.set(source, AsyncResult.success(liveState(decisions)))),
          fail: (previous: ReadonlyArray<PluginLiveDecision> | null = null) =>
            act(() =>
              registry.set(
                source,
                AsyncResult.fail("stream dropped", {
                  previousSuccess:
                    previous === null
                      ? Option.none()
                      : Option.some(AsyncResult.success(liveState(previous))),
                }),
              ),
            ),
        };
      },
      show: (hiddenDecisionCount = 0) =>
        render(
          <RegistryContext.Provider value={registry}>
            <SidebarProvider>
              <SidebarChromeFooter hiddenDecisionCount={hiddenDecisionCount} />
            </SidebarProvider>
          </RegistryContext.Provider>,
        ),
    };
  }

  it.each([
    { state: "no decisions", decisions: [], name: "Board", dot: false },
    {
      state: "one decision with no thread",
      decisions: [decision("a")],
      name: "Board, 1 decision waiting",
      dot: true,
    },
    {
      state: "two decisions with no thread",
      decisions: [decision("a"), decision("b")],
      name: "Board, 2 decisions waiting",
      dot: true,
    },
    {
      state: "only a decision a thread can answer",
      decisions: [decision("a", { threadId: ThreadId.make("answering-thread") })],
      name: "Board",
      dot: false,
    },
    {
      state: "a threaded decision beside one with no thread",
      decisions: [decision("a", { threadId: ThreadId.make("answering-thread") }), decision("b")],
      name: "Board, 1 decision waiting",
      dot: true,
    },
    {
      state: "a decision with no thread that does not wait on the person",
      decisions: [decision("a", { waitsOnPerson: false })],
      name: "Board",
      dot: false,
    },
  ])("shows $name for $state", async ({ decisions, name, dot }) => {
    using setup = footer();
    await setup.environment().deliver(decisions);
    await using screen = await setup.show();

    await expect.element(screen.getByRole("button", { name, exact: true })).toBeVisible();
    const indicator = screen.getByTestId("sidebar-utility-indicator");
    if (dot) await expect.element(indicator).toBeInTheDocument();
    else await expect.element(indicator).not.toBeInTheDocument();
  });

  it("adds up the decisions with no thread across environments", async () => {
    using setup = footer();
    await setup.environment().deliver([decision("a"), decision("b")]);
    await setup.environment().deliver([decision("c")]);
    await using screen = await setup.show();

    await expect
      .element(screen.getByRole("button", { name: "Board, 3 decisions waiting", exact: true }))
      .toBeVisible();
  });

  it("counts decisions no listed thread row can carry beside those with no thread", async () => {
    using setup = footer();
    await setup.environment().deliver([decision("a")]);
    await using screen = await setup.show(2);

    await expect
      .element(screen.getByRole("button", { name: "Board, 3 decisions waiting", exact: true }))
      .toBeVisible();
  });

  it("shows the dot when only decisions no listed thread row can carry are waiting", async () => {
    using setup = footer();
    await using screen = await setup.show(1);

    await expect
      .element(screen.getByRole("button", { name: "Board, 1 decision waiting", exact: true }))
      .toBeVisible();
  });

  it("keeps the icon plain, with no count text beside it", async () => {
    using setup = footer();
    await setup.environment().deliver([decision("a"), decision("b")]);
    await using screen = await setup.show();

    const board = screen.getByRole("button", { name: "Board, 2 decisions waiting", exact: true });
    await expect.element(board).toBeVisible();
    expect(board.element().textContent).toBe("");
  });

  it.each([
    { state: "without a dot", decisions: [] },
    { state: "with a dot", decisions: [decision("a")] },
  ])("opens the Board when clicked $state", async ({ decisions }) => {
    using setup = footer();
    await setup.environment().deliver(decisions);
    await using screen = await setup.show();

    await screen.getByRole("button", { name: /^Board/ }).click();
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/board"));
  });

  it("shows the dot as decisions arrive and takes it away as they clear", async () => {
    using setup = footer();
    const environment = setup.environment();
    await environment.deliver([]);
    await using screen = await setup.show();
    const indicator = screen.getByTestId("sidebar-utility-indicator");

    await expect.element(screen.getByRole("button", { name: "Board", exact: true })).toBeVisible();
    await environment.deliver([decision("a")]);
    await expect.element(indicator).toBeInTheDocument();
    await environment.deliver([decision("a"), decision("b")]);
    await expect
      .element(screen.getByRole("button", { name: "Board, 2 decisions waiting", exact: true }))
      .toBeVisible();
    await environment.deliver([]);
    await expect.element(indicator).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Board", exact: true })).toBeVisible();
  });

  it.each([
    { state: "still loading", settle: (e: { fail: () => Promise<void> }) => void e },
    {
      state: "missing the dispatch plugin",
      settle: (e: { fail: () => Promise<void> }) => e.fail(),
    },
  ])("shows no dot from an environment $state and still opens the Board", async ({ settle }) => {
    using setup = footer();
    const environment = setup.environment();
    await settle(environment);
    await using screen = await setup.show();

    await expect.element(screen.getByRole("button", { name: "Board", exact: true })).toBeVisible();
    await expect.element(screen.getByTestId("sidebar-utility-indicator")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Board", exact: true }).click();
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/board"));
  });

  it("counts only the environments that have answered", async () => {
    using setup = footer();
    setup.environment();
    const failed = setup.environment();
    await failed.fail();
    await setup.environment().deliver([decision("a")]);
    await using screen = await setup.show();

    await expect
      .element(screen.getByRole("button", { name: "Board, 1 decision waiting", exact: true }))
      .toBeVisible();
  });

  it("keeps an environment's last decisions while its read fails, until a fresh read replaces them", async () => {
    using setup = footer();
    const environment = setup.environment();
    const waiting = [decision("a"), decision("b")];
    await environment.deliver(waiting);
    await using screen = await setup.show();
    await expect
      .element(screen.getByRole("button", { name: "Board, 2 decisions waiting", exact: true }))
      .toBeVisible();

    await environment.fail(waiting);
    await expect
      .element(screen.getByRole("button", { name: "Board, 2 decisions waiting", exact: true }))
      .toBeVisible();

    await environment.deliver([decision("c")]);
    await expect
      .element(screen.getByRole("button", { name: "Board, 1 decision waiting", exact: true }))
      .toBeVisible();
  });

  it("keeps the decisions of an environment that is listed but disconnected", async () => {
    using setup = footer();
    await setup.environment({ connected: false }).deliver([decision("a"), decision("b")]);
    await using screen = await setup.show();

    await expect
      .element(screen.getByRole("button", { name: "Board, 2 decisions waiting", exact: true }))
      .toBeVisible();
  });

  it("counts an environment that is connected before it is listed", async () => {
    using setup = footer();
    await setup.environment({ listed: false }).deliver([decision("a")]);
    await using screen = await setup.show();

    await expect
      .element(screen.getByRole("button", { name: "Board, 1 decision waiting", exact: true }))
      .toBeVisible();
  });
});

describe("sidebar Notes entry", () => {
  function showFooter(issuesSupported: boolean, path = "/") {
    knownEnvironments.listed = [];
    knownEnvironments.connected = [];
    knownEnvironments.issuesSupported = issuesSupported;
    return render(
      <SidebarProvider>
        <SidebarChromeFooter />
      </SidebarProvider>,
      { router: path },
    );
  }

  it("sits directly after Issues while issues are supported", async () => {
    await using screen = await showFooter(true);

    await expect.element(screen.getByRole("button", { name: "Notes", exact: true })).toBeVisible();
    const names = screen
      .getByRole("button")
      .elements()
      .map((button) => button.getAttribute("aria-label"));
    expect(names.indexOf("Notes")).toBe(names.indexOf("Issues") + 1);
    expect(names.indexOf("Issues")).toBeGreaterThanOrEqual(0);
  });

  it("uses the notebook glyph without a pen, which is reserved for writing a new note", async () => {
    await using screen = await showFooter(true);

    const entry = screen.getByRole("button", { name: "Notes", exact: true }).element();
    expect(entry.querySelector("svg.lucide-notebook-text")).not.toBeNull();
    expect(entry.querySelector("svg.lucide-notebook-pen")).toBeNull();
  });

  it("is not shown while no environment supports issues", async () => {
    await using screen = await showFooter(false);

    await expect.element(screen.getByRole("button", { name: "Board", exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Notes", exact: true }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Issues", exact: true }).query()).toBeNull();
  });

  it("opens /notes, where Back returns to the page the app was on", async () => {
    await using screen = await showFooter(true, THREAD_PATH);
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await screen.getByRole("button", { name: "Notes", exact: true }).click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/notes"));
    expect(router.state.location.search).toEqual({});
    await screen.getByRole("button", { name: "Back", exact: true }).click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
  });

  it.each([
    ["/notes", true],
    ["/notes/", false],
    ["/notebook", false],
    ["/note", false],
  ])("classifies %j as a sidebar utility page: %s", (pathname, expected) => {
    expect(isSidebarUtilityPage(pathname)).toBe(expected);
  });
});
