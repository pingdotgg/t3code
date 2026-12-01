import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  PluginCardError,
  PluginCardId,
  ThreadId,
  type PluginInitiativeBoard,
  type PluginInitiativePart,
  type PluginInitiativeWave,
  type PluginLiveDecision,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
} from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { createContext, use } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { Badge } from "~/components/ui/badge";
import { ToastProvider } from "~/components/ui/toast";
import * as pluginCardsRpc from "~/rpc/pluginCards";
import { runsAtoms } from "~/rpc/runs";
import * as environments from "~/state/environments";

import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { BoardPage } from "./BoardPage";
import { InitiativeDetailsSection } from "./InitiativeDetailsSection";
import { CloseInitiativeDialog, type CloseDialogTarget } from "./board/CloseInitiativeDialog";
import { InitiativeBoard } from "./board/InitiativeBoard";
import * as closeHook from "./board/useCloseInitiative";
import { boardSearchFromUrl } from "./boardSearch";
import * as liveAtoms from "./liveAtoms";
import type { BoardEnvironmentLive, InitiativeBoardView } from "./liveAtoms";
import type { InitiativeNeedsYouItem } from "./liveStateIndex";

import "~/index.css";

vi.mock(import("./liveAtoms"), { spy: true });
vi.mock(import("./board/useCloseInitiative"), { spy: true });
vi.mock(import("~/rpc/pluginCards"), { spy: true });
vi.mock(import("~/state/environments"), { spy: true });

const environmentId = EnvironmentId.make("env-a");
const secondEnvironmentId = EnvironmentId.make("env-b");
const now = "2026-11-21T09:05:00Z";
const asOf = "2026-11-21T09:04:00Z";
const mrUrl = "https://example.test/acme/app/-/merge_requests/12";
const BoardEnvironments = createContext<ReadonlyArray<BoardEnvironmentLive>>([]);
const ConnectedEnvironments = createContext<ReadonlyArray<EnvironmentId>>([]);

function part(id: string, overrides: Partial<PluginInitiativePart> = {}): PluginInitiativePart {
  return {
    id,
    title: id,
    wave: 1,
    status: "planned",
    phases: [],
    gate: null,
    branch: null,
    mergeRequest: null,
    cost: { usd: null, state: "unknown" },
    startedAt: null,
    lastEventAt: null,
    ...overrides,
  };
}

function wave(
  number: number,
  name: string,
  state: PluginInitiativeWave["state"],
  parts: ReadonlyArray<PluginInitiativePart>,
  overrides: Partial<PluginInitiativeWave> = {},
): PluginInitiativeWave {
  return {
    number,
    name,
    state,
    moreParts: 0,
    partsSettled: 0,
    partsTotal: parts.length,
    parts,
    ...overrides,
  };
}

function board(
  overrides: Partial<PluginInitiativeBoard> = {},
  status: InitiativeBoardView["status"] = "ready",
): InitiativeBoardView {
  return {
    status,
    board: {
      slug: "alpha",
      title: "Alpha",
      closed: false,
      startedAt: "2026-11-21T09:00:00Z",
      asOf,
      headline: { kind: "waiting", nextPart: null },
      parts: { settled: 1, total: 3 },
      spend: { usd: 8, state: "exact", ceilingUsd: 10 },
      currentWave: 2,
      waves: [
        wave(1, "Account access", "done", [part("part-a", { status: "merged" })], {
          partsSettled: 1,
        }),
        wave(2, "Payment retries", "active", [part("part-b", { wave: 2, status: "running" })], {
          moreParts: 2,
        }),
        wave(3, "Receipt history", "waiting", [part("part-c", { wave: 3 })]),
      ],
      needsYou: [],
      ...overrides,
    },
    needsYou: [],
  };
}

function screenFor(view = board()) {
  return <InitiativeBoard environmentId={environmentId} view={view} now={now} />;
}

function liveInitiative(slug: string, title: string | null): PluginLiveInitiative {
  return {
    slug,
    title,
    closed: false,
    wave: { current: 1, total: 2, partsSettled: 1, partsTotal: 2 },
    settled: { count: 7, total: 8 },
    running: 0,
    openDecisions: 0,
    spend: { usd: null, state: "unknown" },
    orchestratorThreadId: null,
    asOf,
    parts: [
      { id: "part-a", title: "part-a", wave: 1, status: "merged", threadIds: [] },
      { id: "part-b", title: "part-b", wave: 2, status: "planned", threadIds: [] },
    ],
  };
}

function loadingEnvironment(id: EnvironmentId): BoardEnvironmentLive {
  return { environmentId: id, status: "loading", state: null, memberActivity: new Map() };
}

function readyEnvironment(
  id: EnvironmentId,
  initiatives: ReadonlyArray<PluginLiveInitiative>,
  overrides: Partial<PluginLiveState> = {},
): BoardEnvironmentLive {
  return {
    environmentId: id,
    status: "ready",
    state: {
      asOf,
      children: [],
      decisions: [],
      waitingThreadIds: [],
      initiatives,
      board: { revision: 3, placements: [], quietAfterDays: 7 },
      readAt: asOf,
      readFailure: null,
      ...overrides,
    },
    memberActivity: new Map(),
  };
}

function boardRouter(initialPath: string, withToasts = false) {
  const root = createRootRoute(
    withToasts
      ? {
          component: () => (
            <ToastProvider>
              <Outlet />
            </ToastProvider>
          ),
        }
      : {},
  );
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const boardRoute = createRoute({
    getParentRoute: () => chat,
    path: "/board",
    validateSearch: boardSearchFromUrl,
    component: BoardPage,
  });
  const detailsRoute = createRoute({
    getParentRoute: () => chat,
    path: "/details",
    component: () => (
      <InitiativeDetailsSection
        environmentId={secondEnvironmentId}
        threadId={ThreadId.make("thread-a")}
      />
    ),
  });
  return createRouter({
    routeTree: root.addChildren([chat.addChildren([boardRoute, detailsRoute])]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

it("opens the initiative named by the details link, even when another initiative is open", async () => {
  const beta = liveInitiative("beta", "Beta");
  using _thread = vi.spyOn(liveAtoms, "useThreadInitiative").mockReturnValue(beta);
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId, secondEnvironmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")]),
      readyEnvironment(secondEnvironmentId, [beta]),
    ]);
  using subscription = vi
    .spyOn(liveAtoms, "useInitiativeBoard")
    .mockReturnValue(board({ slug: "beta", title: "Beta" }));
  const router = boardRouter("/details");
  // The default fixture router lacks the board route and its search validator.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const link = screen.getByRole("link", { name: "Beta" });
  await expect.element(link).toHaveAttribute("href", "/board?environmentId=env-b&slug=beta");
  await link.click();
  await expect.element(screen.getByRole("heading", { level: 1, name: "Beta" })).toBeVisible();
  expect(subscription).toHaveBeenCalledWith(secondEnvironmentId, "beta");
  await expect
    .element(screen.getByRole("link", { name: "Board" }))
    .toHaveAttribute("href", "/board");
});

it("settles bare Board from loading to the sectioned list without opening the only initiative", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockImplementation(() => use(BoardEnvironments));
  using subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(board());
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(
    <BoardEnvironments value={[loadingEnvironment(environmentId)]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
    { router: false },
  );
  await vi.waitFor(() => {
    expect(screen.container.querySelector('[aria-busy="true"]')).toBeVisible();
  });
  await screen.rerender(
    <BoardEnvironments
      value={[readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")])]}
    >
      <RouterProvider router={router} />
    </BoardEnvironments>,
  );
  const next = screen.getByRole("region", { name: "Next" });
  await expect
    .element(next.getByRole("link", { name: /^Alpha/ }))
    .toHaveAttribute("href", "/board?environmentId=env-a&slug=alpha");
  for (const name of ["Now", "Later", "Parked", "Quiet", "Done", "Dropped"]) {
    await expect.element(screen.getByRole("region", { name })).toBeVisible();
  }
  await expect.element(screen.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  expect(subscription).not.toHaveBeenCalled();
});

it("lists initiatives from several environments with their environment and merged parts", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId, secondEnvironmentId]);
  using _labels = vi.spyOn(environments, "useEnvironmentIdentities").mockReturnValue([
    { environmentId, label: "Laptop" },
    { environmentId: secondEnvironmentId, label: "Workspace" },
  ]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")]),
      readyEnvironment(secondEnvironmentId, [liveInitiative("beta", null)]),
    ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect
    .element(screen.getByRole("link", { name: /^Alpha Laptop.*1 of 2 parts merged/ }))
    .toHaveAttribute("href", "/board?environmentId=env-a&slug=alpha");
  await expect
    .element(screen.getByRole("link", { name: /^beta Workspace.*1 of 2 parts merged/ }))
    .toHaveAttribute("href", "/board?environmentId=env-b&slug=beta");
});

it("shows the empty state on bare Board when no environment has an initiative", async () => {
  using _connected = vi.spyOn(environments, "useConnectedEnvironmentIds").mockReturnValue([]);
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByText("No initiatives", { exact: true })).toBeVisible();
});

it("explains a disconnected environment and opens the named board when it reconnects", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockImplementation(() => use(ConnectedEnvironments));
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([loadingEnvironment(environmentId)]);
  using subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(board());
  const router = boardRouter("/board?environmentId=env-b&slug=alpha");
  // This fixture supplies the board route.
  await using screen = await render(
    <ConnectedEnvironments value={[environmentId]}>
      <RouterProvider router={router} />
    </ConnectedEnvironments>,
    { router: false },
  );
  await expect
    .element(screen.getByText("This initiative's environment isn't connected"))
    .toBeVisible();
  await expect
    .element(screen.getByText("It opens when that environment reconnects."))
    .toBeVisible();
  expect(subscription).not.toHaveBeenCalled();
  await screen.rerender(
    <ConnectedEnvironments value={[environmentId, secondEnvironmentId]}>
      <RouterProvider router={router} />
    </ConnectedEnvironments>,
  );
  await expect.element(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeVisible();
  expect(subscription).toHaveBeenCalledWith(secondEnvironmentId, "alpha");
});

it.each(["/board?environmentId=env-a&slug=missing", "/board?slug=missing"])(
  "settles an unreadable named board at %s and clears its search via the fallback link",
  async (path) => {
    using _connected = vi
      .spyOn(environments, "useConnectedEnvironmentIds")
      .mockReturnValue([environmentId]);
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([readyEnvironment(environmentId, [])]);
    using subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue({
      status: "unavailable",
      board: null,
      needsYou: [],
    });
    const router = boardRouter(path);
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
    expect(subscription).toHaveBeenCalledWith(environmentId, "missing");
    const all = screen.getByRole("link", { name: "All initiatives" });
    await expect.element(all).toHaveAttribute("href", "/board");
    await all.click();
    await expect.element(screen.getByText("No initiatives", { exact: true })).toBeVisible();
  },
);

it("settles an unresolved slug on a multi-environment board without opening an unrelated initiative", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId, secondEnvironmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")]),
      readyEnvironment(secondEnvironmentId, []),
    ]);
  using subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(board());
  const router = boardRouter("/board?slug=missing");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByText("Initiative not found")).toBeVisible();
  await expect
    .element(
      screen.getByText("No open initiative with this name was found on a connected environment."),
    )
    .toBeVisible();
  await expect
    .element(screen.getByText("The board refreshes when the server reconnects."))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("link", { name: "All initiatives" }))
    .toHaveAttribute("href", "/board");
  expect(subscription).not.toHaveBeenCalled();
});

it("says the server did not return the board when its environment is connected", async () => {
  using _connected = connectOnly(environmentId);
  const unreadable: InitiativeBoardView = { status: "unavailable", board: null, needsYou: [] };
  await using screen = await render(screenFor(unreadable));
  await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
  await expect
    .element(screen.getByText("The server didn't return this initiative's board."))
    .toBeVisible();
  await expect
    .element(screen.getByText("The board refreshes when the server reconnects."))
    .not.toBeInTheDocument();
});

it("promises a refresh on reconnect only while the environment is disconnected", async () => {
  using _connected = connectOnly(secondEnvironmentId);
  const unreadable: InitiativeBoardView = { status: "unavailable", board: null, needsYou: [] };
  await using screen = await render(screenFor(unreadable));
  await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
  await expect
    .element(screen.getByText("The board refreshes when the server reconnects."))
    .toBeVisible();
});

it("opens the close dialog when a row is dragged onto Done, and leaves the row in its section", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")])]);
  using _canMove = vi
    .spyOn(runsAtoms.moveBoardInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _canClose = vi
    .spyOn(runsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const next = screen.getByRole("region", { name: "Next" });
  const row = next.getByRole("link", { name: /^Alpha/ });
  await expect.element(row).toBeVisible();
  const done = screen.getByRole("region", { name: "Done" }).getByRole("button", { name: /^Done/ });

  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const center = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
    cdp().send("Input.dispatchMouseEvent", {
      type,
      x: frame.left + x,
      y: frame.top + y,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
    });
  const from = center(row.element());
  const to = center(done.element());
  await mouse("mousePressed", from.x, from.y);
  await mouse("mouseMoved", from.x, from.y + 6);
  await mouse("mouseMoved", (from.x + to.x) / 2, (from.y + to.y) / 2);
  await mouse("mouseMoved", to.x, to.y);
  // A release that beats the drag's collision update drops on the section the pointer crossed last.
  await expect.element(screen.getByRole("status")).toHaveTextContent("Alpha is over Done.");
  await mouse("mouseReleased", to.x, to.y);

  await expect.element(screen.getByRole("dialog", { name: "Close Alpha?" })).toBeVisible();
  // The open dialog makes the page behind it inert, so its rows only resolve as hidden.
  const behind = (name: string) => screen.getByRole("region", { name, includeHidden: true });
  await expect
    .element(behind("Next").getByRole("link", { name: /^Alpha/, includeHidden: true }))
    .toBeInTheDocument();
  expect(behind("Done").getByRole("link", { includeHidden: true }).elements()).toHaveLength(0);
  // The release lands on the travelling row; it must not open the initiative.
  expect(router.state.location.search.slug).toBeUndefined();
});

it("shows the initiative's title once on its page, under a heading", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId, secondEnvironmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(secondEnvironmentId, [liveInitiative("alpha", "Alpha")])]);
  using _subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(board());
  const router = boardRouter("/board?environmentId=env-b&slug=alpha");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeVisible();
  expect(screen.getByText("Alpha", { exact: true }).elements()).toHaveLength(1);
});

it("shows thin metric bars, running parts and snapshot ages under the board headline", async () => {
  const active = wave(1, "Payment retries", "active", [
    part("part-a", { title: "Payment retries", status: "running" }),
    part("part-b", { title: "Receipt history", status: "gating" }),
    part("part-c", { title: "Account access", status: "queued" }),
  ]);
  await using screen = await render(
    screenFor(board({ waves: [active], parts: { settled: 1, total: 4 } })),
  );
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Waiting for the next wave to open." }))
    .toBeVisible();
  expect(screen.getByText("Alpha", { exact: true }).elements()).toHaveLength(0);
  await expect
    .element(
      screen.getByText("4 parts in 1 wave · started 5m ago · updated 1m ago", { exact: true }),
    )
    .toBeVisible();
  const settled = screen.getByLabelText("Parts settled: 1 of 4").element();
  const spend = screen.getByLabelText("Spend: $8.00 of $10.00").element();
  expect(settled.querySelector('[style*="25%"]')).toBeVisible();
  expect(spend.querySelector('[style*="80%"]')).toHaveClass("bg-warning");
  await expect
    .element(screen.getByText("Payment retries and 1 more part", { exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByLabelText("Running: Payment retries, Receipt history"))
    .toBeVisible();
});

it.each([
  [{ kind: "closed" }, "This initiative is closed."],
  [{ kind: "failing", part: "part-a", failedChecks: 0 }, "Account access failed its gate."],
  [
    { kind: "failing", part: "part-a", failedChecks: 1 },
    "Account access failed its gate with one failing check.",
  ],
  [
    { kind: "failing", part: "part-a", failedChecks: 2 },
    "Account access failed its gate with 2 failing checks.",
  ],
  [{ kind: "gating", part: "part-a" }, "Account access is running its gate."],
  [
    { kind: "running", part: "part-a", phase: { index: 2, total: 3 }, nextPart: "part-b" },
    "Account access is on phase 2 of 3. Payment retries is next.",
  ],
  [{ kind: "running", part: "part-a", phase: null, nextPart: null }, "Account access is running."],
  [{ kind: "waiting", nextPart: "part-a" }, "Waiting to start Account access."],
  [{ kind: "waiting", nextPart: null }, "Waiting for the next wave to open."],
  [{ kind: "done" }, "Every part is settled."],
] satisfies ReadonlyArray<readonly [PluginInitiativeBoard["headline"], string]>)(
  "renders the headline as %j and %s",
  async (headline, sentence) => {
    await using screen = await render(
      screenFor(
        board({
          headline,
          waves: [
            wave(1, "Account access", "active", [
              part("part-a", { title: "Account access" }),
              part("part-b", { title: "Payment retries" }),
            ]),
          ],
        }),
      ),
    );
    await expect.element(screen.getByText(sentence, { exact: true })).toBeVisible();
  },
);

it("settles loading on a ready board, then keeps rows during a failure and clears the note on recovery", async () => {
  await page.viewport(1000, 700);
  await using screen = await render(screenFor({ status: "loading", board: null, needsYou: [] }));
  const busy = () => screen.container.querySelector('[aria-busy="true"]');
  expect(busy()).toBeVisible();
  expect(busy()?.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3);
  await screen.rerender(screenFor());
  expect(busy()).toBeNull();
  const row = screen.getByRole("group", { name: "part-b, Running" });
  await expect.element(row).toBeVisible();
  await screen.rerender(screenFor(board({}, "unavailable")));
  await expect.element(row).toBeVisible();
  const paused = screen.getByText("Updates paused: showing the board as of 1m ago");
  await expect.element(paused).toBeVisible();
  await screen.rerender(screenFor());
  await expect.element(paused).not.toBeInTheDocument();
  await expect.element(row).toBeVisible();
});

it("replaces the initial placeholders with recovery instructions if no board arrived", async () => {
  await using screen = await render(screenFor({ status: "loading", board: null, needsYou: [] }));
  await screen.rerender(screenFor({ status: "unavailable", board: null, needsYou: [] }));
  await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
  await expect
    .element(screen.getByText("The board refreshes when the server reconnects."))
    .toBeVisible();
  expect(screen.container.querySelector('[aria-busy="true"]')).toBeNull();
});

it("shows the empty board under its slug heading when its title and waves are absent", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId, secondEnvironmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(secondEnvironmentId, [liveInitiative("alpha", null)])]);
  using _subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(
    board({
      title: null,
      startedAt: null,
      waves: [],
      parts: { settled: 0, total: 0 },
      spend: { state: "unknown", usd: null, ceilingUsd: null },
    }),
  );
  const router = boardRouter("/board?environmentId=env-b&slug=alpha");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("heading", { level: 1, name: "alpha" })).toBeVisible();
  expect(screen.getByText("alpha", { exact: true }).elements()).toHaveLength(1);
  await expect.element(screen.getByText("No parts yet")).toBeVisible();
  await expect.element(screen.getByText(/^0 parts in 0 waves · updated /)).toBeVisible();
  await expect.element(screen.getByText("Unknown", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Nothing", { exact: true })).toBeVisible();
});

it("opens waves by state until the user toggles each wave independently", async () => {
  await page.viewport(1000, 700);
  const first = wave(1, "Account access", "done", [part("part-a")], { partsSettled: 1 });
  const second = wave(2, "Payment retries", "active", [part("part-b")], { moreParts: 2 });
  const third = wave(3, "Receipt history", "waiting", [part("part-c")]);
  const content = (state: PluginInitiativeWave["state"]) =>
    screenFor(board({ waves: [first, second, { ...third, state }] }));
  await using screen = await render(content("waiting"));
  const done = screen.getByRole("button", {
    name: /Account access Wave 1 of 3 · done 1 of 1 settled/,
  });
  const active = screen.getByRole("button", {
    name: /Payment retries and 2 more parts Wave 2 of 3 · in progress/,
  });
  const next = screen.getByRole("button", { name: /^Receipt history/ });
  await expect.element(done).toHaveAttribute("aria-expanded", "false");
  await expect.element(active).toHaveAttribute("aria-expanded", "true");
  await expect.element(next).toHaveAttribute("aria-expanded", "false");
  await expect.element(next).toHaveAccessibleName(/Wave 3 of 3 · waits on Payment retries/);
  await expect.element(screen.getByText("part-b", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("part-a", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("part-c", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText(/wave 0/i)).not.toBeInTheDocument();

  await screen.rerender(content("active"));
  await expect.element(next).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("part-c", { exact: true })).toBeVisible();
  await screen.rerender(content("waiting"));
  await expect.element(next).toHaveAttribute("aria-expanded", "false");

  await next.click();
  await expect.element(next).toHaveAttribute("aria-expanded", "true");
  await active.click();
  await expect.element(active).toHaveAttribute("aria-expanded", "false");
  await screen.rerender(content("done"));
  await expect.element(next).toHaveAttribute("aria-expanded", "true");
  await expect.element(active).toHaveAttribute("aria-expanded", "false");
});

it("names a first waiting wave without inventing a predecessor", async () => {
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Account access", "waiting", [])] })),
  );
  await expect
    .element(
      screen.getByRole("button", { name: "Account access Wave 1 of 1 · waiting 0 of 0 settled" }),
    )
    .toHaveAttribute("aria-expanded", "false");
});

it("renders phase segments, MR links, cost and age from the part snapshot", async () => {
  await page.viewport(1000, 700);
  const current = part("part-a", {
    status: "running",
    phases: [
      { id: "phase-a", name: "Account access", state: "done", attempt: 1 },
      { id: "phase-b", name: "Payment retries", state: "running", attempt: 1 },
      { id: "phase-c", name: "Receipt history", state: "pending", attempt: null },
    ],
    mergeRequest: { ref: "acme/app!12", number: 12, url: mrUrl },
    cost: { usd: 1.25, state: "estimated" },
    lastEventAt: "2026-11-21T09:03:00Z",
  });
  await using screen = await render(
    screenFor(
      board({
        waves: [wave(1, "Payment retries", "active", [current, part("part-b")])],
      }),
    ),
  );
  await expect
    .element(screen.getByText("Phase 2 of 3 · Payment retries", { exact: true }))
    .toBeVisible();
  const progress = screen.getByRole("img", { name: "1 of 3 phases done" });
  await expect.element(progress.getByText("1/3", { exact: true })).toBeVisible();
  expect(
    Array.from(
      progress.element().querySelectorAll('span[class*="transition-colors"]'),
      (segment) => segment.className,
    ),
  ).toEqual([
    expect.stringContaining("bg-foreground/60"),
    expect.stringContaining("bg-info"),
    expect.stringContaining("bg-muted-foreground/22"),
  ]);
  const link = screen.getByRole("link", { name: "!12" });
  await expect.element(link).toHaveAttribute("href", mrUrl);
  await expect.element(link).toHaveAttribute("target", "_blank");
  await expect.element(link).toHaveAttribute("rel", "noreferrer");
  await expect.element(screen.getByText("~$1.25 · 2m", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Not split", { exact: true })).not.toBeInTheDocument();
});

it.each([
  [0, null, "Gate failed"],
  [1, 1, "One gate check failing"],
  [2, 2, "2 gate checks failing · attempt 2"],
] as const)(
  "words a gate failure with %i failed checks and attempt %s",
  async (count, attempt, status) => {
    await page.viewport(1000, 700);
    const failed = part("part-a", {
      status: "gate-fail",
      phases: [{ id: "phase-a", name: "Account access", state: "done", attempt }],
      gate: {
        state: "failed",
        at: asOf,
        checks: [
          ...Array.from({ length: count }, (_, index) => ({
            id: `check-${index}`,
            state: "fail" as const,
            summary: "Payment retries",
          })),
          { id: "check-pass", state: "pass", summary: "Account access" },
        ],
      },
    });
    await using screen = await render(
      screenFor(board({ waves: [wave(1, "Account access", "active", [failed])] })),
    );
    await expect.element(screen.getByText(status, { exact: true })).toBeVisible();
    await expect.element(screen.getByText("MR after gate", { exact: true })).toBeVisible();
  },
);

it.each([
  ["planned", "Planned", "circle"],
  ["briefed", "Briefed", "file-text"],
  ["specced", "Spec written", "circle-dot-dashed"],
  ["queued", "Up next", "clock"],
  ["running", "Running", "circle-dashed"],
  ["gating", "Running the gate", "shield-ellipsis"],
  ["gate-fail", "Gate failed", "circle-alert"],
  ["gate-pass", "Gate passed", "shield-check"],
  ["mr-open", "MR open", "git-pull-request-arrow"],
  ["merged", "Merged", "circle-check"],
] satisfies ReadonlyArray<readonly [PluginInitiativePart["status"], string, string]>)(
  "prints the %s status text and icon",
  async (status, label, iconName) => {
    await page.viewport(1000, 700);
    const row = part("part-a", { status });
    await using screen = await render(
      screenFor(board({ waves: [wave(1, "Account access", "active", [row])] })),
    );
    const group = screen.getByRole("group", { name: `part-a, ${label}` });
    expect(group.element().querySelector(`svg.lucide-${iconName}`)).toBeVisible();
    expect(group.getByText(label, { exact: true }).element()).toBeVisible();
  },
);

it.each([
  ["a failed gate", { status: "gate-fail" }, "Gate failed"],
  [
    "a failed phase",
    {
      status: "running",
      phases: [{ id: "phase-a", name: "Account access", state: "failed", attempt: 1 }],
    },
    "Phase 1 of 1 · Account access failed",
  ],
] satisfies ReadonlyArray<readonly [string, Partial<PluginInitiativePart>, string]>)(
  "shows %s as an error badge carrying the status words",
  async (_name, overrides, label) => {
    await page.viewport(1000, 700);
    await using screen = await render(
      screenFor(
        board({ waves: [wave(1, "Account access", "active", [part("part-a", overrides)])] }),
      ),
    );
    const badge = screen
      .getByRole("group", { name: `part-a, ${label}` })
      .getByText(label, { exact: true });
    await expect.element(badge).toBeVisible();
    const element = badge.element().closest('[data-slot="badge"]');
    expect(element).not.toBeNull();
    expect(element).toHaveClass("text-destructive-foreground");
  },
);

it.each(["planned", "running", "merged"] as const)(
  "shows a %s part with no failure as plain text, not a badge",
  async (status) => {
    await page.viewport(1000, 700);
    await using screen = await render(
      screenFor(
        board({
          waves: [
            wave(1, "Account access", "active", [
              part("part-a", {
                status,
                phases: [{ id: "phase-a", name: "Account access", state: "done", attempt: 1 }],
              }),
            ]),
          ],
        }),
      ),
    );
    const group = screen.getByRole("group", { name: /^part-a, / });
    await expect.element(group).toBeVisible();
    expect(group.element().querySelector('[data-slot="badge"]')).toBeNull();
  },
);

const closeTarget = (overrides: Partial<CloseDialogTarget> = {}): CloseDialogTarget => ({
  environmentLabel: null,
  slug: "alpha",
  title: "Alpha",
  kind: "done",
  suggested: null,
  checkout: "/repo/alpha",
  pairOpen: true,
  interactive: true,
  ...overrides,
});

async function renderCloseDialog(target: CloseDialogTarget) {
  return render(
    <CloseInitiativeDialog
      target={target}
      onOpenChange={() => undefined}
      submit={() => Promise.resolve({ type: "unknown" })}
    />,
  );
}

it("explains each outcome under its radio in the close dialog", async () => {
  await using _screen = await renderCloseDialog(closeTarget());
  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await expect
    .element(
      dialog.getByRole("radio", {
        name: /^Verified\s*The result was used\. The evidence is recorded\.$/,
      }),
    )
    .toBeVisible();
  await expect
    .element(
      dialog.getByRole("radio", {
        name: /^Unverified\s*Finished, but the result has not been used yet\.$/,
      }),
    )
    .toBeVisible();
});

it("says where a close is recorded and how to reopen it, without promising a button", async () => {
  await using _screen = await renderCloseDialog(closeTarget({ slug: "alpha" }));
  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await expect
    .element(
      dialog.getByText(
        "Closing is recorded in the dispatch ledger. To reopen it, run dp initiative reopen alpha.",
        { exact: true },
      ),
    )
    .toBeVisible();
  await expect.element(dialog.getByText(/can't be undone/)).not.toBeInTheDocument();
});

it("explains a drop in the drop dialog, which offers no outcome choice", async () => {
  await using _screen = await renderCloseDialog(closeTarget({ kind: "dropped" }));
  const dialog = page.getByRole("dialog", { name: "Drop Alpha?" });
  await expect
    .element(
      dialog.getByText("Dropped: the work was abandoned. The review check is skipped.", {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect.element(dialog.getByRole("radio")).not.toBeInTheDocument();
});

it.each(["done", "dropped"] as const)(
  "leaves --reason out of the %s dialog's command preview until a note is typed",
  async (kind) => {
    await using _screen = await renderCloseDialog(closeTarget({ kind }));
    const dialog = page.getByRole("dialog", {
      name: kind === "done" ? "Close Alpha?" : "Drop Alpha?",
    });
    const preview = dialog.getByText(/dp pair close alpha --abandon/);
    await expect.element(preview).toBeVisible();
    await expect.element(dialog.getByText(/--reason/)).not.toBeInTheDocument();
    await dialog.getByRole("textbox").fill("superseded by beta");
    await expect.element(dialog.getByText(/--reason=superseded by beta/)).toBeVisible();
    await dialog.getByRole("textbox").fill("   ");
    await expect.element(dialog.getByText(/--reason/)).not.toBeInTheDocument();
  },
);

it.each(["done", "dropped"] as const)(
  "wraps the %s dialog's command block and shows the whole checkout path",
  async (kind) => {
    const checkout = `/home/me/${"nested-workspace-directory/".repeat(8)}checkout`;
    await using _screen = await renderCloseDialog(closeTarget({ kind, checkout }));
    const dialog = page.getByRole("dialog", {
      name: kind === "done" ? "Close Alpha?" : "Drop Alpha?",
    });
    await expect.element(dialog).toBeVisible();
    const block = dialog.element().querySelector("pre");
    expect(block).not.toBeNull();
    expect(block?.textContent).toContain(`--dir=${checkout}`);
    expect(block?.scrollWidth).toBeLessThanOrEqual(block?.clientWidth ?? 0);
  },
);

it("keeps a ref-only MR as text and shows a positive cost without an event age", async () => {
  await page.viewport(1000, 700);
  const row = part("part-a", {
    status: "mr-open",
    mergeRequest: { ref: "acme/app!12", number: null, url: null },
    cost: { usd: 2, state: "incomplete" },
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Account access", "active", [row])] })),
  );
  await expect.element(screen.getByText("acme/app!12", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "acme/app!12" })).not.toBeInTheDocument();
  await expect.element(screen.getByText("$2.00+", { exact: true })).toBeVisible();
});

it("re-enters the icon and tint for status changes only, including a return to the first status", async () => {
  const content = (status: PluginInitiativePart["status"], lastEventAt: string | null = null) =>
    screenFor(
      board({
        waves: [wave(1, "Account access", "active", [part("part-a", { status, lastEventAt })])],
      }),
    );
  await using screen = await render(content("running"));
  const initialRow = screen.getByRole("group", { name: "part-a, Running" });
  const initialIcon = initialRow.element().querySelector("svg");
  const tintSelector = '[class*="starting:opacity-100"]';
  expect(initialRow.element().querySelector(tintSelector)).toBeNull();

  await screen.rerender(content("gating"));
  const gatingRow = screen.getByRole("group", { name: "part-a, Running the gate" });
  const icon = gatingRow.element().querySelector("svg");
  const tint = gatingRow.element().querySelector(tintSelector);
  expect(icon).not.toBe(initialIcon);
  expect(icon).toHaveClass("motion-safe:starting:opacity-0", "motion-safe:starting:scale-50");
  expect(icon && getComputedStyle(icon).transitionDuration).toBe("0.15s");
  expect(tint && getComputedStyle(tint).transitionDuration).toBe("1s");

  await screen.rerender(content("gating", asOf));
  expect(gatingRow.element().querySelector("svg")).toBe(icon);
  expect(gatingRow.element().querySelector(tintSelector)).toBe(tint);

  await screen.rerender(content("running", asOf));
  expect(initialRow.element().querySelector("svg")).not.toBe(icon);
  const returnedTint = initialRow.element().querySelector(tintSelector);
  expect(returnedTint).toBeInstanceOf(HTMLSpanElement);
  expect(returnedTint).not.toBe(tint);
});

it("changes the status icon without a transition or tint when reduced motion is preferred", async () => {
  const content = (status: PluginInitiativePart["status"]) =>
    screenFor(
      board({ waves: [wave(1, "Account access", "active", [part("part-a", { status })])] }),
    );
  await using screen = await render(content("queued"));
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await using _preference = {
    [Symbol.asyncDispose]: async () => {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  await screen.rerender(content("merged"));
  const row = screen.getByRole("group", { name: "part-a, Merged" }).element();
  const icon = row.querySelector("svg.lucide-circle-check");
  const tint = row.querySelector('[class*="starting:opacity-100"]');
  expect(icon).toBeVisible();
  expect(icon && getComputedStyle(icon).transitionProperty).toBe("none");
  expect(icon && getComputedStyle(icon).opacity).toBe("1");
  expect(tint && getComputedStyle(tint).display).toBe("none");
});

function partDetails(overrides: Partial<PluginInitiativePart> = {}) {
  return part("part-a", {
    title: "Checkout retries",
    wave: 2,
    status: "running",
    branch: "checkout-retries",
    mergeRequest: { ref: "acme/app!12", number: 12, url: mrUrl },
    startedAt: "2026-11-21T09:00:00Z",
    lastEventAt: "2026-11-21T09:03:00Z",
    cost: { usd: 1.25, state: "estimated" },
    phases: [
      { id: "phase-a", name: "Account access", state: "done", attempt: 1 },
      { id: "phase-b", name: "Payment retries", state: "running", attempt: 2 },
      { id: "phase-c", name: "Receipt history", state: "stale", attempt: null },
      { id: "phase-d", name: "Order history", state: "stale", attempt: null },
      { id: "phase-e", name: "Receipt emails", state: "pending", attempt: null },
      { id: "phase-f", name: "Order emails", state: "failed", attempt: 0 },
    ],
    gate: {
      state: "failed",
      at: asOf,
      checks: [
        { id: "typecheck", state: "pass", summary: "Types match" },
        { id: "tests", state: "fail", summary: "One retry timed out" },
      ],
    },
    ...overrides,
  });
}

function sheetBoard(
  parts: ReadonlyArray<PluginInitiativePart>,
  status: InitiativeBoardView["status"] = "ready",
) {
  return screenFor(board({ waves: [wave(2, "Checkout", "active", parts)] }, status));
}

it("opens the selected row's sheet with details, phases, attempts and gate check summaries", async () => {
  await using screen = await render(sheetBoard([part("part-b"), partDetails()]));
  const row = screen.getByRole("button", {
    name: "Checkout retries, Phase 2 of 6 · Payment retries · phase 6 failed. Open details",
    exact: true,
  });
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).not.toBeInTheDocument();
  await row.click();
  await expect
    .element(dialog)
    .toHaveAccessibleDescription(
      "Wave 2 · Checkout · Phase 2 of 6 · Payment retries · phase 6 failed",
    );
  for (const [label, value] of [
    ["Branch", "checkout-retries"],
    ["Merge request", "!12"],
    ["Started", "5m ago"],
    ["Last activity", "2m ago"],
    ["Cost", "~$1.25"],
  ] as const) {
    const term = dialog.getByText(label, { exact: true });
    await expect.element(term).toBeVisible();
    expect(term.element().nextElementSibling?.textContent).toBe(value);
  }
  for (const [label, href] of [
    ["!12", mrUrl],
    ["Open MR", mrUrl],
  ] as const) {
    const link = dialog.getByRole("link", { name: label, exact: true });
    await expect.element(link).toHaveAttribute("href", href);
    await expect.element(link).toHaveAttribute("target", "_blank");
    await expect.element(link).toHaveAttribute("rel", "noreferrer");
  }
  await expect.element(dialog.getByText("Phases · 1 of 6 done", { exact: true })).toBeVisible();
  for (const [phase, state] of [
    ["Account access", "Done · attempt 1"],
    ["Payment retries", "Running · attempt 2"],
    ["Receipt history", "Next"],
    ["Order history", "Stale"],
    ["Receipt emails", "Pending"],
    ["Order emails", "Failed · attempt 0"],
  ] as const) {
    await expect.element(dialog.getByText(phase, { exact: true })).toBeVisible();
    expect(dialog.getByText(phase, { exact: true }).element().nextElementSibling?.textContent).toBe(
      state,
    );
  }
  await expect.element(dialog.getByText("Gate · failed · 1m ago", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("No check details yet")).not.toBeInTheDocument();
  for (const [check, summary, state, icon] of [
    ["typecheck", "Types match", "Passed", "circle-check"],
    ["tests", "One retry timed out", "Failed", "circle-x"],
  ] as const) {
    await expect.element(dialog.getByText(summary, { exact: true })).toBeVisible();
    const label = dialog.getByText(check, { exact: true }).element();
    expect(label.nextElementSibling).toHaveTextContent(summary);
    const stateIcon = dialog.getByRole("img", { name: state, exact: true });
    await expect.element(stateIcon).toHaveClass(`lucide-${icon}`);
    expect(label.parentElement?.previousElementSibling).toBe(stateIcon.element());
  }
});

it("closes the sheet and returns focus to its row on Escape and on Close", async () => {
  await using screen = await render(sheetBoard([part("part-b"), partDetails()]));
  const row = screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ });
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await row.click();
  await expect.element(dialog.getByRole("link", { name: "!12" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(row).toHaveFocus();

  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(row).toHaveFocus();
});

it("copies the displayed branch from the sheet", async () => {
  await using screen = await render(sheetBoard([partDetails({ mergeRequest: null })]));
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await dialog.getByRole("button", { name: "Copy branch" }).click();
  await expect.element(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(write.mock.calls).toEqual([["checkout-retries"]]);
  await expect.element(dialog.getByRole("link", { name: "Open MR" })).not.toBeInTheDocument();
});

it("offers Open MR without a branch and uses the ref when the request has no number", async () => {
  const row = partDetails({
    branch: null,
    mergeRequest: { ref: "acme/app!12", number: null, url: mrUrl },
  });
  await using screen = await render(sheetBoard([row]));
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect
    .element(dialog.getByRole("link", { name: "acme/app!12" }))
    .toHaveAttribute("href", mrUrl);
  await expect
    .element(dialog.getByRole("link", { name: "Open MR" }))
    .toHaveAttribute("href", mrUrl);
  await expect.element(dialog.getByRole("button", { name: "Copy branch" })).not.toBeInTheDocument();
});

it("opens from the row surface and keeps the row's MR link independently clickable", async () => {
  await page.viewport(1000, 700);
  await using screen = await render(sheetBoard([partDetails()]));
  const link = screen.getByRole("link", { name: "!12" });
  const clicked = vi.fn((event: Event) => event.preventDefault());
  link.element().addEventListener("click", clicked, { once: true });
  await link.click();
  expect(clicked).toHaveBeenCalledOnce();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).not.toBeInTheDocument();

  await screen.getByRole("group", { name: /^Checkout retries, Phase 2 of 6/ }).click();
  await expect.element(dialog).toBeVisible();
});

it("updates the open sheet with the selected part and closes it when that part leaves", async () => {
  await using screen = await render(sheetBoard([partDetails(), part("part-b")]));
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).toBeVisible();
  const failed = partDetails({ status: "gate-fail", wave: 3, branch: "checkout-retries-v2" });
  await screen.rerender(screenFor(board({ waves: [wave(3, "Payments", "active", [failed])] })));
  await expect
    .element(dialog)
    .toHaveAccessibleDescription("Wave 3 · Payments · One gate check failing · attempt 2");
  await expect.element(dialog.getByText("checkout-retries-v2", { exact: true })).toBeVisible();
  await expect
    .element(dialog.getByText("checkout-retries", { exact: true }))
    .not.toBeInTheDocument();

  await screen.rerender(sheetBoard([part("part-b")]));
  await expect.element(dialog).not.toBeInTheDocument();
  await screen.rerender(sheetBoard([partDetails(), part("part-b")]));
  await expect.element(dialog).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "part-b, Planned. Open details" }).click();
  await expect.element(page.getByRole("dialog", { name: "part-b" })).toBeVisible();
});

it("explains what is still missing for an unsplit planned part without empty sections or actions", async () => {
  await using screen = await render(
    sheetBoard([part("part-a", { title: "", cost: { usd: 0, state: "exact" } })]),
  );
  await screen.getByRole("button", { name: "part-a, Planned. Open details" }).click();
  const dialog = page.getByRole("dialog", { name: "part-a" });
  await expect.element(dialog).toHaveAccessibleDescription("Wave 2 · Checkout · Planned");
  for (const label of [
    "Created when the part starts",
    "Opens after the gate passes",
    "Not started",
    "No activity yet",
    "Nothing spent yet",
  ]) {
    await expect.element(dialog.getByText(label, { exact: true })).toBeVisible();
  }
  await expect.element(dialog.getByText(/^Phases ·/)).not.toBeInTheDocument();
  await expect.element(dialog.getByText(/^Gate ·/)).not.toBeInTheDocument();
  await expect.element(dialog.getByRole("button", { name: "Copy branch" })).not.toBeInTheDocument();
  await expect.element(dialog.getByRole("link", { name: "Open MR" })).not.toBeInTheDocument();
  await expect.element(dialog.getByRole("button", { name: "Close" })).toBeVisible();
  expect(dialog.element().querySelector('[data-slot="sheet-footer"]')).toBeNull();
});

it.each([
  ["gate-pass", null, "None"],
  ["mr-open", { ref: "acme/app!12", number: 12, url: null }, "acme/app!12"],
  ["mr-open", null, "None"],
  ["merged", null, "None"],
] satisfies ReadonlyArray<
  readonly [PluginInitiativePart["status"], PluginInitiativePart["mergeRequest"], string]
>)("shows the MR detail for a %s part without an MR URL", async (status, mergeRequest, label) => {
  await using screen = await render(sheetBoard([part("part-a", { status, mergeRequest })]));
  await screen.getByRole("button", { name: /^part-a, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "part-a" });
  await expect.element(dialog.getByText(label, { exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("link")).not.toBeInTheDocument();
});

it("uses missing-time labels for invalid timestamps carried by a snapshot", async () => {
  const row = part("part-a", {
    startedAt: "invalid",
    lastEventAt: "",
    gate: { state: "passed", at: "invalid", checks: [] },
  });
  await using screen = await render(sheetBoard([row]));
  await screen.getByRole("button", { name: "part-a, Planned. Open details" }).click();
  const dialog = page.getByRole("dialog", { name: "part-a" });
  await expect.element(dialog.getByText("Not started", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("No activity yet", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Gate · passed", { exact: true })).toBeVisible();
});

it("keeps the open sheet on the last snapshot while updates are paused and refreshes on recovery", async () => {
  const row = partDetails();
  await using screen = await render(sheetBoard([row]));
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).toBeVisible();
  await screen.rerender(sheetBoard([row], "unavailable"));
  const paused = screen.getByText("Updates paused: showing the board as of 1m ago");
  await expect.element(paused).toBeVisible();
  await expect.element(dialog.getByText("checkout-retries", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("One retry timed out", { exact: true })).toBeVisible();

  await screen.rerender(sheetBoard([{ ...row, branch: "checkout-retries-v2" }]));
  await expect.element(paused).not.toBeInTheDocument();
  await expect.element(dialog.getByText("checkout-retries-v2", { exact: true })).toBeVisible();
});

it("offers no row to open while a board is loading, even with a previous snapshot", async () => {
  await using screen = await render(sheetBoard([partDetails()], "loading"));
  const row = screen.getByRole("button", { name: /Open details$/ });
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await screen.rerender(sheetBoard([partDetails()]));
  await row.click();
  await expect.element(page.getByRole("dialog", { name: "Checkout retries" })).toBeVisible();
  await screen.rerender(sheetBoard([partDetails()], "loading"));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(row).not.toBeInTheDocument();
});

it.each([
  ["running", now, "Gate · running · just now"],
  ["passed", null, "Gate · passed"],
  ["failed", asOf, "Gate · failed · 1m ago"],
] as const)("shows a %s gate with no check details", async (state, at, label) => {
  const row = part("part-a", { gate: { state, at, checks: [] } });
  await using screen = await render(sheetBoard([row]));
  await screen.getByRole("button", { name: "part-a, Planned. Open details" }).click();
  const dialog = page.getByRole("dialog", { name: "part-a" });
  await expect.element(dialog.getByText(label, { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("No check details yet", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText(/^Phases ·/)).not.toBeInTheDocument();
  await expect.element(dialog.getByRole("list")).not.toBeInTheDocument();
});

it("opens the sheet without a transition under reduced motion", async () => {
  await using screen = await render(sheetBoard([partDetails()]));
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await using _preference = {
    [Symbol.asyncDispose]: async () => {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).toBeVisible();
  expect(getComputedStyle(dialog.element()).transitionProperty).toBe("none");
});

function decision(overrides: Partial<InitiativeNeedsYouItem> = {}): InitiativeNeedsYouItem {
  return {
    cardId: "dispatch.decision:alpha#decision-a",
    decisionId: "decision-a",
    kind: "scope",
    question: "Continue checkout?",
    part: "part-a",
    options: [
      { key: "keep", label: "Keep checkout", recommended: true },
      { key: "skip", label: "Skip checkout", recommended: false },
    ],
    defaultKey: null,
    applyAfter: null,
    protection: null,
    needsPerson: true,
    raisedAt: asOf,
    threadId: ThreadId.make("thread-a"),
    answerableInPlace: true,
    ...overrides,
  };
}

function anotherDecision(): InitiativeNeedsYouItem {
  return decision({
    cardId: "dispatch.decision:alpha#decision-b",
    decisionId: "decision-b",
    question: "Continue receipts?",
    part: "part-b",
    threadId: ThreadId.make("thread-b"),
    options: [{ key: "keep", label: "Keep receipts", recommended: true }],
  });
}

type AnswerResult = ReturnType<typeof pluginCardsRpc.answerPluginDecision.run>;

function setup({ canAnswer = true }: { canAnswer?: boolean } = {}) {
  const stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  stack.use(
    vi
      .spyOn(pluginCardsRpc.answerPluginDecision, "permissionAtom")
      .mockReturnValue(Atom.make(canAnswer)),
  );
  const calls: Array<PromiseWithResolvers<AnswerResult>> = [];
  const answer = stack.use(
    vi.spyOn(pluginCardsRpc.answerPluginDecision, "run").mockImplementation(() => {
      const call = Promise.withResolvers<AnswerResult>();
      calls.push(call);
      return Effect.flatten(Effect.promise(() => call.promise));
    }),
  );

  const ui = (
    items: ReadonlyArray<InitiativeNeedsYouItem>,
    time = now,
    showBoard = true,
    extra: Pick<Partial<PluginInitiativeBoard>, "headline"> & {
      status?: InitiativeBoardView["status"];
    } = {},
  ) => (
    <RegistryContext.Provider value={registry}>
      <ToastProvider>
        {showBoard ? (
          <InitiativeBoard
            environmentId={environmentId}
            view={{
              ...board(
                {
                  waves: [
                    wave(1, "Checkout", "active", [
                      part("part-a", { title: "Checkout retries" }),
                      part("part-b", { title: "Receipt history" }),
                    ]),
                  ],
                  needsYou: items,
                  ...(extra.headline ? { headline: extra.headline } : {}),
                },
                extra.status,
              ),
              needsYou: items,
            }}
            now={time}
          />
        ) : null}
      </ToastProvider>
    </RegistryContext.Provider>
  );

  return { ui, answer, calls, [Symbol.dispose]: () => stack.dispose() };
}

it("lists the primary option last in every decision row", async () => {
  using env = setup();
  const leading = decision();
  const trailing = decision({
    cardId: "dispatch.decision:alpha#decision-b",
    question: "Continue receipts?",
    options: [
      { key: "pause", label: "Pause receipts", recommended: false },
      { key: "keep", label: "Keep receipts", recommended: true },
    ],
  });
  await using screen = await render(env.ui([leading, trailing]));
  const buttons = screen.getByRole("region", { name: "Needs you" }).getByRole("button").all();
  expect(buttons.map((button) => button.element().textContent)).toStrictEqual([
    "Skip checkout",
    "Keep checkout",
    "Pause receipts",
    "Keep receipts",
  ]);
});

it("words the headline from the decisions still unanswered, then falls back to the board's next headline", async () => {
  using env = setup();
  const headline = { kind: "needs-you", decisions: 2, part: "part-a" } as const;
  await using screen = await render(
    env.ui([decision(), anotherDecision()], now, true, { headline }),
  );
  using _timers = fakeTimers();
  const group = screen.getByRole("region", { name: "Needs you" });
  const toast = page.getByRole("region", { name: "Notifications" });
  await expect
    .element(
      screen.getByText("2 decisions need your answer, the oldest from Checkout retries.", {
        exact: true,
      }),
    )
    .toBeVisible();

  await group.getByRole("button", { name: "Keep checkout" }).click();
  await expect
    .element(
      screen.getByText("A decision from Receipt history needs your answer.", { exact: true }),
    )
    .toBeVisible();

  await group.getByRole("button", { name: "Keep receipts" }).click();
  await expect
    .element(screen.getByText("Waiting for the next wave to open.", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText(/0 decisions/)).not.toBeInTheDocument();

  await toast.getByRole("button", { name: "Undo" }).first().click();
  await expect.element(screen.getByText(/^A decision from .* needs your answer\.$/)).toBeVisible();
});

it("turns answering off while the board is paused", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision()], now, true, { status: "unavailable" }));
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect.element(group.getByRole("button", { name: "Keep checkout" })).toBeDisabled();
  await expect.element(group.getByRole("button", { name: "Skip checkout" })).toBeDisabled();
  await screen.rerender(env.ui([decision()]));
  await expect.element(group.getByRole("button", { name: "Keep checkout" })).toBeEnabled();
});

it.each([
  ["2026-11-21T09:04:00Z", "Checkout retries · Continues with Skip checkout in 2 minutes"],
  ["2026-11-21T09:05:00Z", "Checkout retries · Continues with Skip checkout in 1 minute"],
  ["2026-11-21T09:05:59Z", "Checkout retries · Continues with Skip checkout in 1 minute"],
  ["2026-11-21T09:06:00Z", "Checkout retries · Continuing with Skip checkout"],
  ["2026-11-21T09:06:01Z", "Checkout retries · Continuing with Skip checkout"],
])("lists the open decision with the correct countdown at %s", async (time, detail) => {
  using env = setup();
  await using screen = await render(
    env.ui([decision({ applyAfter: "2026-11-21T09:06:00Z", defaultKey: "skip" })], time),
  );
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect.element(group.getByText("1", { exact: true })).toBeVisible();
  await expect.element(group.getByText("Continue checkout?")).toBeVisible();
  await expect.element(group.getByText(detail, { exact: true })).toBeVisible();
  await expect
    .element(group.getByRole("button", { name: "Keep checkout" }))
    .toHaveClass("border-primary");
  await expect
    .element(group.getByRole("button", { name: "Skip checkout" }))
    .toHaveClass("border-input");
});

it.each([
  { applyAfter: null, defaultKey: "skip" },
  { applyAfter: "2026-11-21T09:06:00Z", defaultKey: null },
  { applyAfter: "2026-11-21T09:06:00Z", defaultKey: "unknown" },
])(
  "omits the countdown without a deadline and a matching default option ($applyAfter, $defaultKey)",
  async (overrides) => {
    using env = setup();
    await using screen = await render(env.ui([decision(overrides)]));
    const group = screen.getByRole("region", { name: "Needs you" });
    await expect.element(group.getByText("Checkout retries", { exact: true })).toBeVisible();
    await expect.element(group.getByText(/Continues|Continuing/)).not.toBeInTheDocument();
  },
);

it("shows the question without buttons or a countdown when there are no options", async () => {
  using env = setup();
  await using screen = await render(
    env.ui([decision({ options: [], applyAfter: "2026-11-21T09:06:00Z", defaultKey: "skip" })]),
  );
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect.element(group.getByText("Continue checkout?")).toBeVisible();
  await expect.element(group.getByText("Checkout retries", { exact: true })).toBeVisible();
  await expect.element(group.getByRole("button")).not.toBeInTheDocument();
});

it("undoes only the picked decision and never sends it", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision(), anotherDecision()]));
  using _timers = fakeTimers();
  const group = screen.getByRole("region", { name: "Needs you" });
  const question = group.getByText("Continue checkout?");
  await expect.element(group.getByText("2", { exact: true })).toBeVisible();

  await group.getByRole("button", { name: "Keep checkout" }).click();
  await expect.element(question).not.toBeInTheDocument();
  await expect.element(group.getByText("Continue receipts?")).toBeVisible();
  await expect.element(group.getByText("1", { exact: true })).toBeVisible();
  const toast = page.getByRole("region", { name: "Notifications" });
  await expect.element(toast.getByText("Answered: Keep checkout")).toBeVisible();
  await expect.element(toast.getByText("Continue checkout?")).toBeVisible();
  expect(env.answer).not.toHaveBeenCalled();

  const undo = toast.getByRole("button", { name: "Undo" });
  await expect.element(undo).toHaveClass("border-input");
  await undo.click();
  await expect.element(question).toBeVisible();
  await expect.element(group.getByText("2", { exact: true })).toBeVisible();
  await act(() => vi.advanceTimersByTime(6000));
  expect(env.answer).not.toHaveBeenCalled();
});

it("sends only after the six-second window and keeps the decision hidden through success", async () => {
  using env = setup();
  const item = decision();
  await using screen = await render(env.ui([item]));
  using _timers = fakeTimers();
  const group = screen.getByRole("region", { name: "Needs you" });

  await clickWithFakeTimers(screen.getByRole("button", { name: "Skip checkout" }));
  await act(() => vi.advanceTimersByTime(5999));
  expect(env.answer).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(1));
  expect(env.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: {
      threadId: ThreadId.make("thread-a"),
      cardId: "dispatch.decision:alpha#decision-a",
      optionKey: "skip",
    },
  });
  await expect.element(group).not.toBeInTheDocument();

  await screen.rerender(env.ui([{ ...item }]));
  await expect.element(group).not.toBeInTheDocument();
  await act(() => env.calls[0]!.resolve(Effect.succeed({ delivery: "started" })));
  await expect.element(group).not.toBeInTheDocument();
  await screen.rerender(env.ui([]));
  await expect.element(group).not.toBeInTheDocument();
  expect(env.answer).toHaveBeenCalledTimes(1);
});

it("sends once when dismissed without Undo after leaving the board", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision()]));
  using _timers = fakeTimers();

  await screen.getByRole("button", { name: "Keep checkout" }).click();
  await screen.rerender(env.ui([], now, false));
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  expect(env.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: {
      threadId: ThreadId.make("thread-a"),
      cardId: "dispatch.decision:alpha#decision-a",
      optionKey: "keep",
    },
  });
  await act(() => env.calls[0]!.resolve(Effect.succeed({ delivery: "started" })));
  await act(() => vi.advanceTimersByTime(6000));
  expect(env.answer).toHaveBeenCalledTimes(1);
});

it.each([
  {
    result: Effect.fail(new PluginCardError({ reason: "dp-failed" })),
    description: "Couldn't record your answer.",
    latest: "still open",
  },
  {
    result: Effect.interrupt,
    description: "Check the decision in its chat.",
    latest: "answered",
  },
] satisfies ReadonlyArray<{ result: AnswerResult; description: string; latest: string }>)(
  "restores a failed answer and reflects a decision that is $latest on the next update",
  async ({ result, description, latest }) => {
    using env = setup();
    const item = decision();
    await using screen = await render(env.ui([item]));
    using _timers = fakeTimers();
    const group = screen.getByRole("region", { name: "Needs you" });

    await screen.getByRole("button", { name: "Keep checkout" }).click();
    await act(() => vi.advanceTimersByTime(6000));
    await expect.element(group).not.toBeInTheDocument();

    await act(() => env.calls[0]!.resolve(result));
    await expect.element(group.getByRole("button", { name: "Keep checkout" })).toBeVisible();
    const toast = page.getByRole("region", { name: "Notifications" });
    await expect.element(toast.getByText("Couldn't confirm your answer was sent")).toBeVisible();
    await expect.element(toast.getByText(description, { exact: true })).toBeVisible();

    if (latest === "still open") {
      await screen.rerender(env.ui([{ ...item, question: "Keep checkout retries?" }]));
      await expect.element(group.getByText("Keep checkout retries?")).toBeVisible();
      await expect.element(group.getByText("1", { exact: true })).toBeVisible();
    } else {
      await screen.rerender(env.ui([]));
      await expect.element(group).not.toBeInTheDocument();
    }
  },
);

it("settles two answers independently when their results arrive in reverse order", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision(), anotherDecision()]));
  using _timers = fakeTimers();
  const group = screen.getByRole("region", { name: "Needs you" });

  await group.getByRole("button", { name: "Keep checkout" }).click();
  await group.getByRole("button", { name: "Keep receipts" }).click();
  await act(() => vi.advanceTimersByTime(6000));
  expect(env.answer).toHaveBeenCalledTimes(2);
  expect(env.answer).toHaveBeenNthCalledWith(2, expect.anything(), {
    environmentId,
    input: {
      threadId: ThreadId.make("thread-b"),
      cardId: "dispatch.decision:alpha#decision-b",
      optionKey: "keep",
    },
  });

  await act(() => env.calls[1]!.resolve(Effect.succeed({ delivery: "started" })));
  await expect.element(group).not.toBeInTheDocument();
  await act(() =>
    env.calls[0]!.resolve(Effect.fail(new PluginCardError({ reason: "decision-closed" }))),
  );
  await expect.element(group.getByText("Continue checkout?")).toBeVisible();
  await expect.element(group.getByText("Continue receipts?")).not.toBeInTheDocument();
  await expect.element(group.getByText("1", { exact: true })).toBeVisible();
});

it.each(["outward", "always-ask"] as const)(
  "offers the chat for a decision with %s protection",
  async (protection) => {
    using env = setup();
    await using screen = await render(env.ui([decision({ protection, answerableInPlace: false })]));
    const group = screen.getByRole("region", { name: "Needs you" });
    await expect
      .element(
        group.getByText("Checkout retries · Asks for confirmation in its chat", { exact: true }),
      )
      .toBeVisible();
    await expect
      .element(group.getByRole("link", { name: "Open chat" }))
      .toHaveAttribute("href", "/env-a/thread-a");
    await expect.element(group.getByRole("button")).not.toBeInTheDocument();
  },
);

it("points back to the decision source when the chat is unknown", async () => {
  using env = setup();
  await using screen = await render(
    env.ui([decision({ threadId: null, answerableInPlace: false })]),
  );
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect.element(group.getByText("Answer it where it was asked")).toBeVisible();
  await expect.element(group.getByRole("button")).not.toBeInTheDocument();
  await expect.element(group.getByRole("link")).not.toBeInTheDocument();
});

it("offers the chat when the connection lacks answer permission", async () => {
  using env = setup({ canAnswer: false });
  await using screen = await render(env.ui([decision()]));
  const group = screen.getByRole("region", { name: "Needs you" });
  await expect
    .element(group.getByRole("link", { name: "Open chat" }))
    .toHaveAttribute("href", "/env-a/thread-a");
  await expect.element(group.getByRole("button")).not.toBeInTheDocument();
  await expect.element(group.getByText(/Asks for confirmation/)).not.toBeInTheDocument();
});

it("shows no Needs you group when there are no decisions", async () => {
  using env = setup();
  await using screen = await render(env.ui([]));
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Waiting for the next wave to open." }))
    .toBeVisible();
  await expect.element(screen.getByRole("region", { name: "Needs you" })).not.toBeInTheDocument();
});

const classTokens = (className: string) => className.split(/\s+/);
const badgeTokens = (variant: "default" | "error" | "success" | "warning" | "secondary") =>
  classTokens(
    (
      /class="([^"]*)"/.exec(renderToStaticMarkup(<Badge variant={variant} />))?.[1] ?? ""
    ).replaceAll("&amp;", "&"),
  );
const defaultBadgeTokens = new Set(badgeTokens("default"));

function isBadge(element: Element | null, variant: "error" | "success" | "warning" | "secondary") {
  if (element === null || element.getAttribute("data-slot") !== "badge") return false;
  const own = new Set(classTokens(element.getAttribute("class") ?? ""));
  return badgeTokens(variant)
    .filter((token) => !defaultBadgeTokens.has(token))
    .every((token) => own.has(token));
}

const badgeWithText = (root: Element, text: string) =>
  Array.from(root.querySelectorAll('[data-slot="badge"]')).find(
    (badge) => badge.textContent?.trim() === text,
  ) ?? null;

const minutesAgo = (minutes: number) => new Date(Date.parse(now) - minutes * 60_000).toISOString();

function pinClock() {
  vi.setSystemTime(Date.parse(now));
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}

function waitingDecision(id: string, slug: string): PluginLiveDecision {
  return {
    cardId: PluginCardId.make(`dispatch.decision:${id}`),
    decisionId: id,
    dir: "/work/checkout",
    kind: "choice",
    question: "Ship it?",
    initiative: slug,
    part: "part-a",
    threadId: null,
    needsPerson: true,
    waitsOnPerson: true,
    raisedAt: asOf,
    applyAfter: null,
  };
}

function connectOnly(...environmentIds: ReadonlyArray<EnvironmentId>) {
  return vi.spyOn(environments, "useConnectedEnvironmentIds").mockReturnValue([...environmentIds]);
}

it("sends two quick moves on one environment one after the other, the second at the revision the first reached", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _canMove = vi
    .spyOn(runsAtoms.moveBoardInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  type MoveResult = ReturnType<typeof runsAtoms.moveBoardInitiative.run>;
  const sent: Array<{
    readonly input: { readonly slug: string; readonly expectedRevision: number };
    readonly reply: PromiseWithResolvers<{ revision: number }>;
  }> = [];
  const arrivals = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  using _run = vi.spyOn(runsAtoms.moveBoardInitiative, "run").mockImplementation((_, value) => {
    const reply = Promise.withResolvers<{ revision: number }>();
    sent.push({ input: value.input, reply });
    arrivals[sent.length - 1]?.resolve();
    return Effect.promise(() => reply.promise) as MoveResult;
  });
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [
        liveInitiative("alpha", "Alpha"),
        liveInitiative("bravo", "Bravo"),
      ]),
    ]);
  const router = boardRouter("/board", true);
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const moveTo = async (title: string, column: string) => {
    await screen.getByRole("button", { name: `Actions for ${title}` }).click();
    await screen.getByRole("menuitem", { name: "Move to" }).click();
    await screen.getByRole("menuitem", { name: column, exact: true }).click();
  };

  await moveTo("Alpha", "Now");
  await moveTo("Bravo", "Later");
  await arrivals[0]!.promise;
  expect(sent.map(({ input }) => input.slug)).toEqual(["alpha"]);

  sent[0]!.reply.resolve({ revision: 4 });
  await arrivals[1]!.promise;
  expect(sent.map(({ input }) => [input.slug, input.expectedRevision])).toEqual([
    ["alpha", 3],
    ["bravo", 4],
  ]);
  sent[1]!.reply.resolve({ revision: 5 });
});

it("sorts cards with waiting decisions first within a section, more waiting first", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  const quiet = { ...liveInitiative("charlie", "Charlie"), lastLedgerEventAt: minutesAgo(1) };
  const one = { ...liveInitiative("alpha", "Alpha"), lastLedgerEventAt: minutesAgo(2) };
  const two = { ...liveInitiative("bravo", "Bravo"), lastLedgerEventAt: minutesAgo(3) };
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [quiet, one, two], {
      decisions: [
        waitingDecision("d1", "alpha"),
        waitingDecision("d2", "bravo"),
        waitingDecision("d3", "bravo"),
      ],
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const next = screen.getByRole("region", { name: "Next" });
  await expect.element(next.getByRole("link", { name: /^Charlie/ })).toBeVisible();
  const titles = next
    .getByRole("link")
    .elements()
    .map((link) => /^(Alpha|Bravo|Charlie)/.exec(link.textContent ?? "")?.[1]);
  expect(titles).toEqual(["Bravo", "Alpha", "Charlie"]);
});

it("marks a waiting decision count with an icon", async () => {
  using _connected = connectOnly(environmentId);
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")], {
      decisions: [waitingDecision("d1", "alpha")],
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const count = screen.getByText("1 decision waiting");
  await expect.element(count).toBeVisible();
  expect(count.element().querySelector("svg")).not.toBeNull();
});

it("shows a gate failure as an error badge", async () => {
  const failing = wave(1, "Account access", "active", [part("part-a", { status: "gate-fail" })]);
  await using screen = await render(screenFor(board({ waves: [failing] })));
  await expect.element(screen.getByText("Gate failed")).toBeVisible();
  expect(isBadge(badgeWithText(screen.container, "Gate failed"), "error")).toBe(true);
});

const failedThenRunning = [
  { id: "phase-a", name: "Schema", state: "failed", attempt: 2 },
  { id: "phase-b", name: "Parser", state: "done", attempt: null },
  { id: "phase-c", name: "Watcher", state: "running", attempt: null },
] as const satisfies PluginInitiativePart["phases"];

it("names the running phase in the part row and the recomputed headline when an earlier phase failed", async () => {
  await page.viewport(1000, 700);
  const running = part("part-a", {
    title: "Retry checkout",
    status: "running",
    phases: failedThenRunning,
  });
  await using screen = await render(
    screenFor(
      board({
        waves: [wave(1, "Payment retries", "active", [running])],
        headline: { kind: "needs-you", decisions: 1, part: "part-a" },
      }),
    ),
  );
  await expect
    .element(screen.getByText("Retry checkout is on phase 3 of 3.", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText(/^Phase 3 of 3 · Watcher/, { exact: false })).toBeVisible();
  await expect.element(screen.getByText(/Phase 1 of 3/)).not.toBeInTheDocument();
});

it("shows a phase's own number once in the part status", async () => {
  await page.viewport(1000, 700);
  const running = part("part-a", {
    status: "running",
    phases: [
      { id: "phase-a", name: "Phase 1 — Schema", state: "done", attempt: null },
      { id: "phase-b", name: "Phase 2 — Parser", state: "running", attempt: null },
    ],
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Payment retries", "active", [running])] })),
  );
  await expect.element(screen.getByText("Phase 2 of 2 · Parser", { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toMatch(/Phase 2 of 2 · Phase 2/);
});

it("keeps a differing number in a phase name", async () => {
  await page.viewport(1000, 700);
  const running = part("part-a", {
    status: "running",
    phases: [{ id: "phase-a", name: "Phase 2 — Parser", state: "running", attempt: null }],
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Payment retries", "active", [running])] })),
  );
  await expect
    .element(screen.getByText("Phase 1 of 1 · Phase 2 — Parser", { exact: true }))
    .toBeVisible();
});

it("says a running part's earlier phase failed, in visible text and in its accessible name, at mobile width", async () => {
  await page.viewport(390, 844);
  try {
    const running = part("part-a", {
      title: "Retry checkout",
      status: "running",
      phases: failedThenRunning,
    });
    await using screen = await render(
      screenFor(board({ waves: [wave(1, "Payment retries", "active", [running])] })),
    );
    const row = screen.getByRole("group", { name: /^Retry checkout, .*failed/ });
    await expect.element(row).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /^Retry checkout, .*failed.*Open details$/ }))
      .toBeVisible();
    await expect.element(row.getByText("Failed", { exact: true })).toBeVisible();
  } finally {
    await page.viewport(1000, 700);
  }
});

it("says a running part's earlier phase failed in the status text at desktop width", async () => {
  await page.viewport(1000, 700);
  const running = part("part-a", {
    title: "Retry checkout",
    status: "running",
    phases: failedThenRunning,
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Payment retries", "active", [running])] })),
  );
  await expect
    .element(screen.getByText("Phase 3 of 3 · Watcher · phase 1 failed", { exact: true }))
    .toBeVisible();
  expect(
    isBadge(badgeWithText(screen.container, "Phase 3 of 3 · Watcher · phase 1 failed"), "error"),
  ).toBe(true);
});

it("says a running part is on its failed phase when no phase is running", async () => {
  await page.viewport(1000, 700);
  const stuck = part("part-a", {
    status: "running",
    phases: [
      { id: "phase-a", name: "Schema", state: "done", attempt: null },
      { id: "phase-b", name: "Parser", state: "failed", attempt: 2 },
    ],
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Payment retries", "active", [stuck])] })),
  );
  await expect
    .element(screen.getByText("Phase 2 of 2 · Parser failed", { exact: true }))
    .toBeVisible();
});

it("starts a list row's meta with the count of failing parts", async () => {
  using _connected = connectOnly(environmentId);
  const alpha = liveInitiative("alpha", "Alpha");
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [
      {
        ...alpha,
        parts: [
          { id: "part-a", title: null, wave: 1, status: "gate-fail", threadIds: [] },
          { id: "part-b", title: null, wave: 1, status: "gate-fail", threadIds: [] },
          { id: "part-c", title: null, wave: 2, status: "merged", threadIds: [] },
        ],
      },
      liveInitiative("bravo", "Bravo"),
    ]),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const count = screen.getByText("2 parts failing", { exact: true });
  await expect.element(count).toBeVisible();
  expect(count.element().previousElementSibling).toBeNull();
  expect(count.element().querySelector("svg")).not.toBeNull();
  expect(count.element().nextElementSibling?.textContent).toBe("·");
  const bravo = screen.getByRole("link", { name: /^Bravo/ });
  await expect.element(bravo).toBeVisible();
  expect(bravo.element().textContent).not.toContain("failing");
});

it("offers no review view on the empty page", async () => {
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [])]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByText("No initiatives", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Review open initiatives" }))
    .not.toBeInTheDocument();
});

it("offers the review view while an open initiative exists", async () => {
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")])]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect
    .element(screen.getByRole("link", { name: "Review open initiatives" }))
    .toHaveAttribute("href", "/board?view=review");
});

it("shows closed rows with their outcome as a badge and no review view", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  const closedAt = minutesAgo(60);
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [], {
      closedInitiatives: [
        {
          slug: "billing",
          title: "Billing",
          outcome: "verified",
          closedAt,
          note: null,
          repoRoots: [],
        },
        {
          slug: "ledger",
          title: "Ledger",
          outcome: "unverified",
          closedAt,
          note: null,
          repoRoots: [],
        },
        {
          slug: "legacy",
          title: "Legacy",
          outcome: "dropped",
          closedAt,
          note: "superseded",
          repoRoots: [],
        },
      ],
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const expected = [
    ["Done", "Billing", "Verified", "success"],
    ["Done", "Ledger", "Unverified", "warning"],
    ["Dropped", "Legacy", "Dropped", "secondary"],
  ] as const;
  for (const name of ["Done", "Dropped"]) {
    const toggle = screen
      .getByRole("region", { name })
      .getByRole("button", { name: new RegExp(`^${name}`) });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
  }
  for (const [section, title, outcome, variant] of expected) {
    const region = screen.getByRole("region", { name: section });
    const row = region.getByRole("link", { name: new RegExp(`^${title}`) });
    await expect.element(row).toBeVisible();
    const container = row.element().closest("li, div") ?? row.element();
    const badge = badgeWithText(container, outcome);
    expect(isBadge(badge, variant)).toBe(true);
  }
  await expect
    .element(screen.getByRole("link", { name: "Review open initiatives" }))
    .not.toBeInTheDocument();
});

const mergedParts: PluginLiveInitiative["parts"] = [
  { id: "part-a", title: "part-a", wave: 1, status: "merged", threadIds: [] },
];
const partlyMergedParts: PluginLiveInitiative["parts"] = [
  { id: "part-a", title: "part-a", wave: 1, status: "merged", threadIds: [] },
  { id: "part-b", title: "part-b", wave: 1, status: "merged", threadIds: [] },
  { id: "part-c", title: "part-c", wave: 2, status: "planned", threadIds: [] },
];
const openPair = { slug: "alpha", state: "running", flags: [] } as unknown as PluginRun;

it("explains each outcome in the close dialog", async () => {
  using _connected = connectOnly(environmentId);
  using _canClose = vi
    .spyOn(runsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [
        { ...liveInitiative("alpha", "Alpha"), parts: mergedParts },
      ]),
    ]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await screen.getByRole("button", { name: "Close Alpha…" }).click();
  const dialog = screen.getByRole("dialog", { name: "Close Alpha?" });
  await expect.element(dialog).toBeVisible();
  const group = dialog.getByRole("radiogroup", { name: "Outcome" }).element();
  for (const outcome of ["Verified", "Unverified"]) {
    const radio = dialog.getByRole("radio", { name: new RegExp(`^${outcome}`) }).element();
    let item: Element = radio;
    while (item.parentElement !== null && item.parentElement !== group) item = item.parentElement;
    expect(item.textContent?.trim().length).toBeGreaterThan(outcome.length);
  }
});

it("leaves --reason out of the previewed commands until a reason is typed", async () => {
  using _connected = connectOnly(environmentId);
  using _canClose = vi
    .spyOn(runsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [{ ...liveInitiative("alpha", "Alpha"), parts: mergedParts }], {
      runs: [openPair],
    }),
  ]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await screen.getByRole("button", { name: "Close Alpha…" }).click();
  const dialog = screen.getByRole("dialog", { name: "Close Alpha?" });
  await expect.element(dialog).toBeVisible();
  const preview = () => dialog.element().querySelector("pre")?.textContent ?? "";
  expect(preview()).toContain("dp pair close alpha");
  expect(preview()).not.toContain("--reason=");
  await dialog.getByRole("textbox").fill("shipped");
  await expect.element(dialog.getByText(/--reason=shipped/)).toBeVisible();
});

const unmerged = (slug: string, overrides: Partial<PluginLiveInitiative> = {}) => ({
  ...liveInitiative(slug, "Alpha"),
  parts: [
    { id: "part-a", title: "part-a", wave: 1, status: "planned", threadIds: [] },
    { id: "part-b", title: "part-b", wave: 2, status: "planned", threadIds: [] },
  ],
  lastLedgerEventAt: minutesAgo(30 * 24 * 60),
  ...overrides,
});

it("reads Drop… on a quiet unmerged review row and opens the drop dialog", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _canClose = vi
    .spyOn(runsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [unmerged("alpha")])]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const row = screen.getByRole("row", { name: /Alpha/ });
  await expect.element(row.getByText("Dropped", { exact: true })).toBeVisible();
  await expect.element(row.getByRole("button", { name: "Close Alpha…" })).not.toBeInTheDocument();
  const drop = row.getByRole("button", { name: "Drop Alpha…" });
  await expect.element(drop).toHaveTextContent("Drop…");
  await drop.click();
  await expect.element(screen.getByRole("dialog", { name: "Drop Alpha?" })).toBeVisible();
});

it("suggests Unverified, not Drop, on a quiet review row with merged parts", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _canClose = vi
    .spyOn(runsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [{ ...unmerged("alpha"), parts: partlyMergedParts }]),
    ]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const row = screen.getByRole("row", { name: /Alpha/ });
  await expect.element(row.getByText("Unverified", { exact: true })).toBeVisible();
  await expect.element(row.getByText("Dropped", { exact: true })).not.toBeInTheDocument();
  await expect.element(row.getByRole("button", { name: "Drop Alpha…" })).not.toBeInTheDocument();
  await expect.element(row.getByRole("button", { name: "Close Alpha…" })).toBeVisible();
});

it.each([
  ["a waiting decision", { decisions: [waitingDecision("d1", "alpha")] }, {}],
  ["a running part", {}, { running: 1 }],
  ["recent activity", {}, { lastLedgerEventAt: minutesAgo(60) }],
] as const)(
  "suggests no outcome and reads Close… on an unmerged review row with %s",
  async (_name, state, initiativeOverrides) => {
    using _clock = pinClock();
    using _connected = connectOnly(environmentId);
    using _canClose = vi
      .spyOn(runsAtoms.closeInitiative, "permissionAtom")
      .mockReturnValue(Atom.make(true));
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([
        readyEnvironment(environmentId, [unmerged("alpha", initiativeOverrides)], state),
      ]);
    const router = boardRouter("/board?view=review");
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const row = screen.getByRole("row", { name: /Alpha/ });
    await expect.element(row.getByRole("button", { name: "Close Alpha…" })).toBeVisible();
    await expect.element(row.getByRole("button", { name: "Drop Alpha…" })).not.toBeInTheDocument();
    await expect.element(row.getByText("Dropped", { exact: true })).not.toBeInTheDocument();
    await expect.element(row.getByText("Unverified", { exact: true })).not.toBeInTheDocument();
  },
);

it("shows a Pair degraded badge for a degraded pair and no pair text for a healthy one", async () => {
  using _connected = connectOnly(environmentId);
  const degraded = { slug: "alpha", state: "degraded", flags: [] } as unknown as PluginRun;
  const healthy = { slug: "bravo", state: "running", flags: [] } as unknown as PluginRun;
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(
        environmentId,
        [liveInitiative("alpha", "Alpha"), liveInitiative("bravo", "Bravo")],
        { runs: [degraded, healthy] },
      ),
    ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const alpha = screen.getByRole("link", { name: /^Alpha/ });
  const bravo = screen.getByRole("link", { name: /^Bravo/ });
  await expect.element(bravo).toBeVisible();
  const badge = badgeWithText(alpha.element(), "Pair degraded");
  expect(isBadge(badge, "warning")).toBe(true);
  expect(bravo.element().textContent).not.toMatch(/pair/i);
});

it("shows a success toast naming the initiative when a close succeeds", async () => {
  using _connected = connectOnly(environmentId);
  using _canClose = vi
    .spyOn(runsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _close = vi.spyOn(closeHook, "useCloseInitiative").mockReturnValue(() =>
    Promise.resolve({
      type: "closed",
      result: { slug: "alpha", outcome: "unverified", closedAt: now, pair: "none" },
    }),
  );
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [
        { ...liveInitiative("alpha", "Alpha"), parts: mergedParts },
      ]),
    ]);
  const router = boardRouter("/board?view=review", true);
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await screen.getByRole("button", { name: "Close Alpha…" }).click();
  const dialog = screen.getByRole("dialog", { name: "Close Alpha?" });
  await dialog.getByRole("radio", { name: /^Unverified/ }).click();
  await dialog.getByRole("textbox").fill("shipped");
  await dialog.getByRole("button", { name: "Close initiative" }).click();
  await expect.element(screen.getByText("Closed Alpha as Unverified")).toBeVisible();
});
