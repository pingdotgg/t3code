import {
  EnvironmentId,
  KinListId,
  KinOrgId,
  KinPersonId,
  KinRecordKey,
  type KinCash,
  type KinListDefinition,
  type KinMoneySummary,
  type KinNamedFigure,
  type KinRecord,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// What the host answers, set per test, and everything Money opened or asked.
const host = vi.hoisted(() => ({
  opened: [] as Array<unknown>,
  asked: [] as Array<string>,
  cash: { _tag: "loading" } as unknown,
  summaryStale: false,
  summaryRefused: false,
  agent: false,
}));

vi.mock(import("./useKinMoney"), async (importOriginal) => {
  const { useState } = await import("react");
  return {
    ...(await importOriginal()),
    useKinMoneySummary: (() => ({
      state: host.summaryRefused
        ? { _tag: "refused" }
        : { _tag: "ready", value: summary, stale: host.summaryStale },
      refresh: () => {},
    })) as never,
    useKinLists: (() => ({
      state: { _tag: "ready", value: { lists: [expenses, invoices] }, stale: false },
      refresh: () => {},
    })) as never,
    useKinListContext: (() => ({ names: names(), refs: new Map(), now: new Date(0) })) as never,
    useKinListEntries: ((_target: unknown, _list: unknown, initial: unknown) => {
      const [filter] = useState(() => {
        host.opened.push(initial);
        return initial;
      });
      return {
        state: {
          filter,
          records,
          total: records.length,
          more: false,
          seq: 1,
          loading: false,
          failed: null,
          refreshing: false,
          loadingMore: false,
          moreFailed: false,
          stale: false,
        },
        entries: { setFilter: () => {}, refresh: () => {}, loadMore: async () => {} },
        totals: null,
      };
    }) as never,
    useKinRates: () => null,
    useKinAskAgent: (() =>
      host.agent
        ? { name: "Ledger", ask: (message: string) => host.asked.push(message) }
        : null) as never,
    useKinCountryNeeded: () => false,
    useKinCompanyProfile: (() => ({ state: { _tag: "loading" }, refresh: () => {} })) as never,
  };
});
vi.mock(import("./useKinMoneyAnswers"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinCash: (() => ({ state: host.cash, refresh: () => {} })) as never,
  useKinOutlook: (() => ({ state: { _tag: "loading" }, refresh: () => {} })) as never,
}));
vi.mock(import("./useKinHost"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinHostAt: (() => ({ _tag: "host", connected: true })) as never,
}));
vi.mock(import("./useKinWork"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinWork: (() => ({
    _tag: "ready",
    live: { seq: 1, summary: { parties: {} } },
    stale: false,
  })) as never,
  useKinWorkDirectory: (() => ({ names: names() })) as never,
}));
vi.mock(import("./useKinPlaces"), () => ({
  useKinDestinations: (() => ({
    destinations: ["chats", "tasks", "money", "clients", "docs"],
    known: true,
  })) as never,
}));
vi.mock(import("./useKinOwnerLevel"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinOwnerLevel: () => true,
  useKinSeesClients: () => true,
}));
// Money's other sections read the host for themselves; their own tests cover them.
vi.mock(import("./KinMoneyAnswers"), async (importOriginal) => ({
  ...(await importOriginal()),
  KinOutlookSection: () => null,
  KinQuotesSection: () => null,
  KinBudgetsSection: () => null,
  KinPartnersToName: () => null,
}));
vi.mock(import("./KinMoneyHome"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinMoneyFacts: () => 0,
}));
vi.mock(import("./KinSubscriptions"), async (importOriginal) => ({
  ...(await importOriginal()),
  KinSubscriptionsSection: () => null,
}));
vi.mock(import("./KinReceipts"), async (importOriginal) => ({
  ...(await importOriginal()),
  KinReceiptsSection: () => null,
}));
vi.mock(import("./KinGoals"), async (importOriginal) => ({
  ...(await importOriginal()),
  KinGoals: () => null,
}));
vi.mock(import("./KinAttention"), async (importOriginal) => ({
  ...(await importOriginal()),
  KinAttentionSection: () => null,
}));
vi.mock(import("./useKinAttention"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinGoals: (() => ({
    state: { _tag: "ready", value: { goals: [] } },
    canSave: false,
  })) as never,
}));

import { KIN_BANK, KIN_LIST_DEFAULT_FILTER } from "@t3tools/client-runtime/kin/kinLists";
import { useState } from "react";

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import type { KinRecordWhere } from "./kinPlaces";
import { KinPlaceView } from "./KinPlaceView";

// Tidewater Freight, invented: owner Rhea, partner Ishan Varde, bank and amounts invented too.
const rhea = KinPersonId.make("tidewater-rhea");
const target = { environmentId: EnvironmentId.make("env-1"), orgId: KinOrgId.make("tidewater") };
const names = () => ({
  people: new Map([[rhea, "Rhea"]]),
  agents: new Map(),
  me: rhea,
  zone: "UTC",
});
const inr = (minor: number) => [{ minor, currency: "INR" }];
const list = (id: string, name: string, prefix: string) =>
  ({
    list: KinListId.make(id),
    name,
    prefix,
    builtIn: true,
    states: ["open", "waiting", "done", "dropped"],
    stateLabels: {},
    defaultState: "open",
    categories: [],
    fields: [],
    sensitive: true,
    amount: true,
    currency: "INR",
    archivedAt: null,
    rev: 1,
    open: 1,
  }) as unknown as KinListDefinition;
const expenses = list("expenses", "Expenses", "EXP");
const invoices = list("invoices", "Invoices", "INV");
const summary = {
  asOf: "2026-11-27T06:00:00.000Z",
  timeZone: "UTC",
  thisMonth: "2026-11",
  lastMonth: "2026-10",
  financialYear: "FY2026-27",
  owed: {
    total: inr(82_465_000),
    overdue: inr(6_000_000),
    invoices: 6,
    overdueInvoices: 2,
    byClient: [],
  },
  received: { thisMonth: inr(63_840_000), lastMonth: [] },
  receivedThisFinancialYear: [],
  spent: {
    thisMonth: { total: inr(3_259_000), byCategory: [] },
    lastMonth: { total: [], byCategory: [] },
  },
  spentThisFinancialYear: inr(3_259_000),
  upcoming: [],
  upcomingTotal: 0,
  series: [],
} as unknown as KinMoneySummary;
const entry = (n: number, title: string, state: string, dateAt: string) =>
  ({
    key: KinRecordKey.make(`EXP-${n}`),
    title,
    state,
    list: "expenses",
    dateAt,
    amount: { minor: 120_000, currency: "INR" },
    rev: 1,
  }) as unknown as KinRecord;
// Paid in September, and a bill not paid yet: neither is in November's Spent.
const records = [
  entry(7, "Diesel for the Pune run", "done", "2026-09-14"),
  entry(12, "Warehouse rent", "open", "2026-11-20"),
];

const account = "Invented Bank Current ••4821";
const balance: KinNamedFigure = {
  name: "cash.balance",
  label: account,
  values: inr(48_231_050),
  asOf: "2026-11-27T05:50:00.000Z",
  basis: "bank",
  source: "bank alert",
  parts: [{ label: account, values: inr(48_231_050) }],
  behind: { _tag: "list", list: "bank" },
};
const moved: KinNamedFigure = {
  name: "cash.moved_since",
  label: "Recorded in Avalon Flow since 27 Nov",
  values: inr(1_200_000),
  asOf: "2026-11-27T06:00:00.000Z",
  basis: "recorded",
  source: "recorded in Avalon Flow",
  parts: [
    { label: "Money in", values: inr(1_200_000) },
    { label: "Money out", values: [] },
  ],
  behind: { _tag: "entries", keys: ["INV-405"], more: 0 },
};
const partner: KinNamedFigure = {
  name: "partners.owed",
  label: "Ishan Varde",
  partnerPersonId: KinPersonId.make("tidewater-ishan"),
  values: inr(1_850_000),
  asOf: "2026-11-27T06:00:00.000Z",
  basis: "recorded",
  line: "6 expenses paid personally, since 2 Oct",
  behind: { _tag: "entries", keys: ["EXP-1", "EXP-2"], more: 4 },
};
const cash = (figures: ReadonlyArray<KinNamedFigure>, over: Partial<KinCash> = {}): KinCash => ({
  asOf: "2026-11-27T06:00:00.000Z",
  today: "2026-11-27",
  timeZone: "UTC",
  known: true,
  accounts: [
    {
      label: account,
      kind: "account",
      balance: { minor: 39_612_000, currency: "INR" },
      on: "2026-10-31",
      ageDays: 27,
      stale: true,
      check: "adds_up",
      cannotTellApart: false,
      newerRead: null,
      alert: { balance: { minor: 48_231_050, currency: "INR" }, at: "2026-11-27T05:50:00.000Z" },
    },
  ],
  notOfRecord: [],
  byCurrency: [],
  bankKnown: { through: "2026-10-31" },
  recent: [
    {
      key: "BT-9",
      title: "Harbourline Logistics",
      line: "Invoices · INV-405",
      money: { minor: 1_200_000, currency: "INR" },
      day: "2026-11-27",
      state: "explained",
    },
    {
      key: "BT-8",
      title: "NEFT to I VARDE",
      line: "Invented Bank ••4821",
      money: { minor: -1_850_000, currency: "INR" },
      day: "2026-11-26",
      state: "unexplained",
    },
  ],
  figures,
  ...over,
});
const ready = (value: KinCash) => ({ _tag: "ready", value, stale: false });

function setup(over: Partial<typeof host> = {}) {
  host.opened = [];
  host.asked = [];
  host.cash = ready(cash([balance, moved, partner]));
  host.summaryStale = false;
  host.summaryRefused = false;
  host.agent = false;
  Object.assign(host, over);
}

function Money(props: { readonly start?: KinRecordWhere }) {
  const [record, setRecord] = useState<KinRecordWhere | null>(props.start ?? null);
  return (
    <KinPlaceView
      {...target}
      place="money"
      tab="clients"
      onTab={() => {}}
      record={record}
      onGo={(place, next) => {
        host.opened.push({ place, next });
        setRecord(next);
      }}
      openKey={null}
      onOpenKey={(key) => host.opened.push({ key })}
      dialog={null}
      onDialog={() => {}}
      docLink={() => ""}
      onLeave={() => {}}
    />
  );
}

const mount = (start?: KinRecordWhere) =>
  render(
    <AppAtomRegistryProvider>
      {/* The app shell holds a place to the window's height; its home scrolls inside. */}
      <div className="flex h-dvh flex-col">
        <Money {...(start === undefined ? {} : { start })} />
      </div>
    </AppAtomRegistryProvider>,
  );
const back = () => userEvent.click(page.getByRole("button", { name: "Back to Money" }));
const bank = () => page.getByRole("region", { name: "In the bank" });

describe("Money's home", () => {
  it("leads with the bank's own figure, keeps what Kin recorded since beside it, and drops the old home's buttons", async () => {
    setup({ agent: true });
    await page.viewport(1280, 900);
    await using _screen = await mount();
    await expect.element(bank().getByText("₹4,82,310.50")).toBeVisible();
    await expect
      .element(bank().getByText("Since then: ₹12,000 in, recorded in Avalon Flow"))
      .toBeVisible();
    // A bank reading leads alone: no estimate beside it, no Why, no upload, no rate to set.
    expect(page.getByText("Estimate").elements()).toHaveLength(0);
    for (const gone of [KIN_BANK.upload, "Why?", "Exchange rates", "Owed to us", "Overdue"])
      expect(page.getByRole("button", { name: gone, exact: true }).elements()).toHaveLength(0);
    // Overdue sits inside what clients owe, not ahead of the bank.
    await expect
      .element(page.getByRole("button", { name: /^Clients owe you 6 invoices · ₹60,000\soverdue/ }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: /^In the bank\. ₹4,82,310\.50/ }));
    expect(host.opened.at(-1)).toEqual({ place: "money", next: { money: "bank" } });
    await expect.element(page.getByRole("heading", { name: "In the bank" })).toBeVisible();
    await expect.element(page.getByText("Bank alert")).toBeVisible();
    // Send a statement sits beside the page's name and opens the agent's chat.
    await userEvent.click(page.getByRole("button", { name: "Send a statement" }));
    expect(host.asked).toEqual([KIN_BANK.uploadMessage]);
    await back();
    expect(host.opened.at(-1)).toEqual({ place: "money", next: null });
  });

  it("says a stale figure is an estimate, and names what it is made of", async () => {
    const stale: KinNamedFigure = {
      ...balance,
      values: inr(39_612_000),
      source: "statement",
      asOf: "2026-10-31T23:59:59.999Z",
    };
    const estimate: KinNamedFigure = {
      name: "cash.estimate",
      label: "Estimated now",
      values: inr(40_812_000),
      asOf: "2026-11-27T06:00:00.000Z",
      basis: "estimate",
    };
    setup({ cash: ready(cash([stale, moved, estimate], { accounts: [] })) });
    await page.viewport(1280, 900);
    await using _screen = await mount();
    await expect.element(bank().getByText("about ₹4,08,120")).toBeVisible();
    await expect.element(bank().getByText("Estimate", { exact: true })).toBeVisible();
    await expect.element(bank().getByText(/^The bank said ₹3,96,120\.00 on /)).toBeVisible();
  });

  it("before any bank reading, says so and offers one way to start", async () => {
    setup({
      agent: true,
      cash: ready(cash([], { accounts: [], recent: [], bankKnown: { through: null } })),
    });
    await page.viewport(390, 844);
    await using _screen = await mount();
    await expect.element(bank().getByText("Not read yet")).toBeVisible();
    await userEvent.click(bank().getByRole("button"));
    expect(host.asked).toEqual([KIN_BANK.uploadMessage]);
  });

  it("keeps the last figures with their time while Kin isn't answering", async () => {
    setup({ summaryStale: true });
    await page.viewport(1280, 900);
    await using _screen = await mount();
    await expect
      .element(page.getByText(/^Avalon Flow isn't answering\. Last updated /))
      .toBeVisible();
    await expect.element(bank().getByText("₹4,82,310.50")).toBeVisible();
    await expect.element(page.getByText("Clients owe you")).toBeVisible();
  });

  it("shows whoever the host keeps from the bank what is owed, and no bank or partners", async () => {
    setup({ cash: { _tag: "refused" } });
    await page.viewport(1280, 900);
    await using _screen = await mount();
    await expect.element(page.getByText("Clients owe you")).toBeVisible();
    expect(page.getByRole("region", { name: "In the bank" }).elements()).toHaveLength(0);
    expect(page.getByText("Ishan Varde is owed").elements()).toHaveLength(0);
    expect(page.getByText("Harbourline Logistics").elements()).toHaveLength(0);
  });

  it("opens from each row what the phone opens", async () => {
    setup();
    await page.viewport(1280, 900);
    await using _screen = await mount();
    const open = async (name: RegExp, next: unknown) => {
      host.opened = [];
      await userEvent.click(page.getByRole("button", { name }));
      // A list's page also notes the filter it opened with; the address comes first.
      expect(host.opened[0]).toEqual({ place: "money", next });
    };
    await open(/^Clients owe you/, { list: "invoices" });
    await back();
    // The address names the figure by its id, never by the partner's name.
    await open(/^Ishan Varde is owed/, {
      money: "entries",
      figure: '["partners.owed","person","tidewater-ishan"]',
    });
    await expect.element(page.getByRole("heading", { name: "Ishan Varde is owed" })).toBeVisible();
    await expect.element(page.getByText("₹18,500", { exact: true })).toBeVisible();
    await back();
    await open(/^November/, { money: "month" });
    await back();
    await open(/^Next 30 days/, { money: "outlook" });
    await back();
    await open(/^More in Money/, { money: "more" });
    await back();
    await open(/^All: Recent/, { list: "bank" });
    await back();
    // A bank line opens its own entry over Money.
    await userEvent.click(page.getByRole("button", { name: /^NEFT to I VARDE/ }));
    expect(host.opened.at(-1)).toEqual({ key: "BT-8" });
  });

  it.each([
    ["names the day the bank is known to", ready(cash([balance])), "Bank known to Oct 31"],
    [
      "says Kin can't see the bank when only a card's statement is confirmed",
      ready(
        cash([balance], {
          bankKnown: { through: null },
          accounts: cash([]).accounts.map((one) => ({ ...one, kind: "card" as const })),
        }),
      ),
      KIN_BANK.unseen,
    ],
  ])(
    "under More, Statements %s, and the upload is one click into the chat",
    async (_name, held, line) => {
      setup({ agent: true, cash: held });
      await page.viewport(1280, 900);
      await using _screen = await mount();
      await userEvent.click(page.getByRole("button", { name: /^More in Money/ }));
      await expect.element(page.getByText(line)).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: new RegExp(`^${KIN_BANK.upload}`) }));
      expect(host.asked).toEqual([KIN_BANK.uploadMessage]);
    },
  );
});

describe("a Money page's address", () => {
  it("tells a reader the host refuses nothing it carries: no partner's name, only Money's refusal", async () => {
    setup({ cash: { _tag: "refused" }, summaryRefused: true });
    await page.viewport(1280, 900);
    // An older address held the partner's name after the figure's id.
    await using screen = await mount({
      money: "entries",
      figure: '["partners.owed","person","tidewater-ishan"]\nIshan Varde',
    });
    await expect.element(page.getByText("Money isn't open to you")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Money", exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Ishan");
    expect(page.getByText(/behind this figure/).elements()).toHaveLength(0);
  });

  it("returns to where the home was scrolled, by Back", async () => {
    setup();
    await page.viewport(390, 600);
    await using _screen = await mount();
    const home = () => document.querySelector<HTMLElement>("[data-kin-money-home]")!;
    await expect.element(page.getByRole("button", { name: /^More in Money/ })).toBeInTheDocument();
    home().scrollTop = home().scrollHeight;
    const left = home().scrollTop;
    expect(left).toBeGreaterThan(0);
    await userEvent.click(page.getByRole("button", { name: /^More in Money/ }));
    await back();
    await expect.element(page.getByRole("button", { name: /^More in Money/ })).toBeVisible();
    expect(home().scrollTop).toBe(left);
  });
});

describe("Money's Expenses row", () => {
  it("opens every expense, paid or not and from any month, and closes back to Money", async () => {
    setup();
    await page.viewport(390, 844);
    await using _screen = await mount();
    await userEvent.click(page.getByRole("button", { name: /^More in Money/ }));
    const row = page.getByRole("button", { name: /^Expenses ₹32,590 spent this month/ });
    host.opened = [];
    await userEvent.click(row);
    // The address carries the list, and the list opens with nothing narrowed.
    expect(host.opened).toEqual([
      { place: "money", next: { list: "expenses" } },
      KIN_LIST_DEFAULT_FILTER,
    ]);
    await expect.element(page.getByText("Diesel for the Pune run")).toBeVisible();
    await expect.element(page.getByText("Warehouse rent")).toBeVisible();
    // Each row says which entry it is, in the rows layout too.
    await expect.element(page.getByText(/^EXP-7 · /)).toBeVisible();
    await back();
    expect(host.opened.at(-1)).toEqual({ place: "money", next: null });
  });
});
