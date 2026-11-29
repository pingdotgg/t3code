import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  USAGE_CONTRACT_VERSION,
  type OrchestrationV2ProjectedTurnItem,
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
  rows: vi.fn<() => readonly OrchestrationV2ProjectedTurnItem[]>(),
  usage: vi.fn<() => Atom.Atom<AsyncResult.AsyncResult<UsageSummary>>>(),
  listeners: new Set<() => void>(),
}));

function subscribe(listener: () => void) {
  live.listeners.add(listener);
  return () => live.listeners.delete(listener);
}

function publish() {
  for (const listener of live.listeners) listener();
}

function useFixtureRows() {
  return useSyncExternalStore(subscribe, live.rows);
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
  useQuietThreadProjection: () => ({
    projection: { ...makeThreadProjectionFixture(), visibleTurnItems: useFixtureRows() },
  }),
  useTimelineVisibleTurnItems: useFixtureRows,
  useAssistantMessageText: (_thread: unknown, id: string | undefined) => {
    const item = useFixtureRows().find(({ item }) => item.id === id)?.item;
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
    serverEnvironment: { ...original.serverEnvironment, usageSummary: live.usage },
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
  setStreaming("I am checking the worktree.");
  const usage = Atom.make<AsyncResult.AsyncResult<UsageSummary>>(AsyncResult.initial(true));
  live.usage.mockReturnValue(usage);
  return {
    usage,
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
      live.shells.mockReset();
      live.rows.mockReset();
      live.usage.mockReset();
    },
  };
}

function setStreaming(text: string) {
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
  live.rows.mockReturnValue([
    ...fixture.visibleTurnItems,
    ...[plan, file].map((item, index) => ({
      position: fixture.visibleTurnItems.length + index,
      visibility: "local" as const,
      sourceThreadId: fixture.threadId,
      sourceItemId: item.id,
      item,
    })),
  ]);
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
    <input
      aria-label="Workspace draft"
      defaultValue="Keep this draft"
      onChange={() => set((previous) => ({ ...previous, keepScreenOn: false }))}
    />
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
  await userEvent.click(
    ambient().getByRole("button", { name: "Live session: Review the release" }),
  );
  await expect
    .element(view("session").getByRole("heading", { name: "Review the release" }))
    .toBeVisible();
  await act(() => vi.advanceTimersByTime(10_000));
  await expect.element(view("overview")).toBeVisible();
  await userEvent.click(view("overview").getByText("Step 2/2"));
  await expect.element(ambient()).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: "Workspace draft" }))
    .toHaveValue("Keep this draft");
});

it("shows the idle charts when usage arrives with no active threads and switches modes without reopening", async () => {
  await using _viewport = await tvTestViewport();
  using fixture = setup({ overscanSafeArea: true });
  using consoleError = vi.spyOn(console, "error");
  await using _screen = await render(workspace(), { router: "/tv" });
  await userEvent.click(standby());
  const idle = view("idle");
  await expect.element(idle.getByText("No model usage reported.")).toBeVisible();
  await act(() => appAtomRegistry.set(fixture.usage, AsyncResult.success(usageSummary())));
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
  await userEvent.keyboard("[Enter>]");
  await expect.element(ambient()).toBeVisible();
  await userEvent.keyboard("[/Enter]");
  await expect.element(ambient()).not.toBeInTheDocument();
  expect(router.history.location).toEqual(originalLocation);

  await userEvent.click(standby());
  await expect.element(ambient()).toBeVisible();
  await act(() => {
    // The HarmonyOS host dispatches cancel before considering ArkWeb history.
    expect(
      ambient()
        .element()
        .dispatchEvent(new Event("cancel", { cancelable: true })),
    ).toBe(false);
  });
  await expect.element(ambient()).not.toBeInTheDocument();
  expect(router.history.location).toEqual(originalLocation);
});

it("restarts the inactivity deadline on input and syncs HarmonyOS keep-screen-on", async () => {
  using _storage = setup({ screensaverIdleMinutes: 3 });
  const keepScreenOn = vi.fn();
  using _bridge = stubGlobal("y3HarmonyTv", { setKeepScreenOn: keepScreenOn });
  using _timers = fakeTimers();
  await using screen = await render(workspace(), { router: "/tv" });
  expect(keepScreenOn).toHaveBeenLastCalledWith(true);
  await userEvent.fill(screen.getByRole("textbox", { name: "Workspace draft" }), "After setup");
  expect(keepScreenOn).toHaveBeenLastCalledWith(false);
  await act(() => vi.advanceTimersByTime(120_000));
  window.dispatchEvent(new WheelEvent("wheel"));
  await act(() => vi.advanceTimersByTime(179_999));
  expect(ambient().query()).toBeNull();
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(view("idle")).toBeVisible();
  await userEvent.keyboard("x");
  await expect.element(ambient()).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: "Workspace draft" }))
    .toHaveValue("After setup");
});
