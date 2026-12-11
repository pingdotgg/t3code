import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  UsageDay,
  type PluginLiveInitiative,
  type PluginLiveState,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitEstimate,
  type UsageSummary,
  USAGE_CONTRACT_VERSION,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";
import { applyThemePalette } from "~/themePalette";

import { ThreadDetailsUsageMeter } from "./ThreadDetailsUsage";

const state = vi.hoisted(() => ({
  query: vi.fn<typeof import("~/state/server").serverEnvironment.usageSummary>(),
}));

vi.mock(import("~/hooks/useNowMinute"), () => ({ useNowMinute: () => checkedAt.slice(0, 16) }));

vi.mock(import("~/state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: ((environmentId: EnvironmentId | null) => ({
    environmentId,
    label: "Remote devbox",
    connection: { phase: "connected" },
  })) as typeof import("~/state/environments").useEnvironment,
}));

vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      usageSummary: (request) => state.query(request),
      refreshProviders: {
        ...actual.serverEnvironment.refreshProviders,
        run: () => Effect.succeed({ providers: [] }),
      },
    },
  };
});

vi.mock(import("~/rpc/pluginCards"), async (importOriginal) => ({
  ...(await importOriginal()),
  pluginLiveStateAtomFamily: () => initiativeSource,
}));

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const checkedAt = new Date(2026, 10, 20, 12).toISOString();
const readingAt = (minute: number, second = 0, millisecond = 0) =>
  new Date(2026, 10, 20, 11, minute, second, millisecond).toISOString();
const limits: ServerProviderUsageLimits = {
  checkedAt,
  windows: [
    {
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 42,
      resetsAt: new Date(2026, 10, 20, 14, 14).toISOString(),
      windowDurationMins: 300,
    },
    {
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 18,
      resetsAt: new Date(2026, 10, 24, 9).toISOString(),
      windowDurationMins: 10080,
    },
    { id: "seven_day_opus", kind: "weekly", label: "Weekly · Opus", usedPercent: 100 },
  ],
};
const claude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-work"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Work account",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", label: "Max" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: limits,
};
const alpha: PluginLiveInitiative = {
  slug: "alpha",
  title: "Alpha",
  closed: false,
  wave: { current: 1, total: 2, partsSettled: 1, partsTotal: 3 },
  settled: { count: 2, total: 4 },
  running: 1,
  openDecisions: 0,
  spend: { usd: null, state: "unknown" },
  orchestratorThreadId: threadId,
  asOf: checkedAt,
  parts: [],
};
const initiativeSource = Atom.make<AsyncResult.AsyncResult<PluginLiveState>>(AsyncResult.initial());

const estimate: UsageLimitEstimate = {
  accounts: [
    {
      instanceIds: [claude.instanceId],
      lastSampleAt: readingAt(52),
      windows: [
        {
          windowId: "five_hour",
          since: readingAt(0),
          until: checkedAt,
          changePercent: 20,
          pricedUsd: 125,
          buckets: [
            { initiative: "alpha", percent: 10, usd: 62.5 },
            { initiative: "beta", percent: 6, usd: 37.5 },
            { initiative: null, percent: 4, usd: 25 },
          ],
        },
        {
          windowId: "seven_day",
          since: readingAt(0),
          until: checkedAt,
          changePercent: 10,
          pricedUsd: 400,
          buckets: [
            { initiative: "alpha", percent: 2, usd: 80 },
            { initiative: "beta", percent: 3, usd: 120 },
            { initiative: null, percent: 5, usd: 200 },
          ],
        },
      ],
    },
  ],
};
const account = estimate.accounts[0]!;

function summary(limitEstimate?: UsageLimitEstimate): UsageSummary {
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: checkedAt,
    timeZone: "UTC",
    sinceDay: UsageDay.make("2026-11-13"),
    untilDay: UsageDay.make("2026-11-20"),
    buckets: [],
    sources: [],
    pricing: { status: "fresh", source: "test", fetchedAt: checkedAt, knownModels: 1 },
    scanDurationMs: 0,
    limitEstimate,
  };
}

type SummaryResult = AsyncResult.AsyncResult<UsageSummary, Error>;

function setup(initial: SummaryResult, initiative = true, provider: ServerProvider = claude) {
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(checkedAt));
  const registry = AtomRegistry.make();
  const result = Atom.make(initial).pipe(Atom.keepAlive);
  const read = vi.fn();
  const query = Atom.make((get): SummaryResult => {
    read();
    const current = get.once(result);
    get.subscribe(result, (next) => get.setSelf(next));
    return current;
  }).pipe(Atom.keepAlive);
  state.query.mockReset().mockReturnValue(query);
  registry.set(
    initiativeSource,
    AsyncResult.success({
      asOf: checkedAt,
      initiatives: initiative ? [alpha] : [],
      children: [],
      decisions: [],
      waitingThreadIds: [],
    }),
  );
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  const stylesheet = document.createElement("style");
  stylesheet.textContent = appCss;
  document.head.append(stylesheet);
  return {
    meter: (id: ThreadId | null = threadId) => (
      <RegistryContext.Provider value={registry}>
        <ThreadDetailsUsageMeter
          environmentId={environmentId}
          {...(id === null ? {} : { threadId: id })}
          providerInstanceId={claude.instanceId}
          model={null}
          providers={[provider]}
          sources={[]}
        />
      </RegistryContext.Provider>
    ),
    read,
    query: state.query,
    deliver: (next: SummaryResult) => act(() => registry.set(result, next)),
    [Symbol.dispose]() {
      now.mockRestore();
      registry.dispose();
      stylesheet.remove();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

const trigger = () => page.getByRole("button", { name: /Claude usage/ });
const popup = () => page.getByRole("dialog", { name: "Claude usage" });
const fills = () => popup().getByTestId("usage-meter-fill").elements() as HTMLElement[];
const estimated = "Estimated · weekly counts your whole account";
const wholeAccount = "Weekly counts your whole account";

async function expectOriginalCard() {
  await expect
    .element(popup().getByText("The line is where even spending would be."))
    .toBeVisible();
  expect(fills().map((fill) => [fill.style.width, fill.children.length])).toEqual([
    ["42%", 0],
    ["18%", 0],
    ["100%", 0],
  ]);
  for (const text of [estimated, wholeAccount, "At API prices", /Last reading/]) {
    await expect.element(popup().getByText(text, { exact: true })).not.toBeInTheDocument();
  }
  expect(popup().getByRole("listitem").elements()).toHaveLength(0);
}

it.each([
  ["t3-chat", "light"],
  ["t3-chat", "dark"],
  ["grove", "dark"],
] as const)(
  "draws the two initiative splits and keeps each pace tick in %s %s",
  async (theme, appearance) => {
    using fixture = setup(AsyncResult.success(summary(estimate)));
    const root = document.documentElement;
    const initialClass = root.className;
    using _theme = {
      [Symbol.dispose]() {
        applyThemePalette("default");
        root.className = initialClass;
      },
    };
    root.classList.toggle("dark", appearance === "dark");
    applyThemePalette(theme, appearance);
    await using _screen = await render(fixture.meter());
    await trigger().hover();
    await expect.element(popup().getByText(estimated)).toBeVisible();

    expect(fills().map((fill) => fill.style.width)).toEqual(["42%", "18%", "100%"]);
    expect(
      fills().map((fill) =>
        [...fill.children].map((segment) => (segment as HTMLElement).style.flexGrow),
      ),
    ).toEqual([["10", "6", "4"], ["2", "3", "5"], []]);
    const [sessionFill, weeklyFill] = fills();
    for (const fill of [sessionFill!, weeklyFill!]) {
      const rail = fill.parentElement!;
      const tick = rail.nextElementSibling!;
      expect(rail.style.clipPath).toMatch(/^polygon\(/);
      expect(getComputedStyle(tick).width).toBe("1.5px");
      const segments = [...fill.children].map((segment) => segment.getBoundingClientRect());
      expect(segments[0]!.left).toBeCloseTo(fill.getBoundingClientRect().left, 1);
      expect(segments[2]!.right).toBeCloseTo(fill.getBoundingClientRect().right, 1);
    }
    expect(parseFloat(getComputedStyle(sessionFill!.children[0]!).width)).toBeCloseTo(
      (parseFloat(getComputedStyle(sessionFill!).width) - 2) / 2,
      1,
    );
    const legendRows = popup().getByRole("listitem").elements();
    const colors = [...sessionFill!.children].map(
      (segment) => getComputedStyle(segment).backgroundColor,
    );
    expect(new Set(colors).size).toBe(3);
    expect(
      legendRows.slice(0, 3).map((row) => getComputedStyle(row.children[0]!).backgroundColor),
    ).toEqual(colors);
    const legend = legendRows.map((row) =>
      [...row.children].map((cell) => cell.textContent).filter(Boolean),
    );
    expect(legend).toEqual([
      ["This initiative", "≈10%", "$62.50"],
      ["Other initiatives", "≈6%", "$37.50"],
      ["Everything else", "≈4%", "$25"],
      ["This initiative", "≈2%", "$80"],
      ["Other initiatives", "≈3%", "$120"],
      ["Everything else", "≈5%", "$200"],
    ]);
    await expect.element(popup().getByText(estimated)).toBeVisible();
    expect(
      popup().getByText(estimated).element().parentElement?.lastElementChild?.textContent,
    ).toBe(estimated);
    await expect.element(popup().getByText("At API prices")).not.toBeInTheDocument();
  },
);

it.each([
  { name: "outside an initiative", initiative: false, id: threadId },
  { name: "without a thread ID", initiative: true, id: null },
])("shows each window's API-price total $name", async ({ initiative, id }) => {
  using fixture = setup(AsyncResult.success(summary(estimate)), initiative);
  await using _screen = await render(fixture.meter(id));
  await trigger().click();

  expect(fills().map((fill) => [fill.style.width, fill.children.length])).toEqual([
    ["42%", 0],
    ["18%", 0],
    ["100%", 0],
  ]);
  expect(
    popup()
      .getByText("At API prices", { exact: true })
      .elements()
      .map((label) => label.nextElementSibling?.textContent),
  ).toEqual(["$125", "$400"]);
  await expect.element(popup().getByText(wholeAccount, { exact: true })).toBeVisible();
  expect(popup().getByRole("listitem").elements()).toHaveLength(0);
});

it("reads only on open and replaces a loading card without moving the header chips", async () => {
  using fixture = setup(AsyncResult.initial(true));
  await using _screen = await render(fixture.meter());
  expect(fixture.read).toHaveBeenCalledTimes(0);
  const chip = trigger().getByText("42%", { exact: true }).element();
  const before = chip.getBoundingClientRect().toJSON();

  await trigger().click();
  await expectOriginalCard();
  expect(fixture.read).toHaveBeenCalledTimes(1);
  expect(fixture.query).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      sinceDay: "2026-11-13",
      untilDay: "2026-11-20",
      resolution: "day",
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      limitEstimate: true,
    },
  });
  await fixture.deliver(AsyncResult.success(summary(estimate), { waiting: true }));
  await expectOriginalCard();
  await userEvent.keyboard("{Escape}");
  await expect.element(popup()).not.toBeInTheDocument();
  await trigger().click();
  await expectOriginalCard();
  expect(fixture.read).toHaveBeenCalledTimes(1);
  await fixture.deliver(AsyncResult.success(summary(estimate)));
  await expect.element(popup().getByText(estimated)).toBeVisible();
  expect(fills().map((fill) => fill.children.length)).toEqual([3, 3, 0]);
  expect(
    trigger().getByText("42%", { exact: true }).element().getBoundingClientRect().toJSON(),
  ).toEqual(before);
  expect(
    trigger()
      .getByTestId("usage-meter-fill")
      .elements()
      .map((fill) => fill.children.length),
  ).toEqual([0, 0]);
  await userEvent.keyboard("{Escape}");
  await expect.element(popup()).not.toBeInTheDocument();
  expect(fixture.read).toHaveBeenCalledTimes(1);
  await trigger().click();
  await expect.element(popup().getByText(estimated)).toBeVisible();
  expect(fixture.read).toHaveBeenCalledTimes(1);
});

it.each([
  { name: "an absent estimate", result: AsyncResult.success(summary()) },
  {
    name: "a failed request even with a prior successful value",
    result: AsyncResult.fail(new Error("scan failed"), {
      previousSuccess: Option.some(AsyncResult.success(summary(estimate))),
    }),
  },
  {
    name: "an unmatched account",
    result: AsyncResult.success(
      summary({ accounts: [{ ...account, instanceIds: [ProviderInstanceId.make("other")] }] }),
    ),
  },
  {
    name: "an account without windows",
    result: AsyncResult.success(summary({ accounts: [{ ...account, windows: [] }] })),
  },
  {
    name: "an account with zero priced spend",
    result: AsyncResult.success(
      summary({
        accounts: [
          {
            ...account,
            windows: account.windows.map((window) => ({ ...window, pricedUsd: 0, buckets: [] })),
          },
        ],
      }),
    ),
  },
  {
    name: "an account whose estimate matches no displayed window",
    result: AsyncResult.success(
      summary({
        accounts: [
          {
            ...account,
            windows: [{ ...account.windows[0]!, windowId: "unknown" }],
          },
        ],
      }),
    ),
  },
  {
    name: "a malformed reading time",
    result: AsyncResult.success(summary({ accounts: [{ ...account, lastSampleAt: "invalid" }] })),
  },
])(
  "keeps the original card for $name until a later answer carries an estimate",
  async ({ result }) => {
    using fixture = setup(AsyncResult.initial(true));
    await using _screen = await render(fixture.meter());
    await trigger().click();
    await expectOriginalCard();
    await fixture.deliver(result);
    await expectOriginalCard();
    expect(fixture.read).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Escape}");
    await expect.element(popup()).not.toBeInTheDocument();
    await trigger().click();
    await expectOriginalCard();
    expect(fixture.read).toHaveBeenCalledTimes(1);
    await fixture.deliver(AsyncResult.success(summary(estimate)));
    await expect.element(popup().getByText(estimated)).toBeVisible();
  },
);

it("keeps the error tone on a split bar and its legend swatches", async () => {
  const nearlyFull: ServerProvider = {
    ...claude,
    usageLimits: {
      ...limits,
      windows: limits.windows.map((window) =>
        window.id === "seven_day" ? { ...window, usedPercent: 96 } : window,
      ),
    },
  };
  using fixture = setup(AsyncResult.success(summary(estimate)), true, nearlyFull);
  await using _screen = await render(fixture.meter());
  await trigger().click();
  await expect.element(popup().getByText(estimated)).toBeVisible();

  const [sessionFill, weeklyFill, unsplitErrorFill] = fills();
  const color = (element: Element) => getComputedStyle(element).backgroundColor;
  const errorColor = color(unsplitErrorFill!);
  const neutralColor = color(sessionFill!.children[0]!);
  expect(errorColor).not.toBe(neutralColor);
  const weeklySegments = [...weeklyFill!.children].map(color);
  expect(weeklySegments[0]).toBe(errorColor);
  expect(new Set(weeklySegments).size).toBe(3);
  const legendRows = popup().getByRole("listitem").elements();
  expect(legendRows.slice(3).map((row) => color(row.children[0]!))).toEqual(weeklySegments);
});

it("shows no API-price row outside an initiative when the window has zero priced spend", async () => {
  const emptyEstimate = {
    accounts: [
      {
        ...account,
        windows: [{ ...account.windows[0]!, pricedUsd: 0, buckets: [] }],
      },
    ],
  };
  using fixture = setup(AsyncResult.success(summary(emptyEstimate)), false);
  await using _screen = await render(fixture.meter());
  await trigger().click();
  await expectOriginalCard();
});

it("fills the whole used track when the estimate covers less than one percentage point", async () => {
  const fractionalEstimate = {
    accounts: [
      {
        ...account,
        windows: [
          {
            ...account.windows[0]!,
            changePercent: 0.5,
            pricedUsd: 0.004,
            buckets: [
              { initiative: "alpha", percent: 0.25, usd: 0.002 },
              { initiative: "beta", percent: 0.125, usd: 0.001 },
              { initiative: null, percent: 0.125, usd: 0.001 },
            ],
          },
        ],
      },
    ],
  };
  using fixture = setup(AsyncResult.success(summary(fractionalEstimate)));
  await using _screen = await render(fixture.meter());
  await trigger().click();
  await expect.element(popup().getByText(estimated)).toBeVisible();

  const [fill] = fills();
  expect(fill!.style.width).toBe("42%");
  expect(fill!.children[2]!.getBoundingClientRect().right).toBeCloseTo(
    fill!.getBoundingClientRect().right,
    1,
  );
  const legend = popup()
    .getByRole("listitem")
    .elements()
    .map((row) => [...row.children].slice(1).map((cell) => cell.textContent));
  expect(legend).toEqual([
    ["This initiative", "≈0.25%", "<$0.01"],
    ["Other initiatives", "≈0.13%", "<$0.01"],
    ["Everything else", "≈0.13%", "<$0.01"],
  ]);
});

it.each([
  { initiative: "alpha", label: "This initiative", weights: ["6", "4"] },
  { initiative: "beta", label: "Other initiatives", weights: ["10", "4"] },
  { initiative: null, label: "Everything else", weights: ["10", "6"] },
])(
  "omits the track segment and legend row for $label at zero dollars",
  async ({ initiative, label, weights }) => {
    const window = account.windows[0]!;
    const reduced = {
      accounts: [
        {
          ...account,
          windows: [
            {
              ...window,
              buckets: window.buckets.map((bucket) =>
                bucket.initiative === initiative ? { ...bucket, usd: 0 } : bucket,
              ),
            },
          ],
        },
      ],
    };
    using fixture = setup(AsyncResult.success(summary(reduced)));
    await using _screen = await render(fixture.meter());
    await trigger().click();
    await expect.element(popup().getByText(estimated)).toBeVisible();
    expect(
      [...fills()[0]!.children].map((segment) => (segment as HTMLElement).style.flexGrow),
    ).toEqual(weights);
    expect(popup().getByRole("listitem").elements()).toHaveLength(2);
    await expect.element(popup().getByText(label, { exact: true })).not.toBeInTheDocument();
  },
);

it.each([
  { name: "at 15 minutes", lastSampleAt: readingAt(45), footer: estimated, offset: 0 },
  {
    name: "one millisecond after 15 minutes",
    lastSampleAt: readingAt(44, 59, 999),
    footer: "Last reading 11:44",
    offset: 0,
  },
  {
    name: "when the remote environment is a minute ahead",
    lastSampleAt: readingAt(45, 59, 999),
    footer: "Last reading 11:45",
    offset: 60_000,
  },
])("shows the correct freshness footer $name", async ({ lastSampleAt, footer, offset }) => {
  const now = Date.parse(checkedAt);
  const setOffset = (ms: number | undefined) =>
    recordServerClock(environmentId, {
      serverTimeMs: ms === undefined ? undefined : now + ms,
      requestedAtMs: now,
      receivedAtMs: now,
    });
  setOffset(offset);
  using _offset = { [Symbol.dispose]: () => setOffset(undefined) };
  using fixture = setup(AsyncResult.success(summary({ accounts: [{ ...account, lastSampleAt }] })));
  await using _screen = await render(fixture.meter());
  await trigger().click();
  await expect.element(popup().getByText(footer, { exact: true })).toBeVisible();
  expect(fills().map((fill) => fill.children.length)).toEqual([3, 3, 0]);
  expect(
    popup().getByText(footer, { exact: true }).element().parentElement?.lastElementChild
      ?.textContent,
  ).toBe(footer);
  await expect
    .element(popup().getByText(footer === estimated ? /Last reading/ : estimated))
    .not.toBeInTheDocument();
});
