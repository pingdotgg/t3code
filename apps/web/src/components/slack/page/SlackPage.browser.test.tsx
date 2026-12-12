import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  EnvironmentId,
  SlackChannelId,
  SlackError,
  SlackTeamId,
  SlackTs,
  SlackUserId,
  slackConversationKey,
  type SlackActivityState,
  type SlackConnectionStatus,
  type SlackConversationList,
  type SlackConversationSummary,
  type SlackListTab,
  type SlackRow,
  type SlackSearchResult,
} from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, clickWithFakeTimers, fakeTimers, render, type Screen } from "../../../../test/render";

type Result<A> = AsyncResult.AsyncResult<A, unknown>;

const state = vi.hoisted(() => ({
  environmentId: "environment" as string | null,
  unavailable: false,
  activity: null as unknown,
  lists: {} as Record<string, unknown>,
  searches: {} as Record<string, unknown>,
  listReads: [] as Array<string>,
  searchReads: [] as Array<string>,
  conversations: vi.fn<(tab: string) => void>(),
  atoms: null as null | {
    readonly activity: unknown;
    readonly list: (tab: string) => unknown;
    readonly search: (query: string) => unknown;
  },
  dismiss: null as unknown as ReturnType<typeof vi.fn>,
  realReader: false,
  conversation: null as unknown,
  send: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock(import("~/state/slack"), async () => {
  const { Atom: A, AsyncResult: R } = await import("effect/reactivity");
  const allowed = A.make(true).pipe(A.keepAlive);
  const always = () => allowed;
  const activity = A.make(() => state.activity).pipe(A.keepAlive);
  const listAtoms = new Map<string, Atom.Atom<unknown>>();
  const list = (tab: string) => {
    let atom = listAtoms.get(tab);
    if (atom === undefined) {
      atom = A.make(() => {
        state.listReads.push(tab);
        return state.lists[tab] ?? R.initial(true);
      }).pipe(A.keepAlive);
      listAtoms.set(tab, atom);
    }
    return atom;
  };
  const searchAtoms = new Map<string, Atom.Atom<unknown>>();
  const search = (query: string) => {
    let atom = searchAtoms.get(query);
    if (atom === undefined) {
      atom = A.make(() => {
        state.searchReads.push(query);
        return state.searches[query] ?? R.initial(true);
      }).pipe(A.keepAlive);
      searchAtoms.set(query, atom);
    }
    return atom;
  };
  const conversation = A.make(() => state.conversation).pipe(A.keepAlive);
  state.atoms = { activity, list, search };
  return {
    slackEnvironment: {
      activity: () => activity,
      conversations: ({ input }: { readonly input: { readonly tab: string } }) => {
        state.conversations(input.tab);
        return list(input.tab);
      },
      search: ({ input }: { readonly input: { readonly query: string } }) => search(input.query),
      refreshStatus: { label: "refresh-status", permissionAtom: always },
      dismiss: { label: "dismiss", permissionAtom: always },
      undismiss: { label: "undismiss", permissionAtom: always },
      conversation: () => conversation,
      markSeen: { label: "mark-seen", permissionAtom: always },
      markUnseen: { label: "mark-unseen", permissionAtom: always },
    } as never,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly label: string }) =>
    command.label === "dismiss"
      ? state.dismiss
      : command.label === "send-message"
        ? state.send
        : vi.fn(async () => AsyncResult.success(undefined))) as never,
}));
vi.mock(import("../slackSend"), async () => {
  const { Atom: A } = await import("effect/reactivity");
  const allowed = A.make(true).pipe(A.keepAlive);
  return {
    sendSlackMessage: { label: "send-message", permissionAtom: () => allowed } as never,
  };
});
vi.mock(import("./useSlackPageEnvironmentId"), () => ({
  useSlackPageEnvironmentId: () => state.environmentId as EnvironmentId | null,
  useSlackPageEnvironment: () => ({
    environmentId: state.environmentId as EnvironmentId | null,
    unavailable: state.unavailable,
  }),
}));
vi.mock(import("../SlackConversationReader"), async (original) => {
  const { slackConversationKey: key } = await import("@t3tools/contracts");
  const { SlackConversationReader: Reader } = await original();
  return {
    SlackConversationReader: (props: Parameters<typeof Reader>[0]) =>
      state.realReader ? (
        <Reader {...props} />
      ) : (
        <div data-testid="slack-reader">{`${props.placement} ${key(props.conversation)}`}</div>
      ),
  } as never;
});

import { ToastProvider } from "../../ui/toast";
import { SlackPage } from "./SlackPage";
import { SLACK_LIST_WIDTH_STORAGE_KEY } from "./slackListWidth";
import { slackPageSearchFromUrl } from "./slackPage.logic";

const environmentId = EnvironmentId.make("environment");
const teamId = SlackTeamId.make("T0000000001");
const userId = SlackUserId.make("U0000000009");
const NOW_SECONDS = 1_800_000_000;
const ago = (seconds: number) => SlackTs.make(`${NOW_SECONDS - seconds}.000100`);

const channel = (id: string, name: string): SlackConversationSummary => ({
  id: SlackChannelId.make(id),
  kind: "channel",
  name,
  teamId,
});
const dm = (id: string): SlackConversationSummary => ({
  id: SlackChannelId.make(id),
  kind: "dm",
  name: null,
  teamId,
});

function row(
  author: string,
  conversation: SlackConversationSummary,
  secondsAgo: number,
  overrides: Partial<SlackRow> = {},
): SlackRow {
  const ts = ago(secondsAgo);
  return {
    key: `${conversation.id}@${ts}`,
    ref: {
      channelId: conversation.id,
      ...(conversation.kind === "channel" ? { threadTs: ts } : {}),
    },
    conversation,
    author: { name: author, isBot: false },
    ts,
    preview: `${author} wrote this`,
    unread: true,
    unreadCount: null,
    readable: true,
    permalink: `https://example.slack.com/archives/${conversation.id}`,
    ...overrides,
  };
}

const dana = row("Dana Okafor", channel("C0000000001", "deploys"), 120, { reason: "mention" });
const marcus = row("Marcus Lindqvist", dm("D0000000002"), 540, { reason: "dm" });
const priya = row("Priya Raman", channel("C0000000005", "ci-flaky"), 3600, {
  reason: "mention",
  unread: false,
});
const activityRows = [dana, marcus, priya];

const dmRows = [
  row("Marcus Lindqvist", dm("D0000000002"), 540, { unreadCount: 2 }),
  row("Sam Whitaker", dm("D0000000003"), 7200, { unread: false, unreadCount: 0 }),
];
const threadRows = [
  row("Elena Vasquez", channel("C0000000004", "oncall-payments"), 900, { unread: false }),
];
const channelRows = [
  row("Dana Okafor", channel("C0000000001", "deploys"), 60, {
    ref: { channelId: SlackChannelId.make("C0000000001") },
  }),
  row("Priya Raman", channel("C0000000005", "ci-flaky"), 180, {
    ref: { channelId: SlackChannelId.make("C0000000005") },
  }),
];

const connected: SlackConnectionStatus = { _tag: "connected", userId, teamId };

const activity = (
  rows: ReadonlyArray<SlackRow>,
  status: SlackConnectionStatus = connected,
): Result<SlackActivityState> =>
  AsyncResult.success({ status, rows, listsVersion: { dms: 0, threads: 0, channels: 0 } });

const list = (
  tab: SlackListTab,
  rows: ReadonlyArray<SlackRow>,
  stale = false,
): Result<SlackConversationList> =>
  AsyncResult.success({
    tab,
    rows,
    fetchedAt: "2027-01-15T08:00:00.000Z" as never,
    stale,
    degraded: false,
  });

const searchResult = (query: string, rows: ReadonlyArray<SlackRow>): Result<SlackSearchResult> =>
  AsyncResult.success(
    { query, hits: rows.map((hit) => ({ row: hit })) },
    { timestamp: NOW_SECONDS * 1000 },
  );

const failure = (error: unknown): Result<never> => AsyncResult.failure(Cause.fail(error));
const busy = (retryAfterSeconds?: number) =>
  failure(
    new SlackError({
      reason: "rate-limited",
      message: "busy",
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    }),
  );
const dropped = () =>
  failure(new EnvironmentRpcUnavailableError({ environmentId, message: "offline" }));

function setup(initial: Result<SlackActivityState> = activity(activityRows)) {
  state.environmentId = environmentId;
  state.unavailable = false;
  state.activity = initial;
  state.lists = { dms: list("dms", dmRows), threads: list("threads", threadRows) };
  state.searches = {};
  state.listReads = [];
  state.searchReads = [];
  state.conversations.mockClear();
  state.dismiss = vi.fn(async () => AsyncResult.success(undefined));
  state.realReader = false;
  state.conversation = AsyncResult.initial(true);
  state.send = vi.fn(() => new Promise(() => {}));
  localStorage.removeItem(SLACK_LIST_WIDTH_STORAGE_KEY);
  const registry = AtomRegistry.make();
  const atoms = state.atoms!;
  const refresh = (atom: unknown) =>
    act(() => registry.refresh(atom as Atom.Atom<Result<unknown>>));
  return {
    registry,
    setActivity: (next: Result<SlackActivityState>) => {
      state.activity = next;
      return refresh(atoms.activity);
    },
    setList: (tab: SlackListTab, next: Result<SlackConversationList>) => {
      state.lists[tab] = next;
      return refresh(atoms.list(tab));
    },
  };
}

async function renderPage(
  registry: AtomRegistry.AtomRegistry,
  { path = "/slack", width = 1200 }: { readonly path?: string; readonly width?: number } = {},
) {
  const root = createRootRoute({
    component: () => (
      <ToastProvider>
        <Outlet />
      </ToastProvider>
    ),
  });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const slack = createRoute({
    getParentRoute: () => chat,
    path: "slack",
    validateSearch: slackPageSearchFromUrl,
    component: SlackPage,
  });
  const sourceControlSettings = createRoute({
    getParentRoute: () => chat,
    path: "settings/source-control",
    validateSearch: (raw: Record<string, unknown>) => raw,
    component: () => <div data-testid="source-control-settings" />,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([slack, sourceControlSettings])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  const container = document.createElement("div");
  container.style.width = `${width}px`;
  container.style.height = "700px";
  container.style.display = "flex";
  // The page reads its own route's search params, which the default test router lacks.
  const screen = await render(
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false, container },
  );
  return { ...screen, router };
}

const tabTexts = (screen: Screen) =>
  [...screen.container.querySelectorAll("[data-slot=toggle-group] button")].map(
    (button) => button.textContent,
  );
const pressedTabs = (screen: Screen) =>
  [...screen.container.querySelectorAll("[data-slot=toggle-group] button[aria-pressed=true]")].map(
    (button) => button.textContent,
  );
const tab = (screen: Screen, label: string) =>
  screen.getByRole("button", { name: new RegExp(`^${label}`) });
const searchBox = (screen: Screen) => screen.getByRole("searchbox", { name: "Search Slack" });
const skeletons = (screen: Screen) =>
  screen.container.querySelectorAll("[data-slot=skeleton]").length;
const listItem = (screen: Screen, author: string) => {
  const item = [...screen.container.querySelectorAll<HTMLElement>("[role=listitem]")].find(
    (element) => element.textContent?.includes(author),
  );
  if (item === undefined) throw new Error(`No row for ${author}`);
  return item;
};

it("opens on Activity grouped New and Earlier, with an idle reader pane", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry);
  await expect.element(screen.getByRole("heading", { name: "Slack", level: 1 })).toBeVisible();
  const fresh = screen.getByRole("region", { name: "New" });
  await expect.element(fresh).toBeVisible();
  expect(fresh.element().textContent).toContain("Dana Okafor");
  expect(fresh.element().textContent).toContain("Marcus Lindqvist");
  expect(screen.getByRole("region", { name: "Earlier" }).element().textContent).toContain(
    "Priya Raman",
  );
  expect(pressedTabs(screen)).toEqual(["Activity2"]);
  await expect.element(screen.getByText("Pick a conversation to read it here")).toBeVisible();
  expect(state.conversations).not.toHaveBeenCalled();
  expect(state.listReads).toEqual([]);

  await userEvent.click(tab(screen, "DMs"));
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
  expect(state.listReads).toEqual(["dms"]);
  expect(new Set(state.conversations.mock.calls.map(([listTab]) => listTab))).toEqual(
    new Set(["dms"]),
  );
});

it("keeps the last unread count for each visited tab and hides zero counts", async () => {
  const { registry, setActivity, setList } = setup();
  state.lists.threads = list("threads", [{ ...threadRows[0]!, unread: true }]);
  state.lists.channels = list("channels", channelRows);
  await using screen = await renderPage(registry);
  await expect.element(tab(screen, "Activity")).toBeVisible();
  expect(tabTexts(screen)).toEqual(["Activity2", "DMs", "Threads", "Channels"]);

  await userEvent.click(tab(screen, "DMs"));
  await expect.element(tab(screen, "DMs")).toHaveTextContent("DMs1");
  expect(tabTexts(screen)).toEqual(["Activity2", "DMs1", "Threads", "Channels"]);

  await userEvent.click(tab(screen, "Threads"));
  await expect.element(screen.getByText("Elena: Elena Vasquez wrote this")).toBeVisible();
  expect(state.listReads).toEqual(["dms", "threads"]);
  expect(tabTexts(screen)).toEqual(["Activity2", "DMs1", "Threads1", "Channels"]);

  await userEvent.click(tab(screen, "Channels"));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  expect(tabTexts(screen)).toEqual(["Activity2", "DMs1", "Threads1", "Channels"]);

  await userEvent.click(tab(screen, "DMs"));
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
  await setList("dms", AsyncResult.initial(true));
  expect(tabTexts(screen)).toEqual(["Activity2", "DMs1", "Threads1", "Channels"]);
  await setList("dms", list("dms", []));
  await expect.element(screen.getByText("No direct messages yet")).toBeVisible();
  await userEvent.click(tab(screen, "Activity"));
  await expect.element(screen.getByRole("region", { name: "New" })).toBeVisible();
  expect(tabTexts(screen)).toEqual(["Activity2", "DMs", "Threads1", "Channels"]);

  state.environmentId = EnvironmentId.make("other-environment");
  await setActivity(activity([]));
  expect(tabTexts(screen)).toEqual(["Activity", "DMs", "Threads", "Channels"]);
});

it("requests only Channels when opened from Activity", async () => {
  const { registry } = setup();
  state.lists.channels = list("channels", channelRows);
  await using screen = await renderPage(registry, { path: "/slack?tab=activity" });
  expect(state.conversations).not.toHaveBeenCalled();
  expect(state.listReads).toEqual([]);

  await userEvent.click(tab(screen, "Channels"));
  await expect.element(screen.getByText("Recent", { exact: true })).toBeVisible();
  expect(state.listReads).toEqual(["channels"]);
  await expect
    .element(screen.getByText("Showing channels you've been active in recently."))
    .toBeVisible();
  expect(screen.router.state.location.search).toMatchObject({ tab: "channels" });
});

it("shows skeleton rows until the Activity snapshot arrives", async () => {
  const { registry, setActivity } = setup(AsyncResult.initial(true));
  await using screen = await renderPage(registry);
  expect(skeletons(screen)).toBeGreaterThan(0);
  expect(screen.container.querySelectorAll("[role=listitem]")).toHaveLength(0);
  expect(screen.container.textContent).not.toContain("Pick a conversation");

  await setActivity(activity(activityRows));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  expect(skeletons(screen)).toBe(0);
});

it("shows skeleton rows while reconnecting without a user, then the not-connected view across the page", async () => {
  const { registry, setActivity } = setup(activity([], { _tag: "reconnecting" }));
  await using screen = await renderPage(registry);
  expect(skeletons(screen)).toBeGreaterThan(0);

  await setActivity(
    activity([], { _tag: "not-connected", reason: "unauthenticated", command: "mcp-gateway" }),
  );
  await expect.element(screen.getByRole("button", { name: "Connect Slack" })).toBeVisible();
  expect(skeletons(screen)).toBe(0);
  expect(screen.container.querySelector("[data-slot=toggle-group]")).toBeNull();
  expect(screen.container.querySelector("input")).toBeNull();
  expect(screen.container.textContent).not.toContain("Pick a conversation");
  await expect.element(screen.getByRole("heading", { name: "Slack", level: 1 })).toBeVisible();
});

it("shows You're all caught up when Activity has no rows", async () => {
  const { registry } = setup(activity([]));
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("You're all caught up")).toBeVisible();
  await expect
    .element(screen.getByText("Mentions, replies in your threads and direct messages show up here"))
    .toBeVisible();
  expect(tabTexts(screen)[0]).toBe("Activity");
});

it("shows the reconnecting banner over a usable page, and removes it once connected", async () => {
  const { registry, setActivity } = setup(
    activity(activityRows, { _tag: "reconnecting", userId, teamId }),
  );
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Live updates paused. Reconnecting…")).toBeVisible();
  await expect.element(searchBox(screen)).toBeVisible();
  await userEvent.click(listItem(screen, "Dana Okafor").querySelector("button")!);
  await expect.element(screen.getByTestId("slack-reader")).toBeVisible();

  await setActivity(activity(activityRows));
  await expect
    .element(screen.getByText("Live updates paused. Reconnecting…"))
    .not.toBeInTheDocument();
});

it("shows Slack isn't available without an environment", async () => {
  const { registry } = setup();
  state.environmentId = null;
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Slack isn't available here right now.")).toBeVisible();
  expect(screen.container.querySelector("[data-slot=toggle-group]")).toBeNull();
});

it("shows Slack isn't available when the subscription fails, and Try again shows the page", async () => {
  const { registry } = setup(failure(new Error("no read grant")));
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Slack isn't available here right now.")).toBeVisible();

  state.activity = activity(activityRows);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
});

it("keeps the chosen environment's unavailable state while it is down, then restores its open conversation and query", async () => {
  const { registry, setActivity } = setup();
  await using screen = await renderPage(registry, { path: "/slack?channel=D0000000002&q=marcus" });
  await expect.element(screen.getByTestId("slack-reader")).toBeVisible();

  state.unavailable = true;
  await setActivity(activity(activityRows));
  await expect.element(screen.getByText("Slack isn't available here right now.")).toBeVisible();
  expect(screen.container.querySelector("[data-testid=slack-reader]")).toBeNull();
  expect(screen.container.querySelector("[data-slot=toggle-group]")).toBeNull();
  expect(screen.router.state.location.search).toMatchObject({
    channel: "D0000000002",
    q: "marcus",
  });

  state.unavailable = false;
  await setActivity(activity(activityRows));
  await expect.element(screen.getByTestId("slack-reader")).toHaveTextContent("page D0000000002");
  expect(screen.router.state.location.search).toMatchObject({
    channel: "D0000000002",
    q: "marcus",
  });
});

it("opens source control settings scoped to the page's environment from Slack settings", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry);
  await userEvent.click(screen.getByRole("button", { name: "Slack options" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Slack settings" }));
  await expect.element(screen.getByTestId("source-control-settings")).toBeInTheDocument();
  const { pathname, search, hash } = screen.router.state.location;
  expect(pathname).toBe("/settings/source-control");
  expect(search).toMatchObject({ machine: "environment" });
  expect(hash).toBe("slack");
});

it("opens source control settings scoped to the page's environment from Connect Slack", async () => {
  const { registry } = setup(
    activity([], { _tag: "not-connected", reason: "unauthenticated", command: "mcp-gateway" }),
  );
  await using screen = await renderPage(registry);
  await userEvent.click(screen.getByRole("button", { name: "Connect Slack" }));
  await expect.element(screen.getByTestId("source-control-settings")).toBeInTheDocument();
  const { pathname, search, hash } = screen.router.state.location;
  expect(pathname).toBe("/settings/source-control");
  expect(search).toMatchObject({ machine: "environment" });
  expect(hash).toBe("slack");
});

it("shows skeleton rows while a list is pending, then its empty state", async () => {
  const { registry, setList } = setup();
  state.lists.dms = AsyncResult.initial(true);
  await using screen = await renderPage(registry);
  using _timers = fakeTimers();
  await userEvent.click(tab(screen, "DMs"));
  expect(skeletons(screen)).toBe(12);

  await act(() => vi.advanceTimersByTime(29_999));
  await setList("dms", list("dms", []));
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(screen.getByText("No direct messages yet")).toBeVisible();
  expect(skeletons(screen)).toBe(0);
  await expect
    .element(screen.getByText("Slack is busy. Try again in a moment."))
    .not.toBeInTheDocument();
});

it.each([
  ["threads", "No threads yet", "Threads you've replied in show up here"],
  ["channels", "No recent channels", "Channels you've posted or been mentioned in show up here"],
] as const)("shows the %s empty state", async (listTab, title, description) => {
  const { registry } = setup();
  state.lists[listTab] = list(listTab, []);
  await using screen = await renderPage(registry, { path: `/slack?tab=${listTab}` });
  await expect.element(screen.getByText(title)).toBeVisible();
  await expect.element(screen.getByText(description)).toBeVisible();
  expect(screen.container.textContent).not.toContain("Recent");
});

it("says Slack is busy for a rate-limited list, and Try again shows the rows", async () => {
  const { registry } = setup();
  state.lists.threads = busy(30);
  await using screen = await renderPage(registry, { path: "/slack?tab=threads" });
  await expect.element(screen.getByText("Slack is busy. Try again in 30 seconds.")).toBeVisible();
  const reads = state.listReads.filter((read) => read === "threads").length;

  state.lists.threads = list("threads", threadRows);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect.element(screen.getByText("Elena: Elena Vasquez wrote this")).toBeVisible();
  expect(state.listReads.filter((read) => read === "threads")).toHaveLength(reads + 1);
});

it("says Slack is busy in a moment when the rate limit gives no wait", async () => {
  const { registry } = setup();
  state.lists.dms = busy();
  await using screen = await renderPage(registry, { path: "/slack?tab=dms" });
  await expect.element(screen.getByText("Slack is busy. Try again in a moment.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
});

it.each([
  ["a dropped connection", dropped],
  ["a Slack error", () => failure(new SlackError({ reason: "unavailable", message: "offline" }))],
  ["a request that ended with no result", () => AsyncResult.initial(false)],
  ["a defect", () => AsyncResult.failure(Cause.die(new Error("boom")))],
])(
  "says Couldn't load conversations after %s, and Try again re-reads that list",
  async (_, outcome) => {
    const { registry } = setup();
    state.lists.channels = outcome();
    await using screen = await renderPage(registry, { path: "/slack?tab=channels" });
    await expect.element(screen.getByText("Couldn't load conversations")).toBeVisible();
    expect(skeletons(screen)).toBe(0);

    state.lists.channels = list("channels", channelRows);
    const retry = screen.getByRole("button", { name: "Try again" });
    await expect.element(retry).toBeEnabled();
    await userEvent.click(retry);
    await expect.element(screen.getByText("Recent", { exact: true })).toBeVisible();
    expect(state.listReads).toEqual(["channels", "channels"]);
  },
);

it("offers Try again at the 30-second deadline and gives the retry a fresh deadline", async () => {
  const { registry, setList } = setup();
  state.lists.dms = AsyncResult.initial(true);
  await using screen = await renderPage(registry);
  using _timers = fakeTimers();
  const busyView = screen.getByText("Slack is busy. Try again in a moment.");
  const retry = screen.getByRole("button", { name: "Try again" });

  await clickWithFakeTimers(tab(screen, "DMs"));
  expect(skeletons(screen)).toBe(12);
  await act(() => vi.advanceTimersByTime(29_999));
  expect(skeletons(screen)).toBe(12);
  await expect.element(busyView).not.toBeInTheDocument();

  await act(() => vi.advanceTimersByTime(1));
  await expect.element(busyView).toBeVisible();
  await expect.element(retry).toBeEnabled();
  expect(skeletons(screen)).toBe(0);
  expect(state.listReads).toEqual(["dms"]);

  await act(() => vi.advanceTimersByTime(60_000));
  await expect.element(busyView).toBeVisible();
  await expect.element(retry).toBeEnabled();
  expect(state.listReads).toEqual(["dms"]);
  await clickWithFakeTimers(retry);
  expect(state.listReads).toEqual(["dms", "dms"]);
  expect(skeletons(screen)).toBe(12);
  await expect.element(retry).not.toBeInTheDocument();

  await act(() => vi.advanceTimersByTime(29_999));
  expect(skeletons(screen)).toBe(12);
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(busyView).toBeVisible();
  await expect.element(retry).toBeEnabled();

  await setList("dms", list("dms", dmRows));
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
  await expect.element(busyView).not.toBeInTheDocument();
});

it("gives another pending tab its own deadline and surfaces a Slack error after it", async () => {
  const { registry, setList } = setup();
  state.lists.dms = AsyncResult.initial(true);
  state.lists.threads = AsyncResult.initial(true);
  await using screen = await renderPage(registry);
  using _timers = fakeTimers();
  const busyView = screen.getByText("Slack is busy. Try again in a moment.");

  await clickWithFakeTimers(tab(screen, "DMs"));
  await act(() => vi.advanceTimersByTime(29_999));
  await clickWithFakeTimers(tab(screen, "Threads"));
  await act(() => vi.advanceTimersByTime(29_999));
  expect(skeletons(screen)).toBe(12);
  await expect.element(busyView).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(busyView).toBeVisible();

  await setList("threads", busy(12));
  await expect.element(screen.getByText("Slack is busy. Try again in 12 seconds.")).toBeVisible();
  await expect.element(busyView).not.toBeInTheDocument();
  const retry = screen.getByRole("button", { name: "Try again" });
  await expect.element(retry).toBeEnabled();
  state.lists.threads = AsyncResult.waiting(busy(12));
  await clickWithFakeTimers(retry);
  expect(state.listReads).toEqual(["dms", "threads", "threads", "threads"]);
  await expect.element(retry).toBeDisabled();
  await act(() => vi.advanceTimersByTime(29_999));
  await expect.element(retry).toBeDisabled();
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(retry).toBeEnabled();
  await expect.element(screen.getByText("Slack is busy. Try again in 12 seconds.")).toBeVisible();
});

it("gives each new search its own 30-second deadline", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry);
  using _timers = fakeTimers();
  const busyView = screen.getByText("Slack is busy. Try again in a moment.");
  const searchFor = async (text: string) => {
    await userEvent.fill(searchBox(screen), text);
    await userEvent.keyboard("{Enter}");
  };

  await searchFor("alpha");
  await act(() => vi.advanceTimersByTime(30_000));
  await expect.element(busyView).toBeVisible();

  await searchFor("beta");
  expect(skeletons(screen)).toBe(12);
  await expect.element(busyView).not.toBeInTheDocument();

  await act(() => vi.advanceTimersByTime(20_000));
  await searchFor("gamma");
  await act(() => vi.advanceTimersByTime(29_999));
  expect(skeletons(screen)).toBe(12);
  await expect.element(busyView).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(busyView).toBeVisible();
  expect(state.searchReads).toEqual(["alpha", "beta", "gamma"]);
});

it("marks a stale list as possibly out of date", async () => {
  const { registry } = setup();
  state.lists.dms = list("dms", dmRows, true);
  await using screen = await renderPage(registry, { path: "/slack?tab=dms" });
  await expect
    .element(screen.getByText("Slack's search limit was reached, so this list may be out of date."))
    .toBeVisible();
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
});

it("searches once on Enter with the trimmed text, never while typing, and groups the hits", async () => {
  const { registry } = setup();
  state.searches.readiness = searchResult("readiness", [
    row("Ravi Menon", channel("C0000000001", "deploys"), 3600),
    row("Kofi Mensah", channel("C0000000006", "platform-infra"), 5 * 86_400),
    row("Alex Moreau", channel("C0000000007", "payments-eng"), 9 * 86_400),
  ]);
  await using screen = await renderPage(registry);
  await userEvent.type(searchBox(screen), "  readiness  ");
  expect(state.searchReads).toEqual([]);
  await expect.element(screen.getByRole("region", { name: "New" })).toBeVisible();
  expect(state.conversations).not.toHaveBeenCalled();

  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("region", { name: "Today and yesterday · 1" }))
    .toBeVisible();
  await expect.element(screen.getByRole("status")).toHaveTextContent("3 results");
  const older = screen.getByRole("region", { name: "Older · 2" });
  expect(older.element().textContent).toContain("Kofi Mensah");
  expect(older.element().textContent).toContain("Alex Moreau");
  expect(screen.container.textContent).not.toContain("Unread");
  expect(state.searchReads).toEqual(["readiness"]);
  expect(screen.router.state.location.search).toMatchObject({ q: "readiness" });
  expect(pressedTabs(screen)).toEqual([]);
  expect(state.conversations).not.toHaveBeenCalled();
  await userEvent.hover(listItem(screen, "Ravi Menon"));
  expect(screen.container.querySelector("[aria-label='Dismiss']")).toBeNull();

  await userEvent.keyboard("{Enter}");
  expect(state.searchReads).toEqual(["readiness"]);
});

it.each(["activity", "dms", "threads", "channels"])(
  "shows an empty search with a filter hint and requests no lists on %s",
  async (listTab) => {
    const { registry } = setup();
    state.searches.nothing = searchResult("nothing", []);
    await using screen = await renderPage(registry, { path: `/slack?tab=${listTab}&q=nothing` });
    await expect.element(screen.getByText("No messages match")).toBeVisible();
    await expect.element(screen.getByRole("status")).toHaveTextContent("No results");
    await expect
      .element(screen.getByText("Try fewer words, or Slack filters like in:#channel or from:@name"))
      .toBeVisible();
    expect(state.conversations).not.toHaveBeenCalled();
    expect(state.listReads).toEqual([]);
  },
);

it("announces Searching… while a search is pending, then the result count", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry, { path: "/slack?q=deploys" });
  await expect.element(screen.getByRole("status")).toHaveTextContent("Searching…");

  state.searches.deploys = searchResult("deploys", [dana]);
  await act(() => registry.refresh(state.atoms!.search("deploys") as Atom.Atom<Result<unknown>>));
  await expect.element(screen.getByRole("status")).toHaveTextContent("1 result");
  expect(screen.getByRole("status").element().textContent).not.toContain("Searching");
});

it("says Slack is busy for a rate-limited search", async () => {
  const { registry } = setup();
  state.searches.deploys = busy(12);
  await using screen = await renderPage(registry, { path: "/slack?q=deploys" });
  await expect.element(screen.getByText("Slack is busy. Try again in 12 seconds.")).toBeVisible();
});

it("says Couldn't search Slack after a dropped connection, and Try again re-runs the query", async () => {
  const { registry } = setup();
  state.searches.deploys = dropped();
  await using screen = await renderPage(registry, { path: "/slack?q=deploys" });
  await expect.element(screen.getByText("Couldn't search Slack").last()).toBeVisible();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Couldn't search Slack");

  state.searches.deploys = searchResult("deploys", [dana]);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  expect(state.searchReads).toEqual(["deploys", "deploys"]);
});

it.each([
  ["Escape", (screen: Screen) => userEvent.type(searchBox(screen), "{Escape}")],
  [
    "the clear button",
    (screen: Screen) => userEvent.click(screen.getByRole("button", { name: "Clear search" })),
  ],
  ["picking a tab", (screen: Screen) => userEvent.click(tab(screen, "DMs"))],
])("leaves the search results on %s", async (_, leave) => {
  const { registry } = setup();
  state.searches.deploys = searchResult("deploys", [dana]);
  await using screen = await renderPage(registry, { path: "/slack?q=deploys" });
  await expect.element(searchBox(screen)).toHaveValue("deploys");
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();

  await leave(screen);
  await expect.element(searchBox(screen)).toHaveValue("");
  expect(screen.router.state.location.search).not.toHaveProperty("q");
  expect(pressedTabs(screen)).toHaveLength(1);
  await expect
    .element(screen.getByRole("button", { name: "Clear search" }))
    .not.toBeInTheDocument();
});

it("opens a row in the page reader, writes it to the URL and highlights it", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry);
  await userEvent.click(listItem(screen, "Dana Okafor").querySelector("button")!);
  await expect
    .element(screen.getByTestId("slack-reader"))
    .toHaveTextContent(`page ${slackConversationKey(dana.ref)}`);
  expect(screen.router.state.location.search).toMatchObject({
    channel: dana.ref.channelId,
    thread: dana.ref.threadTs,
  });
  expect(
    listItem(screen, "Dana Okafor").querySelector("button")!.getAttribute("aria-current"),
  ).toBe("true");
  expect(screen.container.textContent).not.toContain("Pick a conversation");
});

it("opens the reader for a channel and thread named in the URL", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry, {
    // The router writes a thread ts as a JSON string, so a link it made keeps the trailing zeros.
    path: `/slack?channel=${priya.ref.channelId}&thread=${encodeURIComponent(JSON.stringify(priya.ref.threadTs))}`,
  });
  await expect
    .element(screen.getByTestId("slack-reader"))
    .toHaveTextContent(`page ${priya.ref.channelId}/${priya.ref.threadTs}`);
});

it("keeps the open Activity row under New until another row is opened", async () => {
  const { registry, setActivity } = setup();
  await using screen = await renderPage(registry);
  await userEvent.click(listItem(screen, "Dana Okafor").querySelector("button")!);
  const readDana = { ...dana, unread: false };
  await setActivity(activity([readDana, marcus, priya]));
  const fresh = screen.getByRole("region", { name: "New" });
  const earlier = screen.getByRole("region", { name: "Earlier" });
  expect(fresh.element().textContent).toContain("Dana Okafor");
  expect(earlier.element().textContent).not.toContain("Dana Okafor");

  await userEvent.click(listItem(screen, "Marcus Lindqvist").querySelector("button")!);
  await setActivity(activity([readDana, { ...marcus, unread: false }, priya]));
  expect(screen.getByRole("region", { name: "New" }).element().textContent).toContain(
    "Marcus Lindqvist",
  );
  expect(screen.getByRole("region", { name: "New" }).element().textContent).not.toContain(
    "Dana Okafor",
  );
  expect(screen.getByRole("region", { name: "Earlier" }).element().textContent).toContain(
    "Dana Okafor",
  );
});

it("keeps a row that arrives in the open conversation under New once it is seen", async () => {
  const { registry, setActivity } = setup();
  await using screen = await renderPage(registry);
  await userEvent.click(listItem(screen, "Marcus Lindqvist").querySelector("button")!);
  const followUp = row("Marcus Lindqvist", dm("D0000000002"), 60, {
    reason: "dm",
    preview: "Marcus follow-up",
  });
  await setActivity(activity([dana, marcus, followUp, priya]));
  await setActivity(
    activity([dana, { ...marcus, unread: false }, { ...followUp, unread: false }, priya]),
  );
  expect(screen.getByRole("region", { name: "New" }).element().textContent).toContain(
    "Marcus follow-up",
  );
  expect(screen.getByRole("region", { name: "Earlier" }).element().textContent).not.toContain(
    "Marcus follow-up",
  );
});

it("dismisses an Activity row with Undo, and offers no Dismiss on list rows", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry);
  await userEvent.hover(listItem(screen, "Marcus Lindqvist"));
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }).nth(1));
  expect(state.dismiss).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { key: marcus.key },
  });
  await expect.element(page.getByText("Dismissed")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Undo" })).toBeVisible();

  await userEvent.click(tab(screen, "DMs"));
  await userEvent.hover(listItem(screen, "Sam Whitaker"));
  expect(screen.container.querySelector("[aria-label='Dismiss']")).toBeNull();
});

it("shows the list or the reader on a narrow page, and Back returns to the list", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry, { width: 600 });
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  await expect.element(screen.getByText("Pick a conversation to read it here")).not.toBeVisible();

  const danaButton = listItem(screen, "Dana Okafor").querySelector("button")!;
  await userEvent.click(danaButton);
  await expect.element(screen.getByTestId("slack-reader")).toBeVisible();
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).not.toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Back" })).toHaveFocus();

  await userEvent.click(screen.getByRole("button", { name: "Back" }));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  await expect.element(page.elementLocator(danaButton)).toHaveFocus();
  expect(screen.router.state.location.search).not.toHaveProperty("channel");
  await expect.element(screen.getByTestId("slack-reader")).not.toBeInTheDocument();
});

it("moves focus to the search box when Back closes a conversation that is not in Activity", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry, {
    path: "/slack?channel=C0000000042",
    width: 600,
  });
  await expect.element(screen.getByTestId("slack-reader")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Back" }));
  await expect.element(searchBox(screen)).toHaveFocus();
});

it("shows both columns on a wide page with no Back", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry, { path: `/slack?channel=${dana.ref.channelId}` });
  await expect.element(screen.getByTestId("slack-reader")).toBeVisible();
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  const back = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Back",
  );
  await expect.element(page.elementLocator(back!)).not.toBeVisible();
});

const separator = (screen: Screen) =>
  screen.getByRole("separator", { name: "Resize list" }).element() as HTMLElement;
const listWidth = (screen: Screen) =>
  separator(screen).parentElement!.getBoundingClientRect().width;

async function dragFrom(handle: HTMLElement, startX: number, endX: number) {
  // Synthetic drag events have no active browser pointer to capture.
  using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
  const pointer = { bubbles: true, pointerId: 1, button: 0 };
  await act(() => {
    handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: startX }));
    handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: endX }));
  });
}

it("gives the list 352 px when no width is saved", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  expect(listWidth(screen)).toBe(352);
  expect(separator(screen).getAttribute("aria-valuenow")).toBe("352");
  expect(separator(screen).getAttribute("aria-valuemin")).toBe("352");
  expect(separator(screen).getAttribute("aria-valuemax")).toBe("560");
});

it("resizes the list by dragging, remembers the width and restores it on the next visit", async () => {
  const { registry } = setup();
  {
    await using screen = await renderPage(registry);
    await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
    await dragFrom(separator(screen), 400, 500);
    expect(listWidth(screen)).toBe(452);
    expect(localStorage.getItem(SLACK_LIST_WIDTH_STORAGE_KEY)).toBe("452");
  }
  await using revisit = await renderPage(registry);
  await expect.element(revisit.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  expect(listWidth(revisit)).toBe(452);
});

it("stops the list at 560 px, and never leaves the reader under 480 px", async () => {
  const { registry } = setup();
  {
    await using wide = await renderPage(registry, { width: 1200 });
    await expect.element(wide.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
    await dragFrom(separator(wide), 400, 1100);
    expect(listWidth(wide)).toBe(560);
  }
  localStorage.removeItem(SLACK_LIST_WIDTH_STORAGE_KEY);
  await using tight = await renderPage(registry, { width: 1000 });
  await expect.element(tight.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  await dragFrom(separator(tight), 400, 900);
  expect(listWidth(tight)).toBe(520);
  const page = separator(tight).parentElement!.parentElement!;
  expect(page.getBoundingClientRect().width - listWidth(tight)).toBeGreaterThanOrEqual(480);
});

it("stops the list at 352 px when dragged narrower", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  await dragFrom(separator(screen), 400, 500);
  await dragFrom(separator(screen), 500, 100);
  expect(listWidth(screen)).toBe(352);
});

it("resets the list to 352 px on double-click and remembers that", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  await dragFrom(separator(screen), 400, 520);
  expect(listWidth(screen)).toBe(472);

  await userEvent.dblClick(separator(screen));
  expect(listWidth(screen)).toBe(352);
  expect(localStorage.getItem(SLACK_LIST_WIDTH_STORAGE_KEY)).toBe("352");
});

it("resizes the list from the keyboard", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  separator(screen).focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(listWidth(screen)).toBe(368);
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  expect(listWidth(screen)).toBe(352);
  await userEvent.keyboard("{End}");
  expect(listWidth(screen)).toBe(560);
  await userEvent.keyboard("{Home}");
  expect(listWidth(screen)).toBe(352);
});

it("has no handle on a narrow page, where the list fills the page", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry, { width: 600 });
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  const handle = screen.container.querySelector<HTMLElement>("[role=separator]")!;
  expect(getComputedStyle(handle).display).toBe("none");
  expect(handle.parentElement!.getBoundingClientRect().width).toBe(600);
});

const PHOTO = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const BROKEN_PHOTO = "data:image/png;base64,AAAA";
const person = (name: string, avatarUrl?: string) => ({
  id: SlackUserId.make("U0000000042"),
  name,
  isBot: false,
  ...(avatarUrl === undefined ? {} : { avatarUrl }),
});
const avatarOf = (item: HTMLElement) => item.querySelector<HTMLElement>("[data-person-avatar]")!;

it("shows a person's photo, and their initials when there is no photo or it fails", async () => {
  const withPhoto = row("Dana Okafor", dm("D0000000011"), 60, {
    author: person("Dana Okafor", PHOTO),
  });
  const noPhoto = row("Marcus Lindqvist", dm("D0000000012"), 120, {
    author: person("Marcus Lindqvist"),
  });
  const failedPhoto = row("Sam Whitaker", dm("D0000000013"), 180, {
    author: person("Sam Whitaker", BROKEN_PHOTO),
  });
  const { registry } = setup(activity([withPhoto, noPhoto, failedPhoto]));
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Marcus Lindqvist wrote this")).toBeVisible();

  await expect.poll(() => avatarOf(listItem(screen, "Dana Okafor")).textContent).toBe("");
  expect(avatarOf(listItem(screen, "Dana Okafor")).querySelector("img")).not.toBeNull();
  expect(avatarOf(listItem(screen, "Marcus Lindqvist")).textContent).toBe("ML");
  expect(avatarOf(listItem(screen, "Marcus Lindqvist")).querySelector("img")).toBeNull();
  await expect.poll(() => avatarOf(listItem(screen, "Sam Whitaker")).textContent).toBe("SW");
  expect(avatarOf(listItem(screen, "Sam Whitaker")).querySelector("img")).toBeNull();
});

it("uses a 24 px avatar and no kind label on a direct message row", async () => {
  const { registry } = setup(activity([marcus]));
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Marcus Lindqvist wrote this")).toBeVisible();
  const avatar = avatarOf(listItem(screen, "Marcus Lindqvist"));
  expect(avatar.getBoundingClientRect().width).toBe(24);
  expect(screen.container.textContent).not.toContain("Direct message");
});

it("prefixes the preview with You for the viewer's own message and with a first name in a group", async () => {
  const mine = row("Me Myself", channel("C0000000021", "launch"), 30, {
    author: { id: userId, name: "Me Myself", isBot: false },
  });
  const group = row(
    "Priya Raman",
    {
      id: SlackChannelId.make("G0000000022"),
      kind: "group-dm",
      name: "Priya Raman, Sam Whitaker",
      teamId,
    },
    90,
  );
  const direct = row("Marcus Lindqvist", dm("D0000000023"), 150);
  const { registry } = setup(activity([mine, group, direct]));
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("You: Me Myself wrote this")).toBeVisible();
  await expect.element(screen.getByText("Priya: Priya Raman wrote this")).toBeVisible();
  await expect
    .element(screen.getByText("Marcus Lindqvist wrote this", { exact: true }))
    .toBeVisible();
});

it("shows unread as a medium-weight name, a dot, Unread for screen readers and a count above one", async () => {
  const many = row("Dana Okafor", channel("C0000000031", "deploys"), 60, { unreadCount: 3 });
  const one = row("Marcus Lindqvist", dm("D0000000032"), 120, { unreadCount: 1 });
  const seen = row("Priya Raman", channel("C0000000033", "ci-flaky"), 180, {
    unread: false,
    unreadCount: 0,
  });
  const { registry } = setup(activity([many, one, seen]));
  await using screen = await renderPage(registry);
  await expect.element(screen.getByText("Priya: Priya Raman wrote this")).toBeVisible();

  const nameOf = (item: HTMLElement, text: string) =>
    [...item.querySelectorAll<HTMLElement>("span")].find(
      (element) => element.textContent === text && element.children.length === 0,
    )!;
  const dot = (item: HTMLElement) => item.querySelector(".rounded-full.bg-info");

  const manyItem = listItem(screen, "Dana Okafor");
  expect(nameOf(manyItem, "#deploys").className).toContain("font-medium");
  expect(manyItem.textContent).toContain("Unread");
  expect(manyItem.textContent).toContain("3 new messages");
  expect(dot(manyItem)).not.toBeNull();

  const oneItem = listItem(screen, "Marcus Lindqvist");
  expect(nameOf(oneItem, "Marcus Lindqvist").className).toContain("font-medium");
  expect(oneItem.textContent).toContain("Unread");
  expect(oneItem.textContent).not.toContain("new message");
  expect(dot(oneItem)).not.toBeNull();

  const seenItem = listItem(screen, "Priya Raman");
  expect(nameOf(seenItem, "#ci-flaky").className).not.toContain("font-medium");
  expect(seenItem.textContent).not.toContain("Unread");
  expect(dot(seenItem)).toBeNull();
});

it("keeps the rows of a list that refreshes, with no skeleton", async () => {
  const { registry, setList } = setup();
  await using screen = await renderPage(registry, { path: "/slack?tab=dms" });
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();

  await setList("dms", AsyncResult.waiting(list("dms", dmRows)));
  expect(skeletons(screen)).toBe(0);
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();

  await setList("dms", AsyncResult.initial(true));
  expect(skeletons(screen)).toBe(0);
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
});

it("keeps a visited tab's rows when it is shown again while reloading", async () => {
  const { registry, setList } = setup();
  await using screen = await renderPage(registry, { path: "/slack?tab=dms" });
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
  await userEvent.click(tab(screen, "Threads"));
  await expect.element(screen.getByText("Elena: Elena Vasquez wrote this")).toBeVisible();

  await setList("dms", AsyncResult.initial(true));
  await userEvent.click(tab(screen, "DMs"));
  expect(skeletons(screen)).toBe(0);
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
});

it("keeps the rows and offers Try again when a refresh fails with an unknown error", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry, { path: "/slack?tab=dms" });
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();

  state.lists.dms = AsyncResult.failWithPrevious(new Error("boom"), {
    previous: Option.some(list("dms", dmRows)),
  });
  await act(() => registry.refresh(state.atoms!.list("dms") as Atom.Atom<Result<unknown>>));
  await expect.element(screen.getByText("Couldn't load conversations")).toBeVisible();
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();

  const reads = state.listReads.length;
  state.lists.dms = list("dms", dmRows);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect.poll(() => state.listReads.length).toBeGreaterThan(reads);
  await expect.element(screen.getByText("Couldn't load conversations")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
});

it("keeps the rows and says Slack is busy when a refresh is rate-limited", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry, { path: "/slack?tab=dms" });
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();

  state.lists.dms = AsyncResult.failWithPrevious(
    new SlackError({ reason: "rate-limited", message: "busy", retryAfterSeconds: 30 }),
    { previous: Option.some(list("dms", dmRows)) },
  );
  await act(() => registry.refresh(state.atoms!.list("dms") as Atom.Atom<Result<unknown>>));
  await expect.element(screen.getByText("Slack is busy. Try again in 30 seconds.")).toBeVisible();
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
});

it("adds no notice over the rows when the refresh failed because Slack is not connected", async () => {
  const { registry } = setup();
  await using screen = await renderPage(registry, { path: "/slack?tab=dms" });
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();

  state.lists.dms = AsyncResult.failWithPrevious(
    new SlackError({ reason: "unauthenticated", message: "signed out" }),
    { previous: Option.some(list("dms", dmRows)) },
  );
  await act(() => registry.refresh(state.atoms!.list("dms") as Atom.Atom<Result<unknown>>));
  await expect.element(screen.getByText("Sam Whitaker wrote this")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Couldn't load conversations");
  expect(screen.container.textContent).not.toContain("Try again");
});

it("keeps a message that wasn't sent in the page reader and out of the conversation list", async () => {
  const { registry } = setup();
  const marcusDm = dmRows[0]!;
  state.realReader = true;
  state.conversation = AsyncResult.success({
    ref: marcusDm.ref,
    conversation: marcusDm.conversation,
    messages: [
      {
        ts: marcusDm.ts,
        author: { id: SlackUserId.make("U0000000002"), name: "Marcus Lindqvist", isBot: false },
        text: "Marcus Lindqvist wrote this",
        files: [],
      },
    ],
    unread: false,
    permalink: marcusDm.permalink,
  });
  state.send = vi.fn(async () => failure(new SlackError({ reason: "failed", message: "refused" })));
  await using screen = await renderPage(registry);
  await userEvent.click(tab(screen, "DMs"));
  await userEvent.click(listItem(screen, "Marcus Lindqvist").querySelector("button")!);
  const textbox = screen.getByRole("textbox", { name: "Message Marcus Lindqvist" });
  await expect.element(textbox).toBeVisible();
  const listReads = state.listReads.length;

  await userEvent.fill(textbox, "Ship it");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Not sent", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("alert").getByText("Your reply to Marcus Lindqvist wasn't sent"))
    .toBeVisible();
  expect(state.send).toHaveBeenCalledWith({
    environmentId,
    input: { channelId: marcusDm.ref.channelId, text: "Ship it" },
  });

  const rows = [...screen.container.querySelectorAll("[role=listitem]")];
  expect(rows.map((item) => item.textContent?.includes("Ship it"))).toEqual(rows.map(() => false));
  expect(listItem(screen, "Marcus Lindqvist").textContent).toContain("Marcus Lindqvist wrote this");
  expect(state.listReads).toHaveLength(listReads);
});
