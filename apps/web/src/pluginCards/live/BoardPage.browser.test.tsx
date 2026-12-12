import { RegistryContext } from "@effect/atom-react";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  EnvironmentId,
  PluginCardError,
  PluginCardId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type PluginBoardCard,
  type PluginBoardLane,
  type PluginBoardMoveInput,
  type PluginBoardState,
  type PluginDispatchSummary,
  type PluginInitiativeBoard,
  type PluginInitiativeCloseInput,
  type PluginInitiativePart,
  type PluginInitiativeWave,
  type PluginLiveDecision,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
  type ServerProvider,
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
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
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
const SummaryBoardView = createContext<InitiativeBoardView>({
  status: "loading",
  board: null,
  needsYou: [],
});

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

function placement(
  slug: string,
  lane: PluginBoardLane,
  index: number,
  overrides: Partial<PluginBoardCard> = {},
): PluginBoardCard {
  return {
    slug,
    lane,
    index,
    movedAt: asOf,
    movedItselfFrom: null,
    returnTo: null,
    closedAt: null,
    outcome: null,
    ...overrides,
  };
}

function boardState(
  cards: ReadonlyArray<PluginBoardCard>,
  overrides: Partial<PluginBoardState> = {},
): PluginBoardState {
  return { revision: 3, placements: [], cards, quietAfterDays: 7, ...overrides };
}

/** Every open initiative starts in Next, in the order given, unless `board` is overridden. */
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
      board: boardState(
        initiatives
          .filter(({ closed }) => !closed)
          .map(({ slug }, index) => placement(slug, "next", index)),
      ),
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
  const threadRoute = createRoute({
    getParentRoute: () => chat,
    path: "/$environmentId/$threadId",
    component: () => "Chat test marker",
  });
  return createRouter({
    routeTree: root.addChildren([chat.addChildren([boardRoute, detailsRoute, threadRoute])]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

const dispatchSummary = {
  generatedAt: "2026-11-21T09:02:00Z",
  hub: { machine: "devbox", account: "operator" },
  isHub: true,
  attention: [
    {
      level: "urgent",
      kind: "needs-you",
      text: "Approve rollout",
      machine: "devbox",
      account: null,
    },
  ],
  allowance: [],
  pauseCandidates: [],
  counts: { needsYou: 1, openPairs: 2, running: 3, queued: 4 },
  machines: [],
} satisfies PluginDispatchSummary;

it("adds the summary above the lanes when the first connected live-state snapshot arrives", async () => {
  const devbox = EnvironmentId.make("summary-stream");
  using _connected = connectOnly(devbox);
  using _registry = freshRegistry();
  const source = Atom.make<AsyncResult.AsyncResult<PluginLiveState, never>>(AsyncResult.initial());
  using _liveState = vi.spyOn(pluginCardsRpc, "pluginLiveStateAtomFamily").mockReturnValue(source);
  const router = boardRouter("/board");
  await using screen = await render(
    <RegistryContext value={_registry.registry}>
      <RouterProvider router={router} />
    </RegistryContext>,
    { router: false },
  );
  const section = screen.getByRole("region", { name: "Dispatch summary" });
  await vi.waitFor(() => {
    expect(screen.container.querySelector('[aria-busy="true"]')).toBeVisible();
  });
  expect(section.elements()).toHaveLength(0);

  const live = readyEnvironment(devbox, [liveInitiative("rollout", "Rollout")], {
    summary: {
      ...dispatchSummary,
      counts: { ...dispatchSummary.counts, openPairs: 1 },
      allowance: [
        {
          accountUuid: "team",
          organizationName: "Team",
          usedPercentage: 76,
          resetsAt: null,
          forecast: "runs-out",
          runsOutAt: "2026-11-21T16:00:00Z",
          warning: "early",
          hoursLeft: 4,
        },
      ],
      pauseCandidates: [
        {
          machine: "devbox",
          account: "operator",
          initiative: "rollout",
          usdPerHour: 12.5,
          command: "dp pair pause rollout",
        },
      ],
    },
  }).state;
  if (live === null) throw new Error("The ready fixture must publish live state");
  await act(() => _registry.registry.set(source, AsyncResult.success(live)));
  await expect.element(section.getByText("Approve rollout", { exact: true })).toBeVisible();
  expect(section.getByText("Team · 76% used", { exact: true }).element()).toBeVisible();
  expect(section.getByText("dp pair pause rollout", { exact: true }).element()).toBeVisible();
  expect(
    section
      .getByText("1 waiting on you · 1 open pair · 3 running · 4 queued", { exact: true })
      .element(),
  ).toBeVisible();
  const lane = screen.getByRole("region", { name: "Now" }).element();
  expect(section.element().compareDocumentPosition(lane) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
});

it("uses the hub over a newer cache and skips the cache label", async () => {
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  const cachedSummary = {
    ...dispatchSummary,
    isHub: false,
    generatedAt: asOf,
    attention: [{ ...dispatchSummary.attention[0]!, text: "Newer cached question" }],
  };
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(secondEnvironmentId, [], { summary: cachedSummary }),
      readyEnvironment(environmentId, [], { summary: dispatchSummary }),
    ]);
  const router = boardRouter("/board");
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const section = screen.getByRole("region", { name: "Dispatch summary" });
  await expect.element(section.getByText("Approve rollout", { exact: true })).toBeVisible();
  expect(section.getByText("Newer cached question").elements()).toHaveLength(0);
  expect(section.getByText(/^Cached copy from/).elements()).toHaveLength(0);
});

it("labels the newest connected cache with its Board environment name", async () => {
  const disconnected = EnvironmentId.make("offline-hub");
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(secondEnvironmentId, [], {
      summary: {
        ...dispatchSummary,
        isHub: false,
        generatedAt: asOf,
        attention: [{ ...dispatchSummary.attention[0]!, text: "Latest cached question" }],
      },
    }),
    readyEnvironment(environmentId, [], { summary: { ...dispatchSummary, isHub: false } }),
    readyEnvironment(disconnected, [], { summary: dispatchSummary }),
  ]);
  const router = boardRouter("/board");
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const section = screen.getByRole("region", { name: "Dispatch summary" });
  await expect.element(section.getByText("Latest cached question", { exact: true })).toBeVisible();
  expect(
    section.getByText("Cached copy from MacBook Pro", { exact: true }).element(),
  ).toBeVisible();
  expect(section.getByText("Approve rollout").elements()).toHaveLength(0);
});

it.each(["missing", "incompatible"] as const)(
  "omits the summary and preserves the existing notice with Dispatch %s",
  async (status) => {
    using _connected = connectOnly(environmentId);
    using _labels = labelEnvironments();
    using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
      readyEnvironment(environmentId, [], {
        dispatch: {
          checkedAt: asOf,
          dp: { status, path: null, version: null, minimumVersion: "1.0.0", detail: null },
          tmux: { available: false, version: null, reason: null },
          claude: { found: false, version: null },
          messaging: { usable: false, reason: null },
          steering: { available: false, reason: null },
        },
      }),
    ]);
    const router = boardRouter("/board");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByText("Nothing on the board yet")).toBeVisible();
    expect(screen.getByRole("region", { name: "Dispatch summary" }).elements()).toHaveLength(0);
    expect(
      screen
        .getByText("Dispatch isn't installed on devbox, so nothing from it shows here.", {
          exact: true,
        })
        .elements(),
    ).toHaveLength(status === "missing" ? 1 : 0);
  },
);

it("keeps the last summary's age through a failed read and removes it when the server drops it", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockImplementation(() => use(BoardEnvironments));
  const router = boardRouter("/board");
  const live = (state: Partial<PluginLiveState>) => (
    <BoardEnvironments value={[readyEnvironment(environmentId, [], state)]}>
      <RouterProvider router={router} />
    </BoardEnvironments>
  );
  await using screen = await render(live({ summary: dispatchSummary }), { router: false });
  const section = screen.getByRole("region", { name: "Dispatch summary" });
  const updated = section.getByText("Updated 3m ago", { exact: true });
  await expect.element(updated).toBeVisible();

  await screen.rerender(live({ asOf: now, summary: dispatchSummary }));
  await expect.element(updated).toBeVisible();
  expect(section.getByText("Approve rollout", { exact: true }).element()).toBeVisible();

  await screen.rerender(live({ asOf: now }));
  await expect.element(section).not.toBeInTheDocument();
});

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
    await expect
      .element(screen.getByText("Nothing on the board yet", { exact: true }))
      .toBeVisible();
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

function setupSummaryPage() {
  const stack = new DisposableStack();
  stack.use(pinClock());
  stack.use(
    vi
      .spyOn(environments, "useConnectedEnvironmentIds")
      .mockImplementation(() => use(ConnectedEnvironments)),
  );
  stack.use(
    vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([readyEnvironment(secondEnvironmentId, [liveInitiative("alpha", "Alpha")])]),
  );
  stack.use(
    vi.spyOn(liveAtoms, "useInitiativeBoard").mockImplementation(() => use(SummaryBoardView)),
  );
  const router = boardRouter("/board?environmentId=env-b&slug=alpha");
  return {
    ui: (view: InitiativeBoardView, connected = true) => (
      <ConnectedEnvironments value={connected ? [secondEnvironmentId] : []}>
        <SummaryBoardView value={view}>
          <RouterProvider router={router} />
        </SummaryBoardView>
      </ConnectedEnvironments>
    ),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

it("puts one segment per part and the matching legend above Needs you and the existing waves", async () => {
  using env = setupSummaryPage();
  const waiting = decision({ part: "part-b" });
  const view = board({
    waves: [
      wave(1, "Account access", "done", [part("part-a", { status: "merged" })], {
        partsSettled: 1,
      }),
      wave(
        2,
        "Payment retries",
        "active",
        [
          part("part-b", { wave: 2, status: "running" }),
          part("part-c", { wave: 2, status: "mr-open" }),
        ],
        { partsSettled: 1 },
      ),
      wave(3, "Receipt history", "waiting", [part("part-d", { wave: 3 })]),
      wave(4, "Release", "waiting", []),
    ],
    parts: { settled: 2, total: 4 },
    spend: { usd: 84, state: "estimated", ceilingUsd: 600 },
    needsYou: [waiting],
  });
  // This fixture supplies the board route.
  await using screen = await render(env.ui({ ...view, needsYou: [waiting] }), { router: false });
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Waiting for the next wave to open." }))
    .toBeVisible();
  await expect
    .element(
      screen.getByText(
        "Wave 2 of 4 · 1 of 4 merged · ~$84.00 of $600.00 · started 5m ago · updated 1m ago",
        { exact: true },
      ),
    )
    .toBeVisible();
  const bar = screen.getByRole("img", {
    name: "4 parts: 1 merged, 1 in review, 1 waiting on you, 1 not started",
  });
  await expect.element(bar).toBeVisible();
  const segments = [...bar.element().children];
  expect(segments).toHaveLength(4);
  for (const [index, color] of [
    "bg-success",
    "bg-info/40",
    "bg-warning",
    "bg-muted-foreground/22",
  ].entries()) {
    expect(segments[index]).toHaveClass("h-1.5", color);
  }
  for (const [label, icon, tone] of [
    ["1 merged", "circle-check", "text-success-foreground"],
    ["1 in review", "git-pull-request-arrow", "text-info-foreground"],
    ["1 waiting on you", "signpost", "text-warning-foreground"],
    ["1 not started", "circle", "text-muted-foreground"],
  ] as const) {
    const legend = screen.getByText(label, { exact: true });
    await expect.element(legend).toBeVisible();
    expect(legend.element().querySelector(`svg.lucide-${icon}`)).toHaveClass(tone);
  }
  const needsYou = screen.getByRole("region", { name: "Needs you" }).element();
  const activeWave = screen
    .getByRole("button", {
      name: "Payment retries Wave 2 of 4 · in progress 1 of 2 settled",
    })
    .element();
  expect(bar.element().compareDocumentPosition(needsYou) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect(needsYou.compareDocumentPosition(activeWave) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect(activeWave).toHaveAttribute("aria-expanded", "true");
});

it("counts duplicate in-progress parts and gate-passed parts in their own buckets", async () => {
  const view = board({
    waves: [
      wave(1, "Checkout", "active", [
        part("part-a", { status: "gating" }),
        part("part-b", { status: "gate-pass" }),
        part("part-c", { status: "gate-fail" }),
        part("part-d", { status: "running" }),
      ]),
    ],
  });
  await using screen = await render(screenFor(view));
  const bar = screen.getByRole("img", { name: "4 parts: 1 in review, 3 in progress" });
  await expect.element(bar).toBeVisible();
  expect([...bar.element().children].map((element) => element.className)).toEqual([
    expect.stringContaining("bg-info/40"),
    expect.stringMatching(/\bbg-info$/),
    expect.stringMatching(/\bbg-info$/),
    expect.stringMatching(/\bbg-info$/),
  ]);
  expect(
    screen
      .getByText("3 in progress", { exact: true })
      .element()
      .querySelector("svg.lucide-circle-dashed"),
  ).toHaveClass("text-info-foreground");
});

it.each([
  {
    spend: { usd: 0, state: "exact", ceilingUsd: null },
    asOf: now,
    expected: "0 of 0 merged · $0.00 · updated just now",
  },
  {
    spend: { usd: 84, state: "unknown", ceilingUsd: 600 },
    asOf: "invalid",
    expected: "0 of 0 merged · Spend unknown",
  },
] as const)(
  "omits absent wave and start metadata and handles $expected",
  async ({ spend, asOf, expected }) => {
    await using screen = await render(
      screenFor(
        board({ waves: [], parts: { settled: 0, total: 0 }, startedAt: null, spend, asOf }),
      ),
    );
    await expect.element(screen.getByText(expected, { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: /parts/ })).not.toBeInTheDocument();
    await expect.element(screen.getByText("No parts yet")).toBeVisible();
  },
);

it.each([
  { usd: 79, tone: null },
  { usd: 80, tone: "text-warning-foreground" },
  { usd: 99, tone: "text-warning-foreground" },
  { usd: 100, tone: "text-error-foreground" },
] as const)("colours the header spend by how close $usd of 100 is", async ({ usd, tone }) => {
  await using screen = await render(
    screenFor(board({ spend: { usd, state: "exact", ceilingUsd: 100 } })),
  );
  const spend = screen.getByText(`$${usd}.00 of $100.00`, { exact: true });
  await expect.element(spend).toBeVisible();
  for (const name of ["text-warning-foreground", "text-error-foreground"]) {
    if (name === tone) expect(spend.element()).toHaveClass(name);
    else expect(spend.element()).not.toHaveClass(name);
  }
});

function summaryProvider(driver: string, model: ServerProvider["models"][number]): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: asOf,
    models: [model],
    slashCommands: [],
    skills: [],
  };
}

it("groups running agents by catalog model and describes each seat and part on focus or hover", async () => {
  using env = setupSummaryPage();
  using _catalog = vi.spyOn(environments, "useEnvironmentProviders").mockReturnValue(
    new Map([
      [
        secondEnvironmentId,
        [
          summaryProvider("claudeAgent", {
            slug: "opus-stable",
            aliases: ["claude-opus-5-5"],
            name: "Claude Opus Current",
            shortName: "Opus 5.5",
            isCustom: false,
            capabilities: null,
          }),
          summaryProvider("codex", {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2 Sol",
            shortName: "6.2 Sol",
            isCustom: false,
            capabilities: null,
          }),
        ],
      ],
    ]),
  );
  const view = board({
    agents: {
      soFar: null,
      running: [
        { engine: "claude", model: "claude-opus-5-5", role: "driver", part: null },
        { engine: "claude", model: "claude-opus-5-5", role: "executor", part: "part-a" },
        { engine: "codex", model: "gpt-6.2-sol", role: "supervisor", part: null },
        { engine: "another", model: "other-model", role: "reviewer", part: "part-b" },
      ],
    },
    waves: [
      wave(2, "Checkout", "active", [
        part("part-a", { title: "Checkout retries" }),
        part("part-b", { title: "Receipt history" }),
      ]),
    ],
  });
  // This fixture supplies the board route.
  await using screen = await render(env.ui(view), { router: false });
  await expect.element(screen.getByText("Running now", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Opus 5.5", { exact: true })).toBeVisible();
  const triggerFor = (name: string) =>
    screen
      .getByText(name, { exact: true })
      .element()
      .closest<HTMLElement>('[data-slot="tooltip-trigger"]')!;
  const opus = triggerFor("Opus 5.5");
  const sol = triggerFor("GPT-6.2 Sol");
  const other = triggerFor("Other Model");
  expect(opus.textContent).toMatch(/^Opus 5\.5\s*×2$/);
  expect(sol.textContent).toBe("GPT-6.2 Sol");
  expect(other.textContent).toBe("Other Model");
  expect(opus.querySelector('svg[viewBox="0 0 256 257"]')).toHaveClass("size-3.5");
  expect(sol.querySelector('svg[viewBox="100 100 411 411"]')).toHaveClass("size-3.5");
  expect(other.querySelector("svg")).toBeNull();
  expect(opus.parentElement?.parentElement?.textContent).toMatch(
    /×2\s*·\s*GPT-6\.2 Sol\s*·\s*Other Model/,
  );
  (screen.getByRole("link", { name: "Board", exact: true }).element() as HTMLElement).focus();
  await userEvent.tab();
  expect(opus).toHaveFocus();
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip.getByText("Driving the initiative", { exact: true })).toBeVisible();
  await expect
    .element(tooltip.getByText("Executor on Checkout retries", { exact: true }))
    .toBeVisible();
  expect(opus).toHaveAccessibleDescription("Driving the initiative Executor on Checkout retries");
  opus.blur();
  await page.elementLocator(sol).hover();
  await expect
    .element(tooltip.getByText("Supervising the initiative", { exact: true }))
    .toBeVisible();
  await page.elementLocator(other).hover();
  await expect
    .element(tooltip.getByText("Reviewer on Receipt history", { exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /runs (so far|seen)/ }))
    .not.toBeInTheDocument();
});

it.each([
  { complete: true, label: "5 runs so far" },
  { complete: false, label: "5 runs seen" },
])("opens $label with scaled model bars and the count's coverage", async ({ complete, label }) => {
  using env = setupSummaryPage();
  const view = board({
    agents: {
      running: [],
      soFar: {
        runs: 5,
        complete,
        byModel: [
          { engine: "codex", model: null, runs: 1, roles: [{ role: "judge", runs: 1 }] },
          {
            engine: "claude",
            model: "claude-opus-5-5",
            runs: 2,
            roles: [
              { role: "executor", runs: 1 },
              { role: "fixer", runs: 1 },
            ],
          },
          {
            engine: "codex",
            model: "gpt-6.2-sol",
            runs: 2,
            roles: [{ role: "reviewer", runs: 2 }],
          },
        ],
      },
    },
  });
  // This fixture supplies the board route.
  await using screen = await render(env.ui(view), { router: false });
  await screen.getByRole("button", { name: label, exact: true }).click();
  const popup = page.getByRole("dialog", { name: "Agent runs so far" });
  await expect.element(popup.getByText("5", { exact: true })).toBeVisible();
  const rows = [...popup.element().querySelectorAll('[data-slot="tooltip-trigger"]')];
  expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
    "Opus 5.5: 2 runs",
    "GPT-6.2 Sol: 2 runs",
    "Model not recorded: 1 run",
  ]);
  expect(rows.map((row) => row.querySelector("[style*=width]")?.getAttribute("style"))).toEqual([
    expect.stringContaining("100%"),
    expect.stringContaining("100%"),
    expect.stringContaining("50%"),
  ]);
  await expect
    .element(
      popup.getByText(
        "Counts every executor, reviewer, fixer and judge run, plus the driver and supervisor.",
      ),
    )
    .toBeVisible();
  const removedNote = popup.getByText("Runs from removed worktrees aren't counted.");
  if (complete) await expect.element(removedNote).not.toBeInTheDocument();
  else await expect.element(removedNote).toBeVisible();
  await popup.getByLabelText("Opus 5.5: 2 runs").hover();
  await expect.element(page.getByText("executor 1 · fixer 1", { exact: true })).toBeVisible();
});

it("shows no running agents and opens zero runs without inventing tally rows", async () => {
  await using screen = await render(
    screenFor(board({ agents: { running: [], soFar: { runs: 0, complete: true, byModel: [] } } })),
  );
  await expect.element(screen.getByText("Nothing running now", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Running now", { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "0 runs so far", exact: true }).click();
  const popup = page.getByRole("dialog", { name: "Agent runs so far" });
  await expect.element(popup.getByText("0", { exact: true })).toBeVisible();
  expect(popup.element().querySelectorAll('[data-slot="tooltip-trigger"]')).toHaveLength(0);
});

it("keeps the parts summary when the board omits agent counts", async () => {
  await using screen = await render(screenFor());
  await expect
    .element(screen.getByRole("img", { name: "3 parts: 1 merged, 1 in progress, 1 not started" }))
    .toBeVisible();
  await expect.element(screen.getByText(/Running now/i)).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /runs (so far|seen)/ }))
    .not.toBeInTheDocument();
});

it("shows the skeleton before a snapshot and the unavailable link when an initial read fails", async () => {
  using env = setupSummaryPage();
  // This fixture supplies the board route.
  await using screen = await render(env.ui({ status: "loading", board: null, needsYou: [] }), {
    router: false,
  });
  const bar = screen.getByRole("img", { name: /parts:/ });
  const busy = () => screen.container.querySelector('[aria-busy="true"]');
  await vi.waitFor(() => expect(busy()).toBeVisible());
  expect(busy()?.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3);
  await expect.element(bar).not.toBeInTheDocument();
  await screen.rerender(env.ui({ status: "unavailable", board: null, needsYou: [] }));
  await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "All initiatives" }))
    .toHaveAttribute("href", "/board");
  expect(busy()).toBeNull();
  await expect.element(bar).not.toBeInTheDocument();
  await screen.rerender(env.ui(board()));
  await expect.element(bar).toHaveAccessibleName("3 parts: 1 merged, 1 in progress, 1 not started");
});

it("keeps the route's last summary during a disconnect and replaces it after a fresh update", async () => {
  using env = setupSummaryPage();
  const initial = board({ agents: { running: [], soFar: null } });
  // This fixture supplies the board route.
  await using screen = await render(env.ui({ status: "loading", board: null, needsYou: [] }), {
    router: false,
  });
  const previous = screen.getByText(
    "Wave 2 of 3 · 1 of 3 merged · $8.00 of $10.00 · started 5m ago · updated 1m ago",
    { exact: true },
  );
  const paused = screen.getByText("Updates paused: showing the board as of 1m ago");
  await expect.element(previous).not.toBeInTheDocument();
  await screen.rerender(env.ui(initial));
  await expect.element(previous).toBeVisible();
  await screen.rerender(env.ui(initial, false));
  await expect.element(previous).toBeVisible();
  await expect.element(paused).toBeVisible();
  await expect.element(screen.getByText("Nothing running now")).toBeVisible();
  await screen.rerender(env.ui(initial));
  await expect.element(paused).toBeVisible();
  const fresh = board({
    currentWave: 3,
    asOf: now,
    spend: { usd: 9, state: "exact", ceilingUsd: 10 },
  });
  await screen.rerender(env.ui(fresh));
  await expect
    .element(
      screen.getByText(
        "Wave 3 of 3 · 1 of 3 merged · $9.00 of $10.00 · started 5m ago · updated just now",
        { exact: true },
      ),
    )
    .toBeVisible();
  await expect.element(previous).not.toBeInTheDocument();
  await expect.element(paused).not.toBeInTheDocument();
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
  await expect.element(screen.getByText(/^0 of 0 merged · Spend unknown · updated /)).toBeVisible();
  expect(screen.container.textContent).not.toContain("Wave ");
  expect(screen.container.textContent).not.toContain("Running now");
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

it("says where a close is recorded and how to reopen the card from Done", async () => {
  await using _screen = await renderCloseDialog(closeTarget({ slug: "alpha" }));
  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await expect
    .element(
      dialog.getByText(
        "Closing is recorded in the dispatch ledger. Choose Reopen… on the card in Done to bring it back.",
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

  // The first answer's toast now covers this row's right edge, so a pointer click is intercepted.
  await clickWithFakeTimers(group.getByRole("button", { name: "Keep receipts" }));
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

it("keeps a part waiting until its last decision is answered and restores it on undo", async () => {
  using env = setup();
  await using screen = await render(env.ui([decision(), { ...anotherDecision(), part: "part-a" }]));
  using _timers = fakeTimers();
  const waiting = screen.getByRole("img", { name: "2 parts: 1 waiting on you, 1 not started" });
  const clear = screen.getByRole("img", { name: "2 parts: 2 not started" });
  await expect.element(waiting).toBeVisible();
  await clickWithFakeTimers(screen.getByRole("button", { name: "Keep checkout" }));
  await expect.element(waiting).toBeVisible();
  await clickWithFakeTimers(screen.getByRole("button", { name: "Keep receipts" }));
  await expect.element(waiting).not.toBeInTheDocument();
  await expect.element(clear).toBeVisible();
  await clickWithFakeTimers(page.getByRole("button", { name: "Undo" }).last());
  await expect.element(waiting).toBeVisible();
  await expect.element(clear).not.toBeInTheDocument();
});

it.each([
  { refresh: "still open", resolved: false, label: "2 parts: 1 waiting on you, 1 not started" },
  { refresh: "resolved", resolved: true, label: "2 parts: 2 not started" },
])(
  "shows waiting for an unconfirmed answer before the board refreshes as $refresh",
  async ({ resolved, label }) => {
    using env = setup();
    const item = decision();
    await using screen = await render(env.ui([item]));
    using _timers = fakeTimers();
    const waiting = screen.getByRole("img", { name: "2 parts: 1 waiting on you, 1 not started" });
    await expect.element(waiting).toBeVisible();
    await clickWithFakeTimers(screen.getByRole("button", { name: "Keep checkout" }));
    await act(() => vi.advanceTimersByTime(6000));
    await expect.element(screen.getByRole("img", { name: "2 parts: 2 not started" })).toBeVisible();
    await screen.rerender(env.ui([item], now, true, { status: "unavailable" }));
    await expect.element(waiting).toBeVisible();
    await screen.rerender(env.ui(resolved ? [] : [item]));
    await expect.element(screen.getByRole("img", { name: label })).toBeVisible();
    const answer = screen.getByRole("button", { name: "Keep checkout" });
    await expect.element(answer).not.toBeInTheDocument();
    await act(() => env.calls[0]!.resolve(Effect.interrupt));
    await expect.element(screen.getByRole("img", { name: label })).toBeVisible();
    if (!resolved) {
      await expect.element(answer).toBeVisible();
      await clickWithFakeTimers(answer);
      await expect
        .element(screen.getByRole("img", { name: "2 parts: 2 not started" }))
        .toBeVisible();
    }
  },
);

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
  await clickWithFakeTimers(group.getByRole("button", { name: "Keep receipts" }));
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

it("offers no review view on the empty page", async () => {
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [])]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByText("Nothing on the board yet", { exact: true })).toBeVisible();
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

const mergedParts: PluginLiveInitiative["parts"] = [
  { id: "part-a", title: "part-a", wave: 1, status: "merged", threadIds: [] },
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

async function wideViewport(): Promise<AsyncDisposable> {
  // Five lanes sit side by side from a 68.5rem board; narrower, the later lanes scroll out of view.
  // The frame resizes after the command returns, and its `resize` event later still; dnd-kit
  // cancels a drag on that event, so a drag may only start once it has fired.
  let resized = false;
  const onResize = () => {
    resized ||= window.innerWidth === 1440;
  };
  window.addEventListener("resize", onResize);
  await page.viewport(1440, 900);
  await vi.waitFor(() => {
    expect([window.innerWidth, window.innerHeight]).toEqual([1440, 900]);
    expect(resized).toBe(true);
  });
  window.removeEventListener("resize", onResize);
  return { [Symbol.asyncDispose]: () => page.viewport(1000, 700) };
}

function allowBoardActions(): Disposable {
  const move = vi
    .spyOn(runsAtoms.moveBoardInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  const close = vi
    .spyOn(runsAtoms.closeInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  return {
    [Symbol.dispose]: () => {
      move.mockRestore();
      close.mockRestore();
    },
  };
}

type MoveResult = ReturnType<typeof runsAtoms.moveBoardInitiative.run>;

interface SentEdit {
  readonly environmentId: EnvironmentId;
  readonly input: PluginBoardMoveInput;
}

function captureEdits() {
  const sent: SentEdit[] = [];
  const spy = vi.spyOn(runsAtoms.moveBoardInitiative, "run").mockImplementation((_, value) => {
    sent.push({ environmentId: value.environmentId, input: value.input });
    return Effect.succeed({ revision: 3 + sent.length }) as MoveResult;
  });
  return { sent, [Symbol.dispose]: () => spy.mockRestore() };
}

// The add dialog derives its permission from an atom family; a registry left over from an earlier
// test would keep reading that test's permission.
function freshRegistry() {
  const registry = AtomRegistry.make();
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

function labelEnvironments() {
  return vi.spyOn(environments, "useEnvironmentIdentities").mockReturnValue([
    { environmentId, label: "devbox" },
    { environmentId: secondEnvironmentId, label: "MacBook Pro" },
  ]);
}

function pairRun(slug: string, overrides: Partial<PluginRun> = {}): PluginRun {
  return {
    slug,
    dir: "/work/checkout",
    state: "running",
    stateReason: null,
    stateAt: asOf,
    admission: "open",
    done: false,
    needsPersonCount: 0,
    flags: [],
    flagsAt: null,
    lastCheckIn: null,
    spend: { usd: null, ceilingUsd: null, state: "exact", asOf: null },
    roles: {} as PluginRun["roles"],
    messages: [],
    updatedAt: asOf,
    closedAt: null,
    ...overrides,
  };
}

const daysAgo = (days: number) => minutesAgo(days * 24 * 60);

const laneCard = (root: Element, lane: string, slug: string) =>
  root.querySelector(`section[aria-label="${lane}"] [data-kanban-card="${slug}"]`);

const laneSlugs = (root: Element, lane: string) =>
  Array.from(root.querySelectorAll(`section[aria-label="${lane}"] [data-kanban-card]`)).map(
    (card) => card.getAttribute("data-kanban-card"),
  );

function centerOf(element: Element) {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function mouse(type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) {
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  return cdp().send("Input.dispatchMouseEvent", {
    type,
    x: frame.left + x,
    y: frame.top + y,
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: 1,
  });
}

/** Presses on `from`, travels to `to`, and releases once `arrived` resolves. */
async function drag(
  from: Element,
  to: Element | { readonly x: number; readonly y: number },
  arrived: () => Promise<void>,
) {
  const start = centerOf(from);
  const end = to instanceof Element ? centerOf(to) : to;
  await mouse("mousePressed", start.x, start.y);
  await mouse("mouseMoved", start.x, start.y + 6);
  await mouse("mouseMoved", (start.x + end.x) / 2, (start.y + end.y) / 2);
  await mouse("mouseMoved", end.x, end.y);
  // A release that beats the drag's collision update drops where the pointer was before.
  await arrived();
  await mouse("mouseReleased", end.x, end.y);
}

it("settles bare Board from loading to five lanes in order, each sorted by its saved order and counted", async () => {
  using _clock = pinClock();
  await using _wide = await wideViewport();
  using _connected = connectOnly(environmentId);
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
  const ready = readyEnvironment(
    environmentId,
    [
      liveInitiative("alpha", "Alpha"),
      liveInitiative("bravo", "Bravo"),
      liveInitiative("charlie", "Charlie"),
      liveInitiative("delta", "Delta"),
    ],
    {
      closedInitiatives: [
        {
          slug: "echo",
          title: "Echo",
          outcome: "verified",
          closedAt: daysAgo(1),
          note: null,
          repoRoots: [],
        },
      ],
      board: boardState([
        placement("alpha", "parked", 0),
        placement("bravo", "next", 1),
        placement("charlie", "next", 0),
        placement("delta", "now", 0),
        placement("echo", "done", 0, { closedAt: daysAgo(1), outcome: "verified" }),
      ]),
    },
  );
  await screen.rerender(
    <BoardEnvironments value={[ready]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
  );
  await expect.element(screen.getByRole("region", { name: "Now" })).toBeVisible();
  const lanes = Array.from(screen.container.querySelectorAll("section[aria-label]")).map((lane) => [
    lane.getAttribute("aria-label"),
    lane.querySelector("h2 span")?.textContent,
    lane.querySelectorAll("[data-kanban-card]").length,
  ]);
  expect(lanes).toEqual([
    ["Parked", "1", 1],
    ["Later", "0", 0],
    ["Next", "2", 2],
    ["Now", "1", 1],
    ["Done", "1", 1],
  ]);
  expect(laneSlugs(screen.container, "Next")).toEqual(["charlie", "bravo"]);
  await expect.element(screen.getByRole("heading", { level: 1, name: "Board" })).toBeVisible();
  expect(subscription).not.toHaveBeenCalled();
});

it("shows each card's machine and merged parts, or that it has no parts yet", async () => {
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")]),
      readyEnvironment(secondEnvironmentId, [{ ...liveInitiative("beta", null), parts: [] }]),
    ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await expect.element(alpha).toBeVisible();
  expect(alpha.element().textContent).toMatch(/^devbox.*Alpha.*1 of 2 merged$/);
  const beta = screen.getByRole("link", { name: /beta/ });
  await expect.element(beta).toBeVisible();
  expect(beta.element().textContent).toMatch(/^MacBook Pro.*beta.*No parts yet$/);
});

const notMerged: PluginLiveInitiative["parts"] = [
  { id: "part-a", title: null, wave: 1, status: "planned", threadIds: [] },
];

it.each([
  ["Working 40m", false, { runs: [pairRun("alpha", { stateAt: minutesAgo(40) })] }, {}],
  ["Decision", true, { decisions: [waitingDecision("d1", "alpha")] }, {}],
  ["Input", true, { runs: [pairRun("alpha", { needsPersonCount: 1 })] }, {}],
  [
    "Paused",
    true,
    {
      runs: [
        pairRun("alpha", { spend: { usd: 150, ceilingUsd: 150, state: "exact", asOf: null } }),
      ],
    },
    {},
  ],
  ["Failed", false, { runs: [pairRun("alpha", { state: "degraded" })] }, {}],
  [
    "Stuck",
    false,
    { runs: [pairRun("alpha")] },
    {
      parts: [
        { id: "part-a", title: null, wave: 1, status: "gate-fail", threadIds: [] },
      ] satisfies PluginLiveInitiative["parts"],
    },
  ],
] as const)(
  "reads %s on a Now card, drawing its title at full weight only when it waits on a person (%s)",
  async (label, waits, state, initiativeOverrides) => {
    using _clock = pinClock();
    using _connected = connectOnly(environmentId);
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([
        readyEnvironment(
          environmentId,
          [{ ...liveInitiative("alpha", "Alpha"), parts: notMerged, ...initiativeOverrides }],
          { ...state, board: boardState([placement("alpha", "now", 0)]) },
        ),
      ]);
    const router = boardRouter("/board");
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const card = page.elementLocator(
      await vi.waitFor(() => {
        const element = laneCard(screen.container, "Now", "alpha");
        if (element === null) throw new Error("The Alpha card is not in Now yet");
        return element;
      }),
    );
    await expect.element(card.getByText(label, { exact: true })).toBeVisible();
    const title = card.getByText("Alpha", { exact: true }).element();
    expect(getComputedStyle(title).fontWeight).toBe(waits ? "500" : "400");
  },
);

it("shows spend against the ceiling, warns near it and says when it is reached", async () => {
  using _connected = connectOnly(environmentId);
  const spend = (usd: number) => ({ usd, ceilingUsd: 150, state: "exact" as const, asOf: null });
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(
      environmentId,
      [
        liveInitiative("alpha", "Alpha"),
        liveInitiative("bravo", "Bravo"),
        liveInitiative("charlie", "Charlie"),
      ],
      {
        runs: [
          pairRun("alpha", { spend: spend(61) }),
          pairRun("bravo", { spend: spend(150) }),
          pairRun("charlie", { spend: spend(140) }),
        ],
      },
    ),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const of61 = screen.getByText("$61 of $150", { exact: true });
  await expect.element(of61).toBeVisible();
  expect(of61.element().querySelector("svg")).toBeNull();
  const reached = screen.getByText("$150 ceiling reached", { exact: true });
  await expect.element(reached).toBeVisible();
  expect(reached.element().querySelector("svg")).not.toBeNull();
  const near = screen.getByText("$140 of $150", { exact: true });
  await expect.element(near).toBeVisible();
  expect(near.element().querySelector("svg")).not.toBeNull();
});

it("reads Idle 22d on a Next card quiet for longer than the environment's idle days", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [
        { ...liveInitiative("alpha", "Alpha"), lastLedgerEventAt: daysAgo(22) },
      ]),
    ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect
    .element(screen.getByRole("region", { name: "Next" }).getByText("Idle 22d", { exact: true }))
    .toBeVisible();
});

it.each([
  [null, "Idle 8d"],
  [14, "8d"],
] as const)(
  "reads a Now card last active 8 days ago against quiet days %s as %s",
  async (quietAfterDays, label) => {
    using _clock = pinClock();
    using _connected = connectOnly(environmentId);
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([
        readyEnvironment(
          environmentId,
          [{ ...liveInitiative("alpha", "Alpha"), lastLedgerEventAt: daysAgo(8) }],
          { board: boardState([placement("alpha", "now", 0)], { quietAfterDays }) },
        ),
      ]);
    const router = boardRouter("/board");
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const now = screen.getByRole("region", { name: "Now" });
    await expect.element(now.getByText(label, { exact: true })).toBeVisible();
    expect(now.element().textContent).toContain(label === "8d" ? "8d" : "Idle 8d");
    if (label === "8d") expect(now.element().textContent).not.toContain("Idle");
  },
);

it("shows closed and dropped cards in Done with their age, the Done footer and a short menu", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _reopen = vi
    .spyOn(runsAtoms.reopenInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [], {
      closedInitiatives: [
        {
          slug: "billing",
          title: "Billing",
          outcome: "verified",
          closedAt: daysAgo(2),
          note: null,
          repoRoots: [],
        },
        {
          slug: "legacy",
          title: "Legacy",
          outcome: "dropped",
          closedAt: daysAgo(5),
          note: "superseded",
          repoRoots: [],
        },
      ],
      board: boardState([
        placement("billing", "done", 0, { closedAt: daysAgo(2), outcome: "verified" }),
        placement("legacy", "done", 1, { closedAt: daysAgo(5), outcome: "dropped" }),
      ]),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const done = screen.getByRole("region", { name: "Done" });
  await expect
    .element(done.getByRole("link", { name: /Billing/ }).getByText("Closed 2d", { exact: true }))
    .toBeVisible();
  await expect
    .element(done.getByRole("link", { name: /Legacy/ }).getByText("Dropped 5d", { exact: true }))
    .toBeVisible();
  await expect
    .element(done.getByText("Cards leave Done after 7 days.", { exact: true }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Actions for Billing" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Remove from board" })).toBeVisible();
  expect(
    page
      .getByRole("menuitem")
      .elements()
      .map((item) => item.textContent),
  ).toEqual(["Open chat", "Remove from board", "Reopen…"]);
  await expect
    .element(screen.getByRole("link", { name: "Review open initiatives" }))
    .not.toBeInTheDocument();
});

// The Board reads search state from the route supplied by the fixture.
const reopenRenderOptions = { router: false } as const;

function reopenBoardFixture({
  outcome = "verified",
  returnTo = "later",
  multiple = false,
  writable = true,
}: {
  readonly outcome?: "verified" | "dropped";
  readonly returnTo?: "later" | "parked";
  readonly multiple?: boolean;
  readonly writable?: boolean;
} = {}) {
  const stack = new DisposableStack();
  stack.use(pinClock());
  const fresh = stack.use(freshRegistry());
  const machine = multiple ? secondEnvironmentId : environmentId;
  stack.use(
    vi
      .spyOn(environments, "useConnectedEnvironmentIds")
      .mockImplementation(() => use(ConnectedEnvironments)),
  );
  if (multiple) stack.use(labelEnvironments());
  stack.use(
    vi.spyOn(liveAtoms, "useBoardEnvironments").mockImplementation(() => use(BoardEnvironments)),
  );
  const permission = Atom.make(true).pipe(Atom.keepAlive);
  const denied = Atom.make(false);
  stack.use(
    vi
      .spyOn(runsAtoms.reopenInitiative, "permissionAtom")
      .mockImplementation((id) => (id === machine ? permission : denied)),
  );
  const router = boardRouter("/board", true);
  const closed = readyEnvironment(machine, [], {
    closedInitiatives: [
      { slug: "alpha", title: "Alpha", outcome, closedAt: asOf, note: null, repoRoots: [] },
    ],
    board: boardState(
      [placement("alpha", "done", 0, { returnTo, outcome, closedAt: asOf })],
      writable ? {} : { unreadable: "bad json" },
    ),
  });
  const reopened = readyEnvironment(machine, [liveInitiative("alpha", "Alpha")], {
    board: boardState([placement("alpha", returnTo, 0)]),
  });
  return {
    machine,
    setPermission: (allowed: boolean) => fresh.registry.set(permission, allowed),
    ui: ({ open = false, online = true } = {}) => (
      <RegistryContext.Provider value={fresh.registry}>
        <ConnectedEnvironments
          value={[...(multiple ? [environmentId] : []), ...(online ? [machine] : [])]}
        >
          <BoardEnvironments
            value={[
              ...(multiple ? [readyEnvironment(environmentId, [])] : []),
              open ? reopened : closed,
            ]}
          >
            <RouterProvider router={router} />
          </BoardEnvironments>
        </ConnectedEnvironments>
      </RegistryContext.Provider>
    ),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

async function openReopenDialog(screen: Awaited<ReturnType<typeof render>>) {
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await page.getByRole("menuitem", { name: "Reopen…" }).click();
  return page.getByRole("dialog", { name: "Reopen Alpha?" });
}

it.each([
  {
    outcome: "verified",
    returnTo: "later",
    lane: "Later",
    multiple: true,
    reason: "  Review's follow-up  ",
    sentReason: "Review's follow-up",
    reasonArg: "'--reason=Review'\\''s follow-up'",
  },
  {
    outcome: "dropped",
    returnTo: "parked",
    lane: "Parked",
    multiple: false,
    reason: "x",
    sentReason: "x",
    reasonArg: "--reason=x",
  },
] as const)(
  "reopens a $outcome card once, returning it to $lane only when the snapshot places it there",
  async (scenario) => {
    using fixture = reopenBoardFixture(scenario);
    const reply = Promise.withResolvers<{ slug: string }>();
    using run = vi
      .spyOn(runsAtoms.reopenInitiative, "run")
      .mockImplementation(() => Effect.promise(() => reply.promise));
    await using screen = await render(fixture.ui(), reopenRenderOptions);
    const dialog = await openReopenDialog(screen);
    const reason = dialog.getByRole("textbox", { name: "Reason" });
    const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
    if (scenario.multiple) {
      await expect.element(dialog.getByText("On MacBook Pro", { exact: true })).toBeVisible();
    } else {
      await expect.element(dialog.getByText(/^On /)).not.toBeInTheDocument();
    }
    await reason.fill(scenario.reason);
    await expect
      .element(
        dialog.getByText(
          `dp initiative reopen alpha ${scenario.reasonArg} --operator=rucode '--confirm=initiative reopen alpha' --json`,
          { exact: true },
        ),
      )
      .toBeVisible();
    const button = confirm.element() as HTMLButtonElement;
    await act(() => {
      button.click();
      button.click();
    });
    await vi.waitFor(() => {
      expect(run.mock.calls.map(([, value]) => value)).toEqual([
        {
          environmentId: fixture.machine,
          input: { slug: "alpha", reason: scenario.sentReason, origin: "board" },
        },
      ]);
    });
    await expect.element(confirm).toBeDisabled();
    await expect.element(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).toBeVisible();
    expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
    expect(laneSlugs(screen.container, scenario.lane)).toEqual([]);

    if (!scenario.multiple) {
      await screen.rerender(fixture.ui({ open: true }));
      expect(laneSlugs(screen.container, scenario.lane)).toEqual(["alpha"]);
      await expect.element(dialog).toBeVisible();
    }
    reply.resolve({ slug: "alpha" });
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(page.getByText("Reopened Alpha", { exact: true })).toBeVisible();
    if (scenario.multiple) {
      expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
      await screen.rerender(fixture.ui({ open: true }));
    }
    expect(laneSlugs(screen.container, "Done")).toEqual([]);
    expect(laneSlugs(screen.container, scenario.lane)).toEqual(["alpha"]);
    await expect.element(screen.getByText(/Moved itself from/)).not.toBeInTheDocument();
    expect(run).toHaveBeenCalledTimes(1);
  },
);

it("requires a reason and clears it when a canceled reopen is opened again", async () => {
  using fixture = reopenBoardFixture();
  using run = vi
    .spyOn(runsAtoms.reopenInitiative, "run")
    .mockReturnValue(Effect.succeed({ slug: "alpha" }));
  await using screen = await render(fixture.ui(), reopenRenderOptions);
  const dialog = await openReopenDialog(screen);
  const reason = dialog.getByRole("textbox", { name: "Reason" });
  const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
  await expect.element(reason).toHaveAttribute("required");
  await expect.element(confirm).toBeDisabled();
  await expect.element(dialog.getByText(/^dp initiative reopen alpha --reason=…/)).toBeVisible();
  await reason.fill("   ");
  await expect.element(confirm).toBeDisabled();
  await reason.fill("More work");
  await expect.element(confirm).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await openReopenDialog(screen);
  await expect.element(reason).toHaveValue("");
  await expect.element(confirm).toBeDisabled();
  expect(run).not.toHaveBeenCalled();
});

it.each([
  ["The initiative is archived.", "The initiative is archived."],
  [undefined, "Dispatch refused to reopen this initiative."],
  ["", "Dispatch refused to reopen this initiative."],
] as const)(
  "keeps a dispatch refusal with detail %j in the reopen dialog",
  async (detail, message) => {
    using fixture = reopenBoardFixture();
    using run = vi
      .spyOn(runsAtoms.reopenInitiative, "run")
      .mockReturnValueOnce(
        Effect.fail(
          new PluginCardError({
            reason: "reopen-refused",
            ...(detail === undefined ? {} : { detail }),
          }),
        ),
      )
      .mockReturnValue(Effect.succeed({ slug: "alpha" }));
    await using screen = await render(fixture.ui(), reopenRenderOptions);
    const dialog = await openReopenDialog(screen);
    const reason = dialog.getByRole("textbox", { name: "Reason" });
    const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
    await reason.fill("More work");
    await confirm.click();
    await expect.element(dialog.getByText(message, { exact: true })).toBeVisible();
    await expect.element(reason).toHaveValue("More work");
    await expect.element(confirm).toBeEnabled();
    expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
    await expect.element(page.getByText("Reopened Alpha", { exact: true })).not.toBeInTheDocument();
    await reason.fill("Revised reason");
    await confirm.click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(run.mock.calls.map(([, { input }]) => input.reason)).toEqual([
      "More work",
      "Revised reason",
    ]);
  },
);

it.each([
  ["dispatch", new PluginCardError({ reason: "reopen-outcome-unknown", detail: "Timed out" })],
  ["the transport", new EnvironmentRpcUnavailableError({ environmentId, message: "Offline" })],
] as const)(
  "tells the user to check the Board when %s cannot confirm the reopen",
  async (_, error) => {
    using fixture = reopenBoardFixture();
    using _run = vi.spyOn(runsAtoms.reopenInitiative, "run").mockReturnValue(Effect.fail(error));
    await using screen = await render(fixture.ui(), reopenRenderOptions);
    const dialog = await openReopenDialog(screen);
    await dialog.getByRole("textbox", { name: "Reason" }).fill("More work");
    await dialog.getByRole("button", { name: "Reopen initiative" }).click();
    await expect
      .element(
        dialog.getByText(
          "RuCode couldn't confirm the reopen. Check the Board before trying again.",
          { exact: true },
        ),
      )
      .toBeVisible();
    expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
    await expect.element(page.getByText("Reopened Alpha", { exact: true })).not.toBeInTheDocument();
  },
);

it("disables Reopen… offline and disables confirmation if the connection drops in the dialog", async () => {
  using fixture = reopenBoardFixture({ multiple: true });
  using run = vi
    .spyOn(runsAtoms.reopenInitiative, "run")
    .mockReturnValue(Effect.succeed({ slug: "alpha" }));
  await using screen = await render(fixture.ui({ online: false }), reopenRenderOptions);
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  const reopen = page.getByRole("menuitem", { name: "Reopen…" });
  await expect.element(reopen).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await screen.rerender(fixture.ui());
  const dialog = await openReopenDialog(screen);
  await dialog.getByRole("textbox", { name: "Reason" }).fill("More work");
  const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
  await expect.element(confirm).toBeEnabled();
  await screen.rerender(fixture.ui({ online: false }));
  await expect.element(confirm).toBeDisabled();
  await screen.rerender(fixture.ui());
  await expect.element(confirm).toBeEnabled();
  expect(run).not.toHaveBeenCalled();
});

it("disables Reopen… without permission and disables confirmation if permission is revoked", async () => {
  using fixture = reopenBoardFixture();
  fixture.setPermission(false);
  await using screen = await render(fixture.ui(), reopenRenderOptions);
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Reopen…" }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await act(() => fixture.setPermission(true));
  const dialog = await openReopenDialog(screen);
  await dialog.getByRole("textbox", { name: "Reason" }).fill("More work");
  const confirm = dialog.getByRole("button", { name: "Reopen initiative" });
  await expect.element(confirm).toBeEnabled();
  await act(() => fixture.setPermission(false));
  await expect.element(confirm).toBeDisabled();
});

it("enables Reopen… with permission even if Board placement edits are unavailable", async () => {
  using fixture = reopenBoardFixture({ writable: false });
  await using screen = await render(fixture.ui(), reopenRenderOptions);
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Remove from board" }))
    .toHaveAttribute("aria-disabled", "true");
  await expect.element(page.getByRole("menuitem", { name: "Reopen…" })).toBeEnabled();
});

it("marks a card that moved itself until it is opened, and opening it clears the mark and opens its chat", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(
      environmentId,
      [
        {
          ...liveInitiative("alpha", "Alpha"),
          orchestratorThreadId: ThreadId.make("thread-alpha"),
        },
        liveInitiative("bravo", "Bravo"),
      ],
      {
        board: boardState([
          placement("alpha", "now", 0, { movedItselfFrom: "later" }),
          placement("bravo", "now", 1),
        ]),
      },
    ),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await expect.element(alpha.getByText("→ Moved itself from Later", { exact: true })).toBeVisible();
  await expect.element(alpha).toHaveAttribute("href", "/env-a/thread-alpha");
  const bravo = screen.getByRole("link", { name: /Bravo/ });
  await expect.element(bravo).toHaveAttribute("href", "/board?environmentId=env-a&slug=bravo");
  expect(bravo.element().textContent).not.toContain("Moved itself");

  await alpha.click();
  await expect.element(screen.getByText("Chat test marker")).toBeVisible();
  expect(router.state.location.pathname).toBe("/env-a/thread-alpha");
  expect(edits.sent).toEqual([
    { environmentId, input: { edit: { kind: "seen", slug: "alpha" }, expectedRevision: 3 } },
  ]);
});

it("reorders a card within Now by dragging it and shows the new order from the next snapshot", async () => {
  await using _wide = await wideViewport();
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockImplementation(() => use(BoardEnvironments));
  const initiatives = [
    liveInitiative("alpha", "Alpha"),
    liveInitiative("bravo", "Bravo"),
    liveInitiative("charlie", "Charlie"),
  ];
  const snapshot = (order: ReadonlyArray<string>) =>
    readyEnvironment(environmentId, initiatives, {
      board: boardState(order.map((slug, index) => placement(slug, "now", index))),
    });
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(
    <BoardEnvironments value={[snapshot(["alpha", "bravo", "charlie"])]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
    { router: false },
  );
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await expect.element(alpha).toBeVisible();
  const charlie = laneCard(screen.container, "Now", "charlie")!;

  await drag(alpha.element(), charlie, () =>
    vi.waitFor(() => {
      // Sorting slides Charlie up into Alpha's place once Alpha is over it.
      expect((charlie as HTMLElement).style.transform).toMatch(/translate3d\(0px, -/);
    }),
  );

  await vi.waitFor(() => {
    expect(edits.sent).toEqual([
      {
        environmentId,
        input: {
          edit: { kind: "move", slug: "alpha", lane: "now", index: 2 },
          expectedRevision: 3,
        },
      },
    ]);
  });
  expect(laneSlugs(screen.container, "Now")).toEqual(["alpha", "bravo", "charlie"]);
  expect(router.state.location.search.slug).toBeUndefined();

  await screen.rerender(
    <BoardEnvironments value={[snapshot(["bravo", "charlie", "alpha"])]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
  );
  await vi.waitFor(() => {
    expect(laneSlugs(screen.container, "Now")).toEqual(["bravo", "charlie", "alpha"]);
  });
});

it.each([
  {
    place: "in the gap between two cards",
    dragged: "bravo",
    target: (root: Element) => {
      const above = laneCard(root, "Now", "charlie")!.getBoundingClientRect();
      const below = laneCard(root, "Now", "delta")!.getBoundingClientRect();
      return { x: above.left + above.width / 2, y: (above.bottom + below.top) / 2 };
    },
    makesRoom: { slug: "charlie", direction: -1 },
    index: 2,
  },
  {
    place: "on the lane header",
    dragged: "charlie",
    target: (root: Element) => centerOf(root.querySelector('section[aria-label="Now"] h2')!),
    makesRoom: { slug: "alpha", direction: 1 },
    index: 0,
  },
])(
  "saves the place a card is dragged to when it is released $place of its own lane",
  async ({ dragged, target, makesRoom, index }) => {
    await using _wide = await wideViewport();
    using _connected = connectOnly(environmentId);
    using _permissions = allowBoardActions();
    using edits = captureEdits();
    const slugs = ["alpha", "bravo", "charlie", "delta"];
    using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
      readyEnvironment(
        environmentId,
        slugs.map((slug) => liveInitiative(slug, slug)),
        { board: boardState(slugs.map((slug, order) => placement(slug, "now", order))) },
      ),
    ]);
    const router = boardRouter("/board");
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByRole("link", { name: /delta/ })).toBeVisible();
    const card = laneCard(screen.container, "Now", dragged) as HTMLElement;
    const sibling = laneCard(screen.container, "Now", makesRoom.slug) as HTMLElement;
    const to = target(screen.container);
    const travel = Math.round(to.y - centerOf(card).y);
    const shift = (element: HTMLElement) => new DOMMatrixReadOnly(element.style.transform).m42;

    await drag(card, to, () =>
      vi.waitFor(() => {
        expect(Math.round(shift(card))).toBe(travel);
        // The drop slot registers a render after the card moves; sorting shows when it has.
        expect(Math.sign(shift(sibling))).toBe(makesRoom.direction);
      }),
    );

    await vi.waitFor(() => {
      expect(edits.sent).toEqual([
        {
          environmentId,
          input: {
            edit: { kind: "move", slug: dragged, lane: "now", index },
            expectedRevision: 3,
          },
        },
      ]);
    });
  },
);

it("keeps a closed card held in Done while another card is moved to Done and cancelled", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _close = vi.spyOn(closeHook, "useCloseInitiative").mockReturnValue(() =>
    Promise.resolve({
      type: "closed",
      result: { slug: "alpha", outcome: "unverified", closedAt: now, pair: "none" },
    }),
  );
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(
        environmentId,
        [liveInitiative("alpha", "Alpha"), liveInitiative("bravo", "Bravo")],
        { board: boardState([placement("alpha", "now", 0), placement("bravo", "now", 1)]) },
      ),
    ]);
  const router = boardRouter("/board", true);
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const moveToDone = async (title: string) => {
    await screen.getByRole("button", { name: `Actions for ${title}` }).click();
    await page.getByRole("menuitem", { name: "Move to" }).click();
    await page.getByRole("menuitem", { name: "Done", exact: true }).click();
  };

  await moveToDone("Alpha");
  const first = page.getByRole("dialog", { name: "Close Alpha?" });
  await first.getByRole("radio", { name: /^Unverified/ }).click();
  await first.getByRole("textbox").fill("shipped");
  await first.getByRole("button", { name: "Close initiative" }).click();
  await expect.element(first).not.toBeInTheDocument();

  await moveToDone("Bravo");
  const second = page.getByRole("dialog", { name: "Close Bravo?" });
  await expect.element(second).toBeVisible();
  expect(laneSlugs(screen.container, "Done").toSorted()).toEqual(["alpha", "bravo"]);
  expect(laneSlugs(screen.container, "Now")).toEqual([]);

  await second.getByRole("button", { name: "Cancel" }).click();
  await expect.element(second).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(laneSlugs(screen.container, "Now")).toEqual(["bravo"]);
  });
  expect(laneSlugs(screen.container, "Done")).toEqual(["alpha"]);
});

it("holds a card dropped on Done there while its close dialog is open, and Escape puts it back", async () => {
  await using _wide = await wideViewport();
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")], {
      board: boardState([placement("alpha", "now", 0)]),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await expect.element(alpha).toBeVisible();
  const done = screen.getByRole("region", { name: "Done" });

  await drag(alpha.element(), done.element(), () =>
    expect.element(screen.getByRole("status")).toHaveTextContent("Alpha is over Done."),
  );

  await expect.element(screen.getByRole("dialog", { name: "Close Alpha?" })).toBeVisible();
  expect(laneCard(screen.container, "Done", "alpha")).not.toBeNull();
  expect(laneCard(screen.container, "Now", "alpha")).toBeNull();
  // The release lands on the travelling card; it must not follow its link.
  expect(router.state.location.search.slug).toBeUndefined();

  await userEvent.keyboard("{Escape}");
  await expect
    .element(screen.getByRole("dialog", { name: "Close Alpha?" }))
    .not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(laneCard(screen.container, "Now", "alpha")).not.toBeNull();
  });
  expect(laneCard(screen.container, "Done", "alpha")).toBeNull();
  expect(edits.sent).toEqual([]);
});

it("holds a card moved to Done by its menu, puts it back on Cancel, and keeps it in Done after a close until the snapshot moves it", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  const submitted: PluginInitiativeCloseInput[] = [];
  using _close = vi.spyOn(closeHook, "useCloseInitiative").mockReturnValue((input) => {
    submitted.push(input);
    return Promise.resolve({
      type: "closed",
      result: { slug: "alpha", outcome: "unverified", closedAt: now, pair: "none" },
    });
  });
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockImplementation(() => use(BoardEnvironments));
  const open = readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")], {
    board: boardState([placement("alpha", "now", 0)]),
  });
  const router = boardRouter("/board", true);
  // This fixture supplies the board route.
  await using screen = await render(
    <BoardEnvironments value={[open]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
    { router: false },
  );
  const moveToDone = async () => {
    await screen.getByRole("button", { name: "Actions for Alpha" }).click();
    await page.getByRole("menuitem", { name: "Move to" }).click();
    await page.getByRole("menuitem", { name: "Done", exact: true }).click();
  };

  await moveToDone();
  const dialog = page.getByRole("dialog", { name: "Close Alpha?" });
  await expect.element(dialog).toBeVisible();
  expect(laneCard(screen.container, "Done", "alpha")).not.toBeNull();
  expect(laneCard(screen.container, "Now", "alpha")).toBeNull();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(laneCard(screen.container, "Now", "alpha")).not.toBeNull();
  });
  expect(laneCard(screen.container, "Done", "alpha")).toBeNull();
  const actions = screen.getByRole("button", { name: "Actions for Alpha" });
  await expect.element(actions).toHaveFocus();

  await moveToDone();
  await dialog.getByRole("radio", { name: /^Unverified/ }).click();
  await dialog.getByRole("textbox").fill("shipped");
  await dialog.getByRole("button", { name: "Close initiative" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(submitted).toEqual([
    expect.objectContaining({ slug: "alpha", outcome: "unverified", origin: "board" }),
  ]);
  expect(laneCard(screen.container, "Done", "alpha")).not.toBeNull();
  expect(laneCard(screen.container, "Now", "alpha")).toBeNull();
  await expect.element(actions).toHaveFocus();

  const closed = readyEnvironment(environmentId, [], {
    closedInitiatives: [
      {
        slug: "alpha",
        title: "Alpha",
        outcome: "unverified",
        closedAt: now,
        note: "shipped",
        repoRoots: [],
      },
    ],
    board: boardState([placement("alpha", "done", 0, { closedAt: now, outcome: "unverified" })]),
  });
  await screen.rerender(
    <BoardEnvironments value={[closed]}>
      <RouterProvider router={router} />
    </BoardEnvironments>,
  );
  await vi.waitFor(() => {
    expect(screen.container.querySelectorAll('[data-kanban-card="alpha"]')).toHaveLength(1);
  });
  expect(laneCard(screen.container, "Done", "alpha")).not.toBeNull();
});

it("opens the close and drop dialogs from Close… and Drop… without holding the card in Done", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")])]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  for (const [item, title] of [
    ["Close…", "Close Alpha?"],
    ["Drop…", "Drop Alpha?"],
  ] as const) {
    await screen.getByRole("button", { name: "Actions for Alpha" }).click();
    await page.getByRole("menuitem", { name: item }).click();
    const dialog = page.getByRole("dialog", { name: title });
    await expect.element(dialog).toBeVisible();
    expect(laneCard(screen.container, "Next", "alpha")).not.toBeNull();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
  }
});

it("lists open initiatives that are not on the board in the review view", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(
        environmentId,
        [liveInitiative("alpha", "Alpha"), liveInitiative("bravo", "Bravo")],
        { board: boardState([placement("alpha", "now", 0)]) },
      ),
    ]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("row", { name: /Alpha/ })).toBeVisible();
  await expect.element(screen.getByRole("row", { name: /Bravo/ })).toBeVisible();
});

it("sends a remove edit from Remove from board", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")])]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await page.getByRole("menuitem", { name: "Remove from board" }).click();
  await vi.waitFor(() => {
    expect(edits.sent).toEqual([
      { environmentId, input: { edit: { kind: "remove", slug: "alpha" }, expectedRevision: 3 } },
    ]);
  });
});

it("sends two quick moves on one environment one after the other, the second at the revision the first reached", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  const sent: Array<{
    readonly input: PluginBoardMoveInput;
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
  const moveTo = async (title: string, lane: string) => {
    await screen.getByRole("button", { name: `Actions for ${title}` }).click();
    await page.getByRole("menuitem", { name: "Move to" }).click();
    await page.getByRole("menuitem", { name: lane, exact: true }).click();
  };

  await moveTo("Alpha", "Now");
  await moveTo("Bravo", "Now");
  await arrivals[0]!.promise;
  expect(sent).toHaveLength(1);

  sent[0]!.reply.resolve({ revision: 4 });
  await arrivals[1]!.promise;
  expect(sent.map(({ input }) => input)).toEqual([
    {
      edit: { kind: "move", slug: "alpha", lane: "now", index: Number.MAX_SAFE_INTEGER },
      expectedRevision: 3,
    },
    {
      edit: { kind: "move", slug: "bravo", lane: "now", index: Number.MAX_SAFE_INTEGER },
      expectedRevision: 4,
    },
  ]);
  sent[1]!.reply.resolve({ revision: 5 });
});

it("adds an open initiative that is not on the board, listing every connected environment's newest first", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(
      environmentId,
      [
        { ...liveInitiative("alpha", "Alpha"), lastLedgerEventAt: minutesAgo(5) },
        { ...liveInitiative("bravo", "Bravo"), lastLedgerEventAt: daysAgo(3) },
        { ...liveInitiative("charlie", "Charlie"), lastLedgerEventAt: minutesAgo(60) },
        { ...liveInitiative("delta", "Delta"), closed: true, lastLedgerEventAt: minutesAgo(1) },
      ],
      { board: boardState([placement("alpha", "next", 0)]) },
    ),
    readyEnvironment(
      secondEnvironmentId,
      [
        {
          ...liveInitiative("echo", "Echo"),
          parts: [],
          lastLedgerEventAt: minutesAgo(120),
        },
      ],
      { board: boardState([]) },
    ),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  using fresh = freshRegistry();
  await using screen = await render(
    <RegistryContext.Provider value={fresh.registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  await screen.getByRole("button", { name: "Add initiative" }).click();
  const dialog = page.getByRole("dialog", { name: "Add initiative" });
  await expect.element(dialog).toBeVisible();
  await expect
    .element(dialog.getByPlaceholder("Add an open initiative to the board…"))
    .toBeVisible();
  await expect.element(dialog.getByText("Open, not on the board")).toBeVisible();
  await expect.element(dialog.getByText("Add to Next")).toBeVisible();
  const options = () =>
    dialog
      .getByRole("option")
      .elements()
      .map((option) => option.textContent);
  await vi.waitFor(() => {
    expect(options()).toEqual([
      "Charliedevbox · 1 of 2 merged1h ago",
      "EchoMacBook Pro · No parts yet2h ago",
      "Bravodevbox · 1 of 2 merged3d ago",
    ]);
  });

  await dialog.getByRole("option", { name: /Charlie/ }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(edits.sent).toEqual([
      { environmentId, input: { edit: { kind: "add", slug: "charlie" }, expectedRevision: 3 } },
    ]);
  });
});

it("shows the empty board with its Add initiative button and no lanes when nothing is on the board", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")], {
      board: boardState([]),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  using fresh = freshRegistry();
  await using screen = await render(
    <RegistryContext.Provider value={fresh.registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  await expect.element(screen.getByText("Nothing on the board yet", { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "A card appears when a chat starts planning an initiative, or when you add one.",
      ),
    )
    .toBeVisible();
  for (const name of ["Parked", "Later", "Next", "Now", "Done"]) {
    await expect.element(screen.getByRole("region", { name })).not.toBeInTheDocument();
  }
  const add = screen.getByRole("button", { name: "Add initiative" }).elements();
  expect(add).toHaveLength(2);
  expect(getComputedStyle(add[1]!).backgroundColor).not.toBe(
    getComputedStyle(add[0]!).backgroundColor,
  );
  await userEvent.click(add[1]!);
  const dialog = page.getByRole("dialog", { name: "Add initiative" });
  await expect.element(dialog.getByRole("option", { name: /Alpha/ })).toBeVisible();
});

it("dims an offline machine's card, explains it in a tooltip, and allows no drag, Move to, Close… or Drop…", async () => {
  await using _wide = await wideViewport();
  using _connected = connectOnly(environmentId);
  using _labels = labelEnvironments();
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")]),
    readyEnvironment(secondEnvironmentId, [liveInitiative("bravo", "Bravo")], {
      board: boardState([placement("bravo", "now", 0)]),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const bravo = screen.getByRole("link", { name: /Bravo/ });
  await expect.element(bravo.getByText("Offline", { exact: true })).toBeVisible();
  expect(getComputedStyle(laneCard(screen.container, "Now", "bravo")!).opacity).toBe("0.64");

  await bravo.hover();
  await expect
    .element(
      page.getByText("MacBook Pro is offline. Moving and closing return when it reconnects."),
    )
    .toBeVisible();

  await screen.getByRole("button", { name: "Actions for Bravo" }).click();
  for (const name of ["Move to", "Close…", "Drop…"]) {
    await expect
      .element(page.getByRole("menuitem", { name }))
      .toHaveAttribute("aria-disabled", "true");
  }
  await userEvent.keyboard("{Escape}");

  const next = screen.getByRole("region", { name: "Next" });
  await drag(bravo.element(), next.element(), async () => {});
  // A drag that did start would have finished before this one, so its edit would come first.
  const alpha = screen.getByRole("link", { name: /Alpha/ });
  await drag(alpha.element(), screen.getByRole("region", { name: "Now" }).element(), () =>
    expect.element(screen.getByRole("status")).toHaveTextContent("Alpha is over Now."),
  );
  await vi.waitFor(() => {
    expect(edits.sent.map(({ input }) => input)).toEqual([
      { edit: { kind: "move", slug: "alpha", lane: "now", index: 0 }, expectedRevision: 3 },
    ]);
  });
});

it("shows each environment's notice above the lanes, keeps its cards, and turns moving off while its placements are unreadable", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  using _permissions = allowBoardActions();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")], {
      board: boardState([placement("alpha", "next", 0)], { unreadable: "bad json" }),
    }),
    readyEnvironment(secondEnvironmentId, [liveInitiative("bravo", "Bravo")], {
      readFailure: { at: asOf, detail: "dp exited 1" },
      readAt: minutesAgo(3),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect
    .element(
      screen.getByText(
        "Can't read the board placements on devbox, so moving and closing are off there: bad json",
      ),
    )
    .toBeVisible();
  await expect
    .element(screen.getByText("Couldn't read dispatch on MacBook Pro. Last read 3 min ago."))
    .toBeVisible();
  await expect.element(screen.getByRole("link", { name: /Alpha/ })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /Bravo/ })).toBeVisible();

  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Move to" }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await screen.getByRole("button", { name: "Actions for Bravo" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Move to" }))
    .not.toHaveAttribute("aria-disabled", "true");
});

it.each([
  [
    "move",
    "Couldn't move Alpha",
    "RuCode couldn't confirm the move. The card moves once the board records it.",
  ],
  [
    "add",
    "Couldn't add Bravo",
    "RuCode couldn't confirm the add. The card appears once the board records it.",
  ],
] as const)(
  "says when the outcome of a %s is unknown and leaves the card where the snapshot has it",
  async (kind, title, description) => {
    using _connected = connectOnly(environmentId);
    using _permissions = allowBoardActions();
    using _run = vi
      .spyOn(runsAtoms.moveBoardInitiative, "run")
      .mockReturnValue(
        Effect.fail(new EnvironmentRpcUnavailableError({ environmentId, message: "offline" })),
      );
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([
        readyEnvironment(
          environmentId,
          [liveInitiative("alpha", "Alpha"), liveInitiative("bravo", "Bravo")],
          { board: boardState([placement("alpha", "next", 0)]) },
        ),
      ]);
    const router = boardRouter("/board", true);
    // This fixture supplies the board route.
    using fresh = freshRegistry();
    await using screen = await render(
      <RegistryContext.Provider value={fresh.registry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
      { router: false },
    );
    if (kind === "move") {
      await screen.getByRole("button", { name: "Actions for Alpha" }).click();
      await page.getByRole("menuitem", { name: "Move to" }).click();
      await page.getByRole("menuitem", { name: "Now", exact: true }).click();
    } else {
      await screen.getByRole("button", { name: "Add initiative" }).click();
      await page.getByRole("option", { name: /Bravo/ }).click();
    }
    await expect.element(screen.getByText(title)).toBeVisible();
    await expect.element(screen.getByText(description)).toBeVisible();
    expect(laneSlugs(screen.container, "Next")).toEqual(["alpha"]);
    expect(laneSlugs(screen.container, "Now")).toEqual([]);
  },
);

it("leaves a Done placement without a recorded close out of the review view", async () => {
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(
        environmentId,
        [liveInitiative("alpha", "Alpha"), liveInitiative("ghost", "Ghost")],
        { board: boardState([placement("alpha", "next", 0), placement("ghost", "done", 0)]) },
      ),
    ]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("row", { name: /Alpha/ })).toBeVisible();
  await expect.element(screen.getByRole("row", { name: /Ghost/ })).not.toBeInTheDocument();
});

it("suggests Unverified on a review row whose parts are all merged", async () => {
  using _connected = connectOnly(environmentId);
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
  const row = screen.getByRole("row", { name: /Alpha/ });
  await expect.element(row.getByText("Unverified", { exact: true })).toBeVisible();
  await expect.element(row.getByRole("button", { name: "Close Alpha…" })).toBeVisible();
});
