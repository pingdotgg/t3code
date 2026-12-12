import { createMemoryHistory } from "@tanstack/react-router";
import { monitoringWindow } from "@t3tools/client-runtime/monitoring";
import {
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  type MonitoringChatsInput,
  type MonitoringChatsResult,
  type MonitoringFindingCode,
  type MonitoringGroup,
  type MonitoringOverviewResult,
  type MonitoringThreadSummary,
  type MonitoringUnanalyzed,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The chat layout loads this lazily; its first transform would eat the first test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { axeViolations } from "../../../test/axe";
import { headingOutlineProblems } from "../../../test/headingOutline";
import { act, render } from "../../../test/render";
import { parseMonitoringSearch, type TriageFilters } from "./monitoringSearch.logic";

import "~/index.css";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const NO_TIME = {
  agentMs: 0,
  commandMs: 0,
  toolMs: 0,
  approvalMs: 0,
  queuedMs: 0,
  usageLimitMs: 0,
  delegateWaitMs: 0,
  userResponseMs: 0,
  idleMs: 0,
  settleTailMs: 0,
};

const TOKENS = {
  inputTokens: 1_000,
  cachedInputTokens: 500,
  cacheCreationTokens: 0,
  outputTokens: 200,
  reasoningTokens: 0,
};

const NOW = Date.parse("2026-11-20T12:00:00.000Z");

/** The weak points of the seeded period, worst first, each hitting one chat. */
const SEEDED_FINDINGS: ReadonlyArray<MonitoringFindingCode> = [
  "run_failures",
  "retries",
  "long_queue",
  "slow_command",
  "failing_commands",
  "approval_wait",
];

function seededChat(code: MonitoringFindingCode, index: number): MonitoringThreadSummary {
  // The worst weak point hit the oldest chat, so filtering by it changes the first row.
  const settledAt = new Date(NOW - (SEEDED_FINDINGS.length - index) * 60_000).toISOString();
  return {
    threadId: ThreadId.make(`monitored-${code}`),
    projectId: PROJECT_ID,
    title: `Chat with ${code}`,
    kind: "interactive",
    providerInstanceId: ProviderInstanceId.make("codex"),
    models: ["gpt-5.5"],
    helperModels: [],
    createdAt: settledAt,
    settledAt,
    lifetimeMs: 600_000,
    activeMs: 300_000,
    time: { ...NO_TIME, agentMs: 300_000, userResponseMs: 300_000 },
    runs: {
      total: 2,
      completed: 1,
      failed: 1,
      interrupted: 0,
      cancelled: 0,
      userPrompts: 1,
      automatic: 1,
      retries: 0,
      steeringRestarts: 0,
      providerRecoveries: 0,
    },
    errors: {},
    tokens: TOKENS,
    costUsd: 1.5,
    unpricedTurns: 0,
    peakContextRatio: null,
    compactions: 0,
    handoffs: 0,
    helpers: { subagents: 0, delegates: 0, commands: 0, workflows: 0, failed: 0 },
    commands: { count: 3, failed: 1, durationMs: 60_000 },
    phases: [{ phase: "test", count: 3, failed: 1, durationMs: 60_000 }],
    filesChanged: 2,
    reopens: 0,
    findings: [{ code, severity: "high", wastedMs: 60_000, count: 1, detail: null }],
  };
}

function seededOverview(
  unanalyzed: ReadonlyArray<MonitoringUnanalyzed> = [],
): MonitoringOverviewResult {
  const today = monitoringWindow(1, NOW).days[0].day;
  const chats = SEEDED_FINDINGS.map(seededChat);
  const group: MonitoringGroup = {
    day: today,
    projectId: PROJECT_ID,
    kind: "interactive",
    model: "gpt-5.5",
    lifetimesMs: chats.map((chat) => chat.lifetimeMs),
    activesMs: chats.map((chat) => chat.activeMs),
    time: { ...NO_TIME, agentMs: 1_800_000, userResponseMs: 1_800_000 },
    tokens: TOKENS,
    costUsd: 9,
    unpricedTurns: 0,
    runs: 12,
    failedRuns: 6,
    userPrompts: 6,
    helpers: 0,
    findings: SEEDED_FINDINGS.map((code, index) => ({
      code,
      severity: "high",
      chats: 1,
      occurrences: 1,
      wastedMs: (SEEDED_FINDINGS.length - index) * 60_000,
    })),
    phases: [{ phase: "test", count: 18, failed: 6, durationMs: 360_000 }],
  };
  return { groups: [group], unanalyzed };
}

/** An environment whose Monitoring has one settled chat for each seeded weak point. */
function seedMonitoring(
  unanalyzed: () => ReadonlyArray<MonitoringUnanalyzed> = () => [],
  answered: () => Promise<void> = () => Promise.resolve(),
) {
  vi.setSystemTime(NOW);
  const environment = installFakeEnvironment(
    [{ id: ThreadId.make("monitored-retries"), title: "Chat with retries", runs: [], items: [] }],
    { monitoring: true },
  );
  const overview = answerRpc(WS_METHODS.monitoringOverview, () =>
    Effect.promise(() => answered().then(() => seededOverview(unanalyzed()))),
  );
  const chats = answerRpc(WS_METHODS.monitoringChats, (input: MonitoringChatsInput) => {
    const matching = SEEDED_FINDINGS.map(seededChat)
      .filter(
        (chat) =>
          input.findingCode === undefined ||
          chat.findings.some((finding) => finding.code === input.findingCode),
      )
      .toSorted((a, b) => Date.parse(b.settledAt) - Date.parse(a.settledAt));
    return Effect.succeed({
      chats: matching
        .slice(input.offset, input.offset + input.limit)
        .map((summary) => ({ summary, sortValue: Date.parse(summary.settledAt) })),
      total: matching.length,
    } satisfies MonitoringChatsResult);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  return {
    [Symbol.dispose]() {
      chats[Symbol.dispose]();
      overview[Symbol.dispose]();
      environment[Symbol.dispose]();
      vi.useRealTimers();
    },
  };
}

async function openApp(path: string) {
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  const screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  return {
    router,
    [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose](),
  };
}

const weakPoint = (title: RegExp) => page.getByRole("button", { name: title });
const chatRow = (code: MonitoringFindingCode) =>
  page
    .getByRole("table", { name: "Settled chats" })
    .getByRole("row", { name: new RegExp(`Chat with ${code}`) });
const clearFilters = () => page.getByRole("button", { name: "Clear filters" });

const searchOf = (router: ReturnType<typeof getRouter>) =>
  parseMonitoringSearch(router.state.location.search);

it("keeps a heading outline without skipped levels and no accessibility violations", async () => {
  localStorage.removeItem(OPEN_SECTIONS_KEY);
  await page.viewport(1280, 800);
  using _monitoring = seedMonitoring();
  await using _app = await openApp("/monitoring");
  await expect.element(page.getByText("Chats settled")).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Weak points" })).toBeVisible();
  const main = page.getByRole("main").element();
  expect(headingOutlineProblems(main)).toEqual([]);
  expect(await axeViolations(main)).toEqual([]);

  // A closed panel's headings are hidden from the outline, so open them to check theirs too.
  // The panels remember being open, which the other tests must not inherit.
  using _forgetPanels = { [Symbol.dispose]: () => localStorage.removeItem(OPEN_SECTIONS_KEY) };
  for (const name of ["Where the time goes", "Steps", "Daily trend", "Breakdowns"]) {
    await userEvent.click(page.getByRole("button", { name, exact: true }));
    await expect
      .element(page.getByRole("button", { name, exact: true }))
      .toHaveAttribute("aria-expanded", "true");
  }
  expect(headingOutlineProblems(main)).toEqual([]);
});

it("offers Clear filters when only a weak point filters the list, and it clears it", async () => {
  using _monitoring = seedMonitoring();
  await using _app = await openApp("/monitoring");
  const retried = weakPoint(/^Runs retried/);

  await userEvent.click(retried);
  await expect.element(retried).toHaveAttribute("aria-pressed", "true");
  await userEvent.click(clearFilters());

  await expect.element(retried).toHaveAttribute("aria-pressed", "false");
});

// Typed by the filter model, so a new filter fails to compile until it is listed here.
const ONE_OF_EACH_FILTER = {
  project: `${ENVIRONMENT_ID}:${PROJECT_ID}`,
  kind: "scheduled",
  // The chats that ran no model are named by the empty string.
  model: "",
  finding: "retries",
} satisfies { readonly [Key in keyof TriageFilters]: NonNullable<TriageFilters[Key]> };

it.each(Object.entries(ONE_OF_EACH_FILTER))(
  "counts a lone %s filter toward Clear filters, which removes it",
  async (filter, value) => {
    using _monitoring = seedMonitoring();
    await using app = await openApp(
      `/monitoring?${new URLSearchParams({ [filter]: value }).toString()}`,
    );
    expect(searchOf(app.router)).toEqual({ [filter]: value });

    await userEvent.click(clearFilters());

    await expect.element(clearFilters()).not.toBeInTheDocument();
    expect(searchOf(app.router)).toEqual({});
  },
);

it("shows the chats of the first weak point without scrolling on a 1280 by 800 window", async () => {
  await page.viewport(1280, 800);
  using _monitoring = seedMonitoring();
  await using _app = await openApp("/monitoring");
  const worst = weakPoint(/^Runs failed/);
  await expect.element(worst).toBeInViewport({ ratio: 1 });
  await expect.element(chatRow("approval_wait")).toBeVisible();

  await userEvent.click(worst);

  await expect.element(chatRow("approval_wait")).not.toBeInTheDocument();
  await expect.element(chatRow("run_failures")).toBeInViewport({ ratio: 1 });
  const table = page.getByRole("table", { name: "Settled chats" }).element().parentElement!;
  expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth);
});

it.each([390, 1280])(
  "does not move the chats when a weak point is chosen on a %i wide window",
  async (width) => {
    await page.viewport(width, 800);
    using _monitoring = seedMonitoring();
    await using _app = await openApp("/monitoring");
    await expect.element(chatRow("approval_wait")).toBeVisible();
    const chats = page.getByRole("table", { name: "Settled chats" });
    const before = chats.element().getBoundingClientRect().top;

    await userEvent.click(weakPoint(/^Runs failed/));
    await expect.element(chatRow("approval_wait")).not.toBeInTheDocument();

    expect(chats.element().getBoundingClientRect().top).toBe(before);
  },
);

it("starts the filters under the header and keeps the overview still as analysis notes appear", async () => {
  await page.viewport(1280, 800);
  let unanalyzed: ReadonlyArray<MonitoringUnanalyzed> = [];
  using _monitoring = seedMonitoring(() => unanalyzed);
  await using _app = await openApp("/monitoring");
  const kpis = page.getByText("Chats settled");
  await expect.element(kpis).toBeVisible();
  const header = page.getByRole("heading", { name: "Monitoring", level: 1 }).element();
  const headerBottom = header.closest(".border-b")!.getBoundingClientRect().bottom;
  const filter = page.getByRole("combobox", { name: "Project" }).element();
  // Only the page's own top padding, no band reserved for notices that are not there.
  expect(filter.getBoundingClientRect().top - headerBottom).toBeLessThanOrEqual(32);
  const kpisTop = kpis.element().getBoundingClientRect().top;

  unanalyzed = [{ projectId: PROJECT_ID, pending: 2, failed: 1 }];
  await userEvent.click(page.getByRole("button", { name: "Refresh monitoring" }));

  await expect.element(page.getByText("2 settled chats are still being analyzed.")).toBeVisible();
  await expect.element(page.getByText("1 chat could not be analyzed.")).toBeVisible();
  expect(kpis.element().getBoundingClientRect().top).toBe(kpisTop);
});

it("keeps the environment notices live region mounted from loading to the loaded overview", async () => {
  await page.viewport(1280, 800);
  let release!: () => void;
  const answered = new Promise<void>((resolve) => {
    release = resolve;
  });
  using _monitoring = seedMonitoring(undefined, () => answered);
  // The overview stays cached for the whole file by its period's days and end. A day later than
  // every other test's clock gives this test a period of its own, still holding the seeded day.
  vi.setSystemTime(NOW + 24 * 60 * 60 * 1000);
  await using _app = await openApp("/monitoring?days=90");
  const skeletons = await vi.waitFor(
    () => {
      const busy = document.querySelector("main div[aria-busy=true]");
      if (!busy) throw new Error("Monitoring is not loading yet");
      return busy;
    },
    // The app boots before Monitoring asks for its overview.
    { timeout: 10_000 },
  );
  // A region mounted already holding a notice is not announced, so it must outlive loading.
  const region = skeletons.previousElementSibling!;
  expect(region.getAttribute("role")).toBe("status");

  release();

  await expect.element(page.getByText("Chats settled")).toBeVisible();
  expect(region.isConnected).toBe(true);
  expect(
    region.nextElementSibling!.contains(page.getByRole("combobox", { name: "Project" }).element()),
  ).toBe(true);
});

it("keeps Fleet navigation and period controls in reach on a 320px window", async () => {
  await page.viewport(320, 680);
  using _monitoring = seedMonitoring();
  await using _app = await openApp("/monitoring");
  await expect.element(chatRow("approval_wait")).toBeVisible();
  for (const name of ["Fleet pages", "Refresh monitoring", "7 days", "30 days", "90 days"]) {
    const rect = page.getByRole("button", { name, exact: true }).element().getBoundingClientRect();
    expect(rect.right, name).toBeLessThanOrEqual(320);
    expect(rect.left, name).toBeGreaterThanOrEqual(0);
  }
  (page.getByRole("button", { name: "Fleet pages" }).element() as HTMLElement).focus();
  await userEvent.tab();
  const period = page.getByRole("group", { name: "Monitoring period" });
  expect(period.element().contains(document.activeElement)).toBe(true);
});

it("keeps analysis notes on a 390 wide window without scrolling sideways", async () => {
  await page.viewport(390, 800);
  using _monitoring = seedMonitoring(() => [{ projectId: PROJECT_ID, pending: 2, failed: 1 }]);
  await using _app = await openApp("/monitoring");
  const note = page.getByText("2 settled chats are still being analyzed.");
  await expect.element(note).toBeInViewport({ ratio: 1 });
  await expect
    .element(page.getByText("1 chat could not be analyzed."))
    .toBeInViewport({ ratio: 1 });
  const main = page.getByRole("main").element();
  expect(main.scrollWidth).toBeLessThanOrEqual(main.clientWidth);
});

it("keeps the period and weak point on the way to a chat and back", async () => {
  using _monitoring = seedMonitoring();
  await using app = await openApp("/monitoring");
  await userEvent.click(page.getByRole("button", { name: "7 days" }));
  await userEvent.click(weakPoint(/^Runs retried/));
  const triage = { days: 7, finding: "retries" };

  await userEvent.click(page.getByRole("link", { name: "Chat with retries" }).first());
  await userEvent.click(page.getByRole("link", { name: "All chats" }).first());
  await expect.element(weakPoint(/^Runs retried/)).toHaveAttribute("aria-pressed", "true");
  expect(searchOf(app.router)).toEqual(triage);

  await act(() =>
    app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("monitored-retries") },
    }),
  );
  await expect.element(weakPoint(/^Runs retried/)).not.toBeInTheDocument();
  await act(() => app.router.history.back());

  await expect.element(weakPoint(/^Runs retried/)).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByRole("button", { name: "7 days" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(chatRow("retries")).toBeVisible();
  expect(searchOf(app.router)).toEqual(triage);
});

it("changes the period under an open chat without closing it", async () => {
  using _monitoring = seedMonitoring();
  await using app = await openApp("/monitoring?finding=retries");
  const back = page.getByRole("link", { name: "All chats" }).first();
  await userEvent.click(page.getByRole("link", { name: "Chat with retries" }).first());
  await expect.element(back).toBeVisible();
  const open = searchOf(app.router);

  await userEvent.click(page.getByRole("button", { name: "7 days" }));

  await expect
    .element(page.getByRole("button", { name: "7 days" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(searchOf(app.router)).toEqual({ ...open, days: 7 });
  await userEvent.click(back);
  await expect.element(weakPoint(/^Runs retried/)).toHaveAttribute("aria-pressed", "true");
  expect(searchOf(app.router)).toEqual({ days: 7, finding: "retries" });
});

it("refreshes, and clears, a project filter that names no project", async () => {
  using _monitoring = seedMonitoring();
  const search = new URLSearchParams({ project: `${ENVIRONMENT_ID}:` });
  await using _app = await openApp(`/monitoring?${search.toString()}`);

  await userEvent.click(page.getByRole("button", { name: "Refresh monitoring" }));
  await userEvent.click(clearFilters());

  await expect.element(chatRow("retries")).toBeVisible();
});

const OPEN_SECTIONS_KEY = "t3code:monitoring-open-sections:v1";

it("opens and closes a detail section the browser refuses to store", async () => {
  localStorage.removeItem(OPEN_SECTIONS_KEY);
  const setItem = Storage.prototype.setItem;
  using _full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === OPEN_SECTIONS_KEY) throw new DOMException("Full", "QuotaExceededError");
    setItem.call(this, key, value);
  });
  using _monitoring = seedMonitoring();
  await using _app = await openApp("/monitoring");
  const steps = page.getByRole("button", { name: "Steps", exact: true });
  await expect.element(steps).toHaveAttribute("aria-expanded", "false");

  steps.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(steps).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Enter}");

  await expect.element(steps).toHaveAttribute("aria-expanded", "false");
});

it("follows a detail section that another tab opens or closes", async () => {
  localStorage.removeItem(OPEN_SECTIONS_KEY);
  using _monitoring = seedMonitoring();
  await using _app = await openApp("/monitoring");
  const steps = page.getByRole("button", { name: "Steps", exact: true });
  await expect.element(steps).toHaveAttribute("aria-expanded", "false");
  // The browser reports another tab's write with this event.
  const savedElsewhere = (ids: ReadonlyArray<string>) =>
    act(() => {
      localStorage.setItem(OPEN_SECTIONS_KEY, JSON.stringify(ids));
      window.dispatchEvent(new StorageEvent("storage", { key: OPEN_SECTIONS_KEY }));
    });

  await savedElsewhere(["steps"]);
  await expect.element(steps).toHaveAttribute("aria-expanded", "true");
  await savedElsewhere([]);

  await expect.element(steps).toHaveAttribute("aria-expanded", "false");
});

it("starts the detail sections closed and remembers the ones opened", async () => {
  localStorage.removeItem(OPEN_SECTIONS_KEY);
  using _monitoring = seedMonitoring();
  const steps = page.getByRole("button", { name: "Steps", exact: true });
  const trend = page.getByRole("button", { name: "Daily trend", exact: true });
  {
    await using _app = await openApp("/monitoring");
    for (const name of ["Where the time goes", "Steps", "Daily trend", "Breakdowns"]) {
      await expect
        .element(page.getByRole("button", { name, exact: true }))
        .toHaveAttribute("aria-expanded", "false");
    }

    steps.element().focus();
    await userEvent.keyboard("{Enter}");

    await expect.element(steps).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Shell commands by what they were for.")).toBeVisible();
  }

  await using _again = await openApp("/monitoring");
  await expect.element(steps).toHaveAttribute("aria-expanded", "true");
  await expect.element(trend).toHaveAttribute("aria-expanded", "false");
});
