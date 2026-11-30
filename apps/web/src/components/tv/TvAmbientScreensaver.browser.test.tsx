import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  MessageId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  USAGE_CONTRACT_VERSION,
  type OrchestrationV2ProjectedTurnItem,
  RunId,
  type ScopedThreadRef,
  type ThreadId,
  type UsageSummary,
} from "@t3tools/contracts";
import { makeWindow } from "@t3tools/shared/usageFormat";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import "~/index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "~/test-fixtures";
import { TvShell } from "./TvShell";
import { DEFAULT_TV_PREFERENCES, useTvPreferences, type TvPreferences } from "./tvPreferences";
import {
  expectInside,
  tvTestId,
  tvTestProjects,
  tvTestProvider,
  tvTestThread,
  tvTestViewport,
} from "./tvTestFixtures";

const live = vi.hoisted(() => ({
  shells: vi.fn<() => readonly EnvironmentThreadShell[]>(),
  rows: vi.fn<(threadId: ThreadId | undefined) => readonly OrchestrationV2ProjectedTurnItem[]>(),
  listeners: new Set<() => void>(),
  unlockAudio: vi.fn(async () => {}),
  playSound: vi.fn(async (_kind: "completion" | "input", _shouldPlay: () => boolean) => {}),
}));

const usageAtom = Atom.make<AsyncResult.AsyncResult<UsageSummary>>(AsyncResult.initial(true));
const shellSnapshot = Atom.make<readonly EnvironmentThreadShell[]>([]);

function subscribe(listener: () => void) {
  live.listeners.add(listener);
  return () => live.listeners.delete(listener);
}

function publish() {
  appAtomRegistry.set(shellSnapshot, live.shells());
  for (const listener of live.listeners) listener();
}

const NO_ROWS: readonly OrchestrationV2ProjectedTurnItem[] = [];

function useFixtureRows(thread: ScopedThreadRef | null) {
  return useSyncExternalStore(subscribe, () => live.rows(thread?.threadId));
}
const providers = [
  tvTestProvider,
  ...["claudeAgent", "antigravity", "codey", "pi", "opencode"].map((driver) => ({
    ...tvTestProvider,
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(driver),
    displayName: driver,
    usageLimits: {
      ...tvTestProvider.usageLimits!,
      windows: [
        {
          id: "weekly",
          kind: "weekly" as const,
          label: `${driver} quota`,
          usedPercent: 19,
          resetsAt: "2099-06-30T04:00:00.000Z",
        },
      ],
    },
  })),
];
const host = {
  environmentId: tvTestId,
  entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget", label: "Living room host" } },
  connection: { phase: "connected" },
  label: "Living room host",
  serverConfig: { environment: { capabilities: {} }, providers },
} as const;

vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironments: () => ({ environments: [host] }),
  useEnvironmentProviders: () => new Map([[tvTestId, providers]]),
}));
vi.mock("~/threadNotifications", () => ({
  unlockNotificationAudio: live.unlockAudio,
  playNotificationSound: live.playSound,
}));
vi.mock("~/state/shell", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/shell")>();
  const { Atom } = await import("effect/reactivity");
  return { ...original, liveShellEnvironmentIdsAtom: Atom.make(() => new Set([tvTestId])) };
});
vi.mock("~/state/threads", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/threads")>();
  return {
    ...original,
    environmentThreadShells: {
      ...original.environmentThreadShells,
      get quietThreadShellsAtom() {
        return shellSnapshot;
      },
    },
  };
});
vi.mock("~/state/presentation", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/presentation")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...original,
    environmentPresentations: {
      ...original.environmentPresentations,
      presentationsAtom: Atom.make(() => new Map([[tvTestId, host]])),
      presentationsWithProvidersAtom: Atom.make(() => new Map([[tvTestId, host]])),
    },
  };
});
vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useProjects: () => tvTestProjects,
  useQuietThreadShells: () => useSyncExternalStore(subscribe, live.shells),
  useQuietThreadProjection: (thread: ScopedThreadRef | null) => ({
    projection: { ...makeThreadProjectionFixture(), visibleTurnItems: useFixtureRows(thread) },
  }),
  useTimelineVisibleTurnItems: useFixtureRows,
  useAssistantMessageText: (thread: ScopedThreadRef | null, id: string | undefined) => {
    const item = useFixtureRows(thread).find(({ item }) => item.id === id)?.item;
    return item?.type === "assistant_message" ? item.text : null;
  },
  useHiddenThreadKeys: () => new Set(),
}));
vi.mock("~/state/session", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/session")>();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const { AuthDiagnosticsReadScope } = await import("@t3tools/contracts");
  const session = Atom.make(
    AsyncResult.success({ authenticated: true, scopes: [AuthDiagnosticsReadScope] }),
  );
  return {
    ...original,
    environmentSession: { ...original.environmentSession, sessionStateAtom: () => session },
    usePreparedConnection: () => ({ _tag: "None" }),
  };
});
vi.mock("~/state/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/server")>();
  return {
    ...original,
    serverEnvironment: { ...original.serverEnvironment, usageSummary: () => usageAtom },
  };
});
vi.mock("~/state/issues", () => ({ useIssueList: () => ({ answers: [] }) }));
vi.mock("~/state/pullRequests", () => ({ usePullRequestHostList: () => ({ data: undefined }) }));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { isRepo: true, workingTree: { files: [], insertions: 0, deletions: 0 } },
  }),
}));

function usageSummary(): UsageSummary {
  const { sinceDay, untilDay, timeZone } = makeWindow(7);
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    sinceDay,
    untilDay,
    timeZone,
    readAt: `${untilDay}T12:00:00Z`,
    buckets: [
      {
        day: untilDay,
        provider: "codex",
        model: "gpt-6.2-sol",
        totals: {
          uncachedInputTokens: 3000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 1200,
          reasoningTokens: 0,
        },
        costUsd: 0,
        cacheSavingsUsd: 0,
        costSource: "unpriced",
        records: 1,
        unpricedRecords: 1,
        sessions: 1,
      },
    ],
    sources: [
      {
        fingerprint: {
          hostId: tvTestId,
          provider: "codex",
          resolvedHomePath: "/fixture/codex",
          volumeId: "fixture",
        },
        status: "ok",
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 1,
        message: null,
      },
    ],
    pricing: { status: "unavailable", source: "fixture", fetchedAt: null, knownModels: 0 },
    scanDurationMs: 0,
  };
}

function setup(settings: Partial<TvPreferences> = {}) {
  const key = "t3.tv.display.v1";
  const previous = localStorage.getItem(key);
  localStorage.setItem(
    key,
    JSON.stringify({ ...DEFAULT_TV_PREFERENCES, screensaverIdleMinutes: 0, ...settings }),
  );
  live.shells.mockReturnValue([tvTestThread(0), tvTestThread(1)]);
  live.playSound.mockClear();
  live.unlockAudio.mockClear();
  setStreaming("I am checking the worktree.");
  appAtomRegistry.set(usageAtom, AsyncResult.initial(true));
  publish();
  return {
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
      live.shells.mockReset();
      live.rows.mockReset();
    },
  };
}

function setStreaming(text: string, onlyThread?: ThreadId) {
  const fixture = makeStreamingTimelineFixture(text);
  const plan = {
    ...fixture.base("plan", fixture.runId, 8),
    type: "todo_list" as const,
    planId: PlanId.make("plan"),
    steps: [
      { id: "a", text: "Read the design", status: "completed" as const },
      { id: "b", text: "Check TV layout", status: "running" as const },
    ],
  };
  const file = {
    ...fixture.base("file", fixture.runId, 9),
    type: "file_change" as const,
    fileName: "viewport.ts",
    additions: 1,
    deletions: 1,
    diffStr: "--- a/viewport.ts\n+++ b/viewport.ts\n-oldViewport\n+newViewport",
  };
  const rows = [
    ...fixture.visibleTurnItems,
    ...[plan, file].map((item, index) => ({
      position: fixture.visibleTurnItems.length + index,
      visibility: "local" as const,
      sourceThreadId: fixture.threadId,
      sourceItemId: item.id,
      item,
    })),
  ];
  live.rows.mockImplementation((threadId) =>
    onlyThread === undefined || onlyThread === threadId ? rows : NO_ROWS,
  );
}

function setActive() {
  const running = tvTestThread(0);
  const approval = tvTestThread(1);
  live.shells.mockReturnValue([
    {
      ...running,
      source: { ...running.source, status: "running" },
      latestRun: {
        ...running.latestRun!,
        runId: makeStreamingTimelineFixture().runId,
        status: "running",
        completedAt: null,
      },
    },
    { ...approval, hasPendingApprovals: true },
    tvTestThread(2),
  ]);
}

function Workspace() {
  const [, set] = useTvPreferences();
  return (
    <>
      <input
        aria-label="Workspace draft"
        defaultValue="Keep this draft"
        onChange={() => set((previous) => ({ ...previous, keepScreenOn: false }))}
      />
      <button onClick={() => set((previous) => ({ ...previous, completionSoundEnabled: false }))}>
        Mute completion sound
      </button>
    </>
  );
}

const workspace = () => (
  <AppAtomRegistryProvider>
    <TvShell>
      <Workspace />
    </TvShell>
  </AppAtomRegistryProvider>
);
const ambient = () => page.getByRole("dialog", { name: "Ambient screensaver" });
const VIEW_LABELS = {
  idle: "Standby data wall",
  overview: "Active mission overview",
  session: "Live session stream",
};
const view = (id: keyof typeof VIEW_LABELS) =>
  ambient().getByRole("region", { name: VIEW_LABELS[id] });
const standby = () => page.getByRole("button", { name: "Standby", exact: true });

function expectNoOverflow(element: Element) {
  expectInside(element);
  expect(element.scrollHeight - element.clientHeight).toBeLessThanOrEqual(1);
  expect(element.scrollWidth - element.clientWidth).toBeLessThanOrEqual(1);
}

it("rotates live threads at the configured interval, syncs new output and wakes to the same draft", async () => {
  await using _viewport = await tvTestViewport();
  using _storage = setup({ screensaverIntervalSeconds: 10 });
  setActive();
  await using screen = await render(workspace(), { router: "/tv" });
  using _timers = fakeTimers();
  await userEvent.click(standby());
  await expect.element(view("overview").getByText("Step 2/2")).toBeVisible();
  await expect.element(view("overview").getByText("Awaiting input")).toBeVisible();
  await expect
    .element(view("overview").getByRole("heading", { name: "Reconnect after wake" }))
    .toBeVisible();
  await expect.element(view("overview").getByText("+1", { exact: true })).toBeVisible();
  await expect.element(view("overview").getByText("−1", { exact: true })).toBeVisible();
  expectNoOverflow(view("overview").element());
  using visibility = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  await act(() => vi.advanceTimersByTime(30_000));
  expect(view("overview").query()).not.toBeNull();
  visibility.mockReturnValue(false);
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(
    getComputedStyle(ambient().element().querySelector('[data-tv-ambient-motion="progress"]')!)
      .animationDuration,
  ).toBe("10s");
  await act(() => vi.advanceTimersByTime(9999));
  expect(view("overview").query()).not.toBeNull();
  await act(() => vi.advanceTimersByTime(1));
  await expect
    .element(view("session").getByRole("heading", { name: "Refine the MateTV workspace" }))
    .toBeVisible();
  await expect.element(view("session").getByText("Continue", { exact: true })).toBeVisible();
  await expect.element(view("session").getByText("read_file")).toBeVisible();
  await expect.element(view("session").getByText("+newViewport")).toBeVisible();
  expectNoOverflow(view("session").element());
  await act(() => {
    setStreaming("The stand-by layout now fits.");
    publish();
  });
  await expect.element(view("session").getByText("The stand-by layout now fits.")).toBeVisible();
  const overview = ambient().getByRole("button", { name: "Overview", exact: true });
  const release = ambient().getByRole("button", { name: "Live session: Review the release" });
  const overviewButton = overview.element() as HTMLButtonElement;
  overviewButton.focus();
  await userEvent.tab();
  const slides = ambient().getByRole("group", { name: "Standby slides" });
  const first = slides.getByRole("button").nth(1);
  await expect.element(first).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(first).toHaveAttribute("aria-pressed", "true");
  const releaseButton = release.element() as HTMLButtonElement;
  releaseButton.focus();
  await userEvent.keyboard(" ");
  await expect
    .element(view("session").getByRole("heading", { name: "Review the release" }))
    .toBeVisible();
  await act(() => vi.advanceTimersByTime(10_000));
  await expect.element(view("overview")).toBeVisible();
  expect(view("overview").element().querySelector("[data-tv-ambient-dial]")).not.toBeNull();
  await userEvent.click(view("overview").getByText("Step 2/2"));
  await expect.element(ambient()).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: "Workspace draft" }))
    .toHaveValue("Keep this draft");
});

it("keeps an idle parent live and spotlights its most recently active subagent", async () => {
  await using _viewport = await tvTestViewport();
  using _storage = setup();
  const parent = tvTestThread(0);
  function child(index: number, owner: EnvironmentThreadShell) {
    const thread = tvTestThread(index);
    return {
      ...thread,
      projectId: parent.projectId,
      lineage: {
        rootThreadId: parent.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent" as const,
      },
    };
  }
  const intermediate = child(3, parent);
  const recentChild = child(1, intermediate);
  const sibling = child(2, parent);
  const finished = { ...child(4, parent), title: "Finished the setup" };
  const working = {
    ...recentChild,
    providerInstanceId: ProviderInstanceId.make("pi"),
    modelSelection: { ...recentChild.modelSelection, instanceId: ProviderInstanceId.make("pi") },
    source: { ...recentChild.source, status: "running" as const },
    latestRun: {
      ...recentChild.latestRun!,
      runId: makeStreamingTimelineFixture().runId,
      status: "running" as const,
      completedAt: null,
    },
    updatedAt: "2026-09-08T01:00:00.000Z",
  };
  live.shells.mockReturnValue([
    parent,
    {
      ...sibling,
      source: {
        ...sibling.source,
        status: "running",
        latestVisibleMessage: {
          id: MessageId.make("sibling-activity"),
          role: "assistant",
          text: "Checking the fixture.",
          updatedAt: sibling.source.updatedAt,
        },
      },
      updatedAt: "2026-09-08T00:00:00.000Z",
    },
    working,
    finished,
  ]);
  setStreaming("Checking the delegated layout.", working.id);
  publish();
  await using _screen = await render(workspace(), { router: "/tv" });
  await userEvent.click(standby());
  const overview = view("overview");
  await expect.element(overview).toBeVisible();
  expect(view("idle").query()).toBeNull();
  expect(overview.getByText("Delegating · 2 subagents").elements()).toHaveLength(2);
  expect(overview.element().querySelector("[data-tv-ambient-dial]")).toBeNull();
  const progress = overview.getByRole("region", { name: "Subagent progress" });
  const cards = progress.getByRole("listitem");
  await expect.element(cards).toHaveLength(3);
  const first = cards.nth(0);
  await expect.element(first.getByText(working.title)).toBeVisible();
  await expect.element(first.getByRole("img", { name: "pi" })).toBeVisible();
  await expect.element(first.getByText("Running", { exact: true })).toBeVisible();
  await expect
    .element(first.getByRole("progressbar", { name: "Step 2/2" }))
    .toHaveAttribute("aria-valuenow", "1");
  await expect.element(first.getByText("Check TV layout")).toBeVisible();
  await expect.element(cards.nth(1).getByText("Checking the fixture.")).toBeVisible();
  const last = cards.nth(2);
  await expect.element(last.getByText(finished.title)).toBeVisible();
  await expect.element(last.getByText("Done", { exact: true })).toBeVisible();
  expectNoOverflow(progress.element());
  expect(
    ambient()
      .getByRole("button", { name: /^Live session:/ })
      .elements(),
  ).toHaveLength(1);
  expectNoOverflow(overview.element());

  await userEvent.click(ambient().getByRole("button", { name: `Live session: ${parent.title}` }));
  const session = view("session");
  await expect.element(session.getByRole("heading", { name: parent.title })).toBeVisible();
  await expect.element(session.getByText("Delegating · 2 subagents")).toBeVisible();
  await expect
    .element(session.getByRole("heading", { name: new RegExp(working.title) }))
    .toBeVisible();
  await expect.element(session.getByText("Checking the delegated layout.")).toBeVisible();
  await expect.element(session.getByText("Check TV layout")).toBeVisible();
  await expect.element(session.getByText("read_file")).toBeVisible();
  await expect.element(session.getByText("+newViewport")).toBeVisible();
  await expect
    .element(session.getByRole("region", { name: "Running subagents" }).getByText(sibling.title))
    .toBeVisible();
  expectNoOverflow(session.element());

  await act(() => {
    setStreaming("Delegated output has streamed.", working.id);
    publish();
  });
  await expect.element(session.getByText("Delegated output has streamed.")).toBeVisible();
  await act(() => {
    live.shells.mockReturnValue([
      { ...parent, pendingBackgroundTasks: [{ kind: "subagent", taskId: "native-child" }] },
    ]);
    publish();
  });
  await expect.element(session.getByRole("heading", { name: parent.title })).toBeVisible();
  await expect.element(session.getByText("Delegated output has streamed.")).not.toBeInTheDocument();
  await act(() => {
    live.shells.mockReturnValue([parent]);
    publish();
  });
  await expect.element(view("idle")).toBeVisible();
  await expect.element(ambient().getByText("Task completed")).toBeVisible();
});

it("shows the idle charts when usage arrives with no active threads and switches modes without reopening", async () => {
  await using _viewport = await tvTestViewport();
  using _storage = setup({ overscanSafeArea: true });
  using consoleError = vi.spyOn(console, "error");
  await using _screen = await render(workspace(), { router: "/tv" });
  await userEvent.click(standby());
  const idle = view("idle");
  await expect.element(idle.getByText("No model usage reported.")).toBeVisible();
  await act(() => appAtomRegistry.set(usageAtom, AsyncResult.success(usageSummary())));
  await expect.element(idle.getByRole("img", { name: "Daily total tokens" })).toBeVisible();
  await expect.element(idle.getByRole("img", { name: "Token share by model" })).toBeVisible();
  await expect
    .element(idle.getByRole("img", { name: "Daily updated agent threads" }))
    .toBeVisible();
  await expect.element(idle.getByText("gpt-6.2-sol")).toBeVisible();
  const wall = idle.getByRole("region", { name: "Live model quota pool" });
  await expect
    .element(wall.getByRole("meter", { name: "Session quota" }))
    .toHaveAttribute("aria-valuenow", "67");
  expect(wall.getByRole("meter").elements()).toHaveLength(6);
  const led = wall
    .getByRole("meter", { name: "Session quota" })
    .element()
    .querySelector("[data-lit]")!;
  expect(getComputedStyle(led).backgroundColor).toBe("rgb(97, 229, 181)");
  for (const chart of [
    idle.getByRole("figure", { name: "Token usage trend" }),
    idle.getByRole("region", { name: "Model usage distribution" }),
    idle.getByRole("figure", { name: "Daily coding activity" }),
    wall,
  ]) {
    expectNoOverflow(chart.element());
    expectInside(chart.element(), idle.element());
  }
  for (const meter of wall.getByRole("meter").elements()) expectInside(meter, wall.element());
  await page.viewport(1920, 1080);
  expectNoOverflow(idle.element());
  await act(() => {
    setActive();
    publish();
  });
  await expect.element(view("overview")).toBeVisible();
  await userEvent.click(
    ambient().getByRole("button", { name: "Live session: Review the release" }),
  );
  await act(() => {
    live.shells.mockReturnValue([tvTestThread()]);
    publish();
  });
  await expect.element(idle).toBeVisible();
  await act(() => {
    setActive();
    publish();
  });
  await expect.element(view("overview")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(ambient()).not.toBeInTheDocument();
  expect(consoleError).not.toHaveBeenCalled();
});

it("notifies only live transitions, including over standby, and respects the sound toggle", async () => {
  await using _viewport = await tvTestViewport();
  using _storage = setup();
  setActive();
  publish();
  const [running, awaiting, completed] = live.shells() as readonly [
    EnvironmentThreadShell,
    EnvironmentThreadShell,
    EnvironmentThreadShell,
  ];
  await using screen = await render(workspace(), { router: "/tv/settings" });
  const banner = () => page.getByRole("button", { name: "View thread" });
  expect(banner().query()).toBeNull();
  expect(live.playSound).not.toHaveBeenCalled();
  await userEvent.click(standby());
  await expect.element(view("overview")).toBeVisible();
  expect(live.unlockAudio).toHaveBeenCalled();
  const done = {
    ...tvTestThread(0),
    latestRun: { ...tvTestThread(0).latestRun!, runId: running.latestRun!.runId },
  };
  await act(() => {
    live.shells.mockReturnValue([done, awaiting, completed]);
    publish();
  });
  await expect.element(ambient().getByText("Task completed")).toBeVisible();
  expect(live.playSound).toHaveBeenCalledExactlyOnceWith("completion", expect.any(Function));
  await userEvent.click(ambient().getByRole("button", { name: "View thread" }));
  await expect.element(ambient()).not.toBeInTheDocument();
  await vi.waitFor(() =>
    expect(screen.router?.history.location.pathname).toBe(`/tv/${done.environmentId}/${done.id}`),
  );

  await userEvent.click(screen.getByRole("button", { name: "Mute completion sound" }));
  using _timers = fakeTimers();
  const runId = RunId.make("quiet-run");
  const next = { ...running, latestRun: { ...running.latestRun!, runId } };
  await act(() => {
    live.shells.mockReturnValue([next, { ...awaiting, hasPendingApprovals: false }, completed]);
    publish();
  });
  await act(() => {
    live.shells.mockReturnValue([
      { ...done, latestRun: { ...done.latestRun, runId } },
      awaiting,
      completed,
    ]);
    publish();
  });
  await expect.element(page.getByText("Task completed", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Approval needed", { exact: true })).toBeVisible();
  expect(live.playSound).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTime(8_000));
  await expect.element(banner()).not.toBeInTheDocument();
});

it("wakes over the Settings link without changing the route or history", async () => {
  await using _viewport = await tvTestViewport();
  using _storage = setup();
  const path = "/tv/usage";
  await using screen = await render(workspace(), { router: "/tv/settings" });
  const router = screen.router!;
  await act(() => router.navigate({ to: path }));
  const { x, y, width, height } = screen
    .getByRole("link", { name: "Settings" })
    .element()
    .getBoundingClientRect();
  const originalLocation = router.history.location;

  await userEvent.click(standby());
  await expect.element(ambient()).toBeVisible();
  const { left, top } = ambient().element().getBoundingClientRect();
  await ambient().click({ position: { x: x + width / 2 - left, y: y + height / 2 - top } });
  await expect.element(ambient()).not.toBeInTheDocument();
  expect(router.history.location).toEqual(originalLocation);

  await userEvent.click(standby());
  await expect.element(ambient()).toBeVisible();
  await userEvent.keyboard("[Escape>]");
  await expect.element(ambient()).toBeVisible();
  await userEvent.keyboard("[/Escape]");
  await expect.element(ambient()).not.toBeInTheDocument();
  expect(router.history.location).toEqual(originalLocation);

  await userEvent.click(standby());
  await expect.element(ambient()).toBeVisible();
  await act(() => {
    // Older HarmonyOS hosts dispatch cancel before considering ArkWeb history.
    expect(
      ambient()
        .element()
        .dispatchEvent(new Event("cancel", { cancelable: true })),
    ).toBe(false);
  });
  await expect.element(ambient()).not.toBeInTheDocument();
  expect(router.history.location).toEqual(originalLocation);

  await userEvent.click(standby());
  await expect.element(ambient()).toBeVisible();
  expect(window.y3TvBack?.()).toBe(true);
  await expect.element(ambient()).not.toBeInTheDocument();
  expect(router.history.location).toEqual(originalLocation);
});

it("enters standby after trusted input stops, ignoring synthetic input and live rerenders", async () => {
  using _storage = setup({ screensaverIdleMinutes: 0.5 });
  const keepScreenOn = vi.fn();
  using _bridge = stubGlobal("y3HarmonyTv", { setKeepScreenOn: keepScreenOn });
  using _timers = fakeTimers();
  await using screen = await render(workspace(), { router: "/tv" });
  expect(keepScreenOn).toHaveBeenLastCalledWith(true);
  await userEvent.fill(screen.getByRole("textbox", { name: "Workspace draft" }), "After setup");
  expect(keepScreenOn).toHaveBeenLastCalledWith(false);
  await act(() => vi.advanceTimersByTime(20_000));
  // Vitest advances fake timers during locator clicks, but not during keyboard input.
  screen.getByRole("button", { name: "Mute completion sound" }).element().focus();
  await userEvent.keyboard("{Enter}");
  await act(() => vi.advanceTimersByTime(29_999));
  window.dispatchEvent(new WheelEvent("wheel"));
  await screen.rerender(workspace());
  expect(ambient().query()).toBeNull();
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(view("idle")).toBeVisible();
  await userEvent.keyboard("x");
  await expect.element(ambient()).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: "Workspace draft" }))
    .toHaveValue("After setup");
});

it("reacquires the browser screen lock after visibility changes and releases it on disable", async () => {
  using _storage = setup();
  const makeLock = () =>
    Object.assign(new EventTarget(), {
      released: false,
      type: "screen" as const,
      release: vi.fn(async () => {}),
    });
  const first = makeLock();
  const second = makeLock();
  const request = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  using _api = vi.spyOn(navigator, "wakeLock", "get").mockReturnValue({ request });
  using hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await using screen = await render(workspace(), { router: "/tv" });
  expect(request).toHaveBeenCalledExactlyOnceWith("screen");
  await act(() => {
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(first.release).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(1);
  await act(() => {
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(request.mock.calls).toEqual([["screen"], ["screen"]]);
  await userEvent.fill(
    screen.getByRole("textbox", { name: "Workspace draft" }),
    "Disable wake lock",
  );
  expect(second.release).toHaveBeenCalledTimes(1);
});
