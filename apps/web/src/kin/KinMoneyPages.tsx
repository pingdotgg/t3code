import { useAtomValue } from "@effect/atom-react";
import { KIN_RETRY } from "@t3tools/client-runtime/kin/kinAnswers";
import { KIN_BANK_SENDERS } from "@t3tools/client-runtime/kin/kinBankSenders";
import { kinChartView } from "@t3tools/client-runtime/kin/kinChart";
import { KIN_CURRENCY } from "@t3tools/client-runtime/kin/kinCurrency";
import { KIN_BANK } from "@t3tools/client-runtime/kin/kinLists";
import {
  KIN_MONEY,
  kinMoneyView,
  type KinListOpen,
  type KinMoneyFigure,
} from "@t3tools/client-runtime/kin/kinMoney";
import { kinCashView } from "@t3tools/client-runtime/kin/kinMoneyAnswers";
import {
  KIN_MONEY_HOME,
  kinBankDetail,
  kinFigureEntries,
  kinRatesLine,
  type KinBankRowView,
} from "@t3tools/client-runtime/kin/kinMoneyHome";
import type { KinWorkLive } from "@t3tools/client-runtime/kin/kinWorkStream";
import type { KinMoneySummary, KinRecordKey } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { UploadIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/skeleton";
import { cn } from "../lib/utils";
import { KinAttentionSection } from "./KinAttention";
import { KinChart } from "./KinChart";
import { kinClient } from "./kinClient";
import { KinGoals } from "./KinGoals";
import { KinBudgetsSection, KinOutlookSection, KinQuotesSection } from "./KinMoneyAnswers";
import { KinRatesDialog } from "./KinMoneyEstimate";
import { KinHeroFigure, KinMoneyGroup, KinMoneyRow } from "./KinMoneyHome";
import { KinMoneySuggested } from "./KinMoneySuggested";
import type { KinMoneyWhere } from "./kinPlaces";
import { openKinSettings } from "./kinSettingsAddress";
import { KinReceiptsSection } from "./KinReceipts";
import { KinSubscriptionsSection } from "./KinSubscriptions";
import { KinWorkNotice, KinWorkSection, KinWorkStaleLine } from "./KinWorkParts";
import { useKinGoals } from "./useKinAttention";
import { useNowMinuteMs } from "./useKinClock";
import {
  kinListsOf,
  useKinAskAgent,
  useKinCompanyProfile,
  useKinMoneySummary,
  useKinRates,
  type KinListsHandle,
} from "./useKinMoney";
import { useKinCash, useKinOutlook } from "./useKinMoneyAnswers";
import { useKinSectionOn } from "./useKinShell";
import type { KinWorkDirectory, KinWorkTarget } from "./useKinWork";

const OPENS =
  "rounded-md outline-none ring-ring hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset";

type PageProps = KinWorkTarget & {
  readonly where: KinMoneyWhere;
  readonly live: KinWorkLive;
  readonly stale: boolean;
  readonly directory: KinWorkDirectory;
  readonly lists: KinListsHandle;
  readonly onOpenList: (open: KinListOpen) => void;
  readonly onOpenKey: (key: KinRecordKey) => void;
  readonly onOpenDoc: (key: KinRecordKey) => void;
  readonly onDates: () => void;
  readonly onSubscriptions: () => void;
};

/** A page Money's home opens, in web Money's page frame: In the bank, the month, and the rest. */
export function KinMoneyPage(props: PageProps) {
  switch (props.where.money) {
    case "bank":
      return <BankPage {...props} />;
    case "month":
      return <MonthPage {...props} />;
    case "outlook":
      return <OutlookPage {...props} />;
    case "look":
      return <LookPage {...props} />;
    case "more":
      return <MorePage {...props} />;
    case "entries":
      return <EntriesPage {...props} figure={props.where.figure ?? ""} />;
  }
}

/**
 * The page's name in the breadcrumb, from what the host answered this reader; null while it hasn't,
 * or when it refused, so nothing in the address (a partner's name, a page) is ever echoed back.
 */
export function useKinMoneyPageTitle(target: KinWorkTarget, where: KinMoneyWhere | null) {
  const page = where?.money ?? null;
  const now = new Date(useNowMinuteMs());
  const cash = useKinCash(target, page === "bank" || page === "entries").state;
  const summary = useKinMoneySummary(target, {
    enabled: page === "month" || page === "look" || page === "more",
    use: "screen",
  }).state;
  const outlook = useKinOutlook(target, page === "outlook").state;
  switch (page) {
    case null:
      return null;
    case "bank":
      return cash._tag === "ready" ? KIN_MONEY_HOME.bank : null;
    case "entries":
      return cash._tag === "ready"
        ? (kinFigureEntries(cash.value, where?.figure ?? "", now)?.title ?? null)
        : null;
    case "month":
      return summary._tag === "ready" ? kinMoneyView(summary.value, []).monthLabel : null;
    case "look":
      return summary._tag === "ready" ? KIN_MONEY_HOME.toLook : null;
    case "more":
      return summary._tag === "ready" ? KIN_MONEY_HOME.setupTitle : null;
    case "outlook":
      return outlook._tag === "ready" ? KIN_MONEY_HOME.nextDays : null;
  }
}

/** What a reader the host refuses Money gets on any Money page: the home's own refusal. */
function Refused() {
  return <KinWorkNotice {...KIN_MONEY.onlyOwner} />;
}

/** "Send a statement" beside In the bank's breadcrumb; whoever can't read the bank isn't offered it. */
export function KinSendStatementButton(props: KinWorkTarget) {
  const agent = useKinAskAgent(props, "money");
  const { state } = useKinCash(props, true);
  if (agent === null || state._tag === "refused" || state._tag === "gone") return null;
  return (
    <Button size="sm" variant="outline" onClick={() => agent.ask(KIN_BANK.uploadMessage)}>
      <UploadIcon />
      {KIN_MONEY_HOME.sendOne}
    </Button>
  );
}

function Frame(props: {
  readonly target: KinWorkTarget;
  readonly stale?: boolean;
  readonly readAt?: number | null;
  readonly onRetry?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-8 scrollbar-gutter-both">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 pt-6">
        {props.stale === true ? (
          <KinWorkStaleLine
            environmentId={props.target.environmentId}
            readAt={props.readAt ?? null}
            {...(props.onRetry === undefined ? {} : { onRetry: props.onRetry })}
          />
        ) : null}
        {props.children}
      </div>
    </div>
  );
}

function Loading(props: { readonly label: string }) {
  return (
    <div role="status" aria-label={props.label} className="flex flex-col gap-2">
      <Skeleton className="h-9 w-64" />
      <Skeleton className="h-4 w-80 max-w-full" />
    </div>
  );
}

function Failed(props: { readonly text: string; readonly onRetry: () => void }) {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <span>{props.text}.</span>
      <Button size="xs" variant="ghost" onClick={props.onRetry}>
        {KIN_RETRY}
      </Button>
    </div>
  );
}

function entryRow(one: KinBankRowView, open: (key: KinRecordKey) => void) {
  const { key } = one;
  return (
    <KinMoneyRow
      key={one.id}
      label={one.label}
      line={one.line}
      look={one.look}
      amounts={one.amount === null ? [] : [one.amount]}
      onOpen={key === null ? null : () => open(key as KinRecordKey)}
    />
  );
}

/** In the bank: each account's figures as rows, what was recorded since, and what isn't counted. */
function BankPage(props: PageProps) {
  const now = new Date(useNowMinuteMs());
  const { state, refresh } = useKinCash(props, true);
  const rates = useKinRates(props);
  if (state._tag === "refused" || state._tag === "gone") return <Refused />;
  if (state._tag !== "ready")
    return (
      <Frame target={props}>
        {state._tag === "loading" ? (
          <Loading label={KIN_MONEY_HOME.loading} />
        ) : (
          <Failed text={KIN_MONEY_HOME.loadFailed} onRetry={refresh} />
        )}
      </Frame>
    );
  const detail = kinBankDetail(state.value, now, rates?.home ?? null);
  return (
    <Frame
      target={props}
      stale={props.stale || state.stale}
      readAt={Date.parse(state.value.asOf)}
      onRetry={refresh}
    >
      {detail.hero.state === "read" ? (
        <div className="flex flex-col gap-3">
          {detail.hero.figures.map((figure, index) => (
            <KinHeroFigure key={figure.id} figure={figure} first={index === 0} />
          ))}
        </div>
      ) : (
        <p className="text-sm text-pretty text-muted-foreground">{KIN_MONEY_HOME.notReadDetail}</p>
      )}
      {detail.recorded.map((group) => (
        <KinMoneyGroup key={group.id} title={group.title}>
          {group.rows.map((one) => entryRow(one, props.onOpenKey))}
        </KinMoneyGroup>
      ))}
      {detail.notCounted.length === 0 ? null : (
        <KinMoneyGroup title={KIN_MONEY_HOME.detail.notCounted}>
          {detail.notCounted.map((one) => entryRow(one, props.onOpenKey))}
        </KinMoneyGroup>
      )}
      {detail.accounts.map((account) => (
        <KinMoneyGroup key={account.id} title={account.title}>
          {account.rows.map((one) => entryRow(one, props.onOpenKey))}
        </KinMoneyGroup>
      ))}
      {detail.hero.state === "read" ? (
        <p className="px-1 text-xs text-pretty text-muted-foreground">{detail.note}</p>
      ) : null}
    </Frame>
  );
}

/** One figure, a line per currency. It opens the entries it was added up from. */
function Figure(props: {
  readonly figure: KinMoneyFigure;
  readonly onOpen: (open: KinListOpen) => void;
}) {
  const { figure } = props;
  const { open } = figure;
  const body = (
    <>
      <span className="text-xs text-muted-foreground">{figure.label}</span>
      {figure.lines.map((line) => (
        <span
          key={line}
          className={cn(
            "text-xl font-semibold tracking-tight tabular-nums",
            figure.late ? "text-destructive-foreground" : "text-foreground",
          )}
        >
          {line}
        </span>
      ))}
      {figure.note === null ? null : (
        <span className="text-xs text-muted-foreground">{figure.note}</span>
      )}
    </>
  );
  const shape = "flex min-w-0 flex-col items-start gap-0.5 px-2 py-1.5 text-start";
  return open === null ? (
    <div className={shape}>{body}</div>
  ) : (
    <button
      type="button"
      aria-label={`${figure.label}: ${figure.lines.join(" and ")}. Show the entries`}
      onClick={() => props.onOpen(open)}
      className={cn(shape, OPENS)}
    >
      {body}
    </button>
  );
}

/** The Money summary as the home reads it, so a page opens on what the home already holds. */
function SummaryPage(props: {
  readonly page: PageProps;
  readonly children: (summary: KinMoneySummary) => ReactNode;
}) {
  const { state, refresh } = useKinMoneySummary(props.page, { enabled: true, use: "screen" });
  if (state._tag === "refused" || state._tag === "gone") return <Refused />;
  if (state._tag !== "ready")
    return (
      <Frame target={props.page}>
        {state._tag === "loading" ? (
          <Loading label="Loading Money" />
        ) : (
          <Failed text={KIN_MONEY.loadFailed} onRetry={refresh} />
        )}
      </Frame>
    );
  return (
    <Frame
      target={props.page}
      stale={props.page.stale || state.stale}
      readAt={Date.parse(state.value.asOf)}
      onRetry={refresh}
    >
      {props.children(state.value)}
    </Frame>
  );
}

/** This month: what came in and went out, tax withheld, and spending by category. */
function MonthPage(props: PageProps) {
  return (
    <SummaryPage page={props}>
      {(summary) => {
        const view = kinMoneyView(summary, kinListsOf(props.lists));
        return (
          <>
            <div className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
              <Figure figure={view.received} onOpen={props.onOpenList} />
              <Figure figure={view.spent} onOpen={props.onOpenList} />
              {view.tdsDeducted === null ? null : (
                <Figure figure={view.tdsDeducted} onOpen={props.onOpenList} />
              )}
            </div>
            {view.categories.length === 0 ? null : (
              <KinMoneyGroup title={KIN_MONEY.byCategory}>
                {view.categories.map((category) => {
                  const { open } = category;
                  return (
                    <KinMoneyRow
                      key={category.key}
                      label={category.label}
                      amounts={[category.amount]}
                      onOpen={open === null ? null : () => props.onOpenList(open)}
                    />
                  );
                })}
              </KinMoneyGroup>
            )}
          </>
        );
      }}
    </SummaryPage>
  );
}

function OutlookPage(props: PageProps) {
  const rates = useKinRates(props);
  const { state } = useKinOutlook(props, true);
  if (state._tag === "refused" || state._tag === "gone") return <Refused />;
  return (
    <Frame target={props}>
      <KinOutlookSection
        {...props}
        seq={props.stale ? null : props.live.seq}
        rates={rates}
        partners={false}
        onOpenKey={props.onOpenKey}
        onOpenList={props.onOpenList}
      />
    </Frame>
  );
}

/** What to look at: money facts for this person, and entries agents suggested. */
function LookPage(props: PageProps) {
  return (
    <SummaryPage page={props}>
      {(summary) => {
        const view = kinMoneyView(summary, kinListsOf(props.lists));
        return (
          <>
            <KinAttentionSection
              {...props}
              scope={{ type: "money" }}
              names={props.directory.names}
              onOpen={(to) => {
                if (to.type === "record") props.onOpenKey(to.key);
              }}
            />
            {view.suggested.length === 0 ? null : (
              <KinMoneySuggested
                {...props}
                rows={view.suggested}
                more={view.suggestedMore}
                onOpenKey={props.onOpenKey}
                onOpenList={props.onOpenList}
                onChanged={() => {}}
              />
            )}
          </>
        );
      }}
    </SummaryPage>
  );
}

/**
 * More: the places people go from Money (quotes, expenses, dates, goals, the year and the charts),
 * then what is set once: bank alerts, statements and exchange rates.
 */
function MorePage(props: PageProps) {
  const router = useRouter();
  const now = new Date(useNowMinuteMs());
  const seq = props.stale ? null : props.live.seq;
  const rates = useKinRates(props);
  const goals = useKinGoals(props, { enabled: true, money: true });
  const agent = useKinAskAgent(props, "money");
  const cash = useKinCash(props, true).state;
  const invoicesOn = useKinSectionOn(props.environmentId, "invoices");
  const ratesAllowed = useAtomValue(kinClient.companyRead.permissionAtom(props.environmentId));
  const alertsAllowed = useAtomValue(kinClient.bankSendersList.permissionAtom(props.environmentId));
  const profile = useKinCompanyProfile(props, ratesAllowed).state;
  const [ratesOpen, setRatesOpen] = useState(false);
  const cashView = cash._tag === "ready" ? kinCashView(cash.value, null, now) : null;
  return (
    <SummaryPage page={props}>
      {(summary) => {
        const view = kinMoneyView(summary, kinListsOf(props.lists));
        const { expenses } = view;
        return (
          <>
            <div className="flex flex-col gap-1">
              {!invoicesOn ? null : (
                <KinQuotesSection
                  {...props}
                  lists={kinListsOf(props.lists)}
                  seq={seq}
                  rates={rates}
                  onOpenKey={props.onOpenKey}
                  onOpenList={props.onOpenList}
                />
              )}
              <KinBudgetsSection {...props} seq={seq} rates={rates} lists={props.lists} />
              {expenses === null ? null : (
                <KinWorkSection
                  title={expenses.label}
                  fold={{
                    summary: expenses.summary,
                    onOpen: () => props.onOpenList(expenses.open),
                  }}
                >
                  {null}
                </KinWorkSection>
              )}
              <KinSubscriptionsSection
                {...props}
                lists={kinListsOf(props.lists)}
                seq={seq}
                rates={rates}
                onOpen={props.onSubscriptions}
              />
              {summary.upcomingTotal === 0 ? null : (
                <KinWorkSection
                  title={KIN_MONEY.upcoming}
                  fold={{
                    summary: KIN_MONEY.upcomingCount(summary.upcomingTotal),
                    onOpen: props.onDates,
                  }}
                >
                  {null}
                </KinWorkSection>
              )}
              <KinReceiptsSection
                {...props}
                onOpenDoc={props.onOpenDoc}
                onOpenKey={props.onOpenKey}
              />
              <KinGoals {...props} goals={goals} />
              <KinWorkSection title={view.yearLabel} fold={{ summary: null }}>
                <div className="grid grid-cols-2 gap-x-6 gap-y-2">
                  <Figure figure={view.yearReceived} onOpen={props.onOpenList} />
                  <Figure figure={view.yearSpent} onOpen={props.onOpenList} />
                  {view.yearTdsDeducted === null ? null : (
                    <Figure figure={view.yearTdsDeducted} onOpen={props.onOpenList} />
                  )}
                </div>
                {view.charts.map((chart) => (
                  <section
                    key={chart.unit.kind === "money" ? chart.unit.currency : ""}
                    className="px-2"
                  >
                    <KinChart view={kinChartView(chart)} />
                  </section>
                ))}
                {view.charts.length === 0 ? null : (
                  <MonthsTable view={view} onOpen={props.onOpenList} />
                )}
              </KinWorkSection>
            </div>
            <h2 className="px-1 pt-2 text-sm font-semibold text-foreground">
              {KIN_MONEY_HOME.setupGroup}
            </h2>
            {!alertsAllowed ? null : (
              <KinMoneyGroup>
                <KinMoneyRow
                  label={KIN_BANK_SENDERS.title}
                  line={KIN_BANK_SENDERS.description}
                  onOpen={() =>
                    openKinSettings(router.history, "connections", undefined, "kin-bank-senders")
                  }
                />
              </KinMoneyGroup>
            )}
            {cash._tag === "refused" || cash._tag === "gone" ? null : (
              <KinMoneyGroup title={KIN_MONEY_HOME.statements}>
                {agent === null ? (
                  <KinMoneyRow label={cashView?.bank ?? KIN_MONEY.noBank} />
                ) : (
                  <KinMoneyRow
                    label={KIN_BANK.upload}
                    line={cashView?.bank ?? null}
                    onOpen={() => agent.ask(KIN_BANK.uploadMessage)}
                  />
                )}
              </KinMoneyGroup>
            )}
            {!ratesAllowed ? null : (
              <KinMoneyGroup>
                <KinMoneyRow
                  label={KIN_CURRENCY.rates}
                  line={
                    profile._tag === "ready"
                      ? kinRatesLine(profile.value, now, props.directory.names.zone)
                      : KIN_MONEY_HOME.loading
                  }
                  onOpen={() => setRatesOpen(true)}
                />
              </KinMoneyGroup>
            )}
            {ratesOpen ? <KinRatesDialog {...props} onClose={() => setRatesOpen(false)} /> : null}
          </>
        );
      }}
    </SummaryPage>
  );
}

function MonthsTable(props: {
  readonly view: ReturnType<typeof kinMoneyView>;
  readonly onOpen: (open: KinListOpen) => void;
}) {
  return (
    <table className="w-full text-sm">
      <caption className="px-2 py-1 text-start text-xs text-muted-foreground">
        {KIN_MONEY.months}
      </caption>
      <thead>
        <tr className="text-xs text-muted-foreground">
          <th scope="col" className="px-2 py-1 text-start font-medium">
            Month
          </th>
          <th scope="col" className="px-2 py-1 text-end font-medium">
            {KIN_MONEY.received}
          </th>
          <th scope="col" className="px-2 py-1 text-end font-medium">
            {KIN_MONEY.spent}
          </th>
        </tr>
      </thead>
      <tbody>
        {props.view.months.map((month) => (
          <tr key={month.month} className="border-t border-border/60">
            <th scope="row" className="px-2 py-1 text-start font-normal text-foreground">
              {month.label}
            </th>
            {(
              [
                [month.received, month.openReceived, KIN_MONEY.received],
                [month.spent, month.openSpent, KIN_MONEY.spent],
              ] as const
            ).map(([amount, open, label]) => (
              <td key={label} className="py-0.5 text-end tabular-nums">
                {open === null ? (
                  <span className="px-2 text-muted-foreground">{amount}</span>
                ) : (
                  <button
                    type="button"
                    aria-label={`${label} in ${month.label}: ${amount}. Show the entries`}
                    onClick={() => props.onOpen(open)}
                    className={cn("px-2 py-0.5 text-foreground", OPENS)}
                  >
                    {amount}
                  </button>
                )}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A partner's figure: its total at the top, then each entry behind it, each opening its entry. */
function EntriesPage(props: PageProps & { readonly figure: string }) {
  const now = new Date(useNowMinuteMs());
  const { state, refresh } = useKinCash(props, true);
  if (state._tag === "refused" || state._tag === "gone") return <Refused />;
  const page = state._tag === "ready" ? kinFigureEntries(state.value, props.figure, now) : null;
  return (
    <Frame target={props}>
      {state._tag === "loading" ? (
        <Loading label={KIN_MONEY_HOME.loading} />
      ) : state._tag === "failed" ? (
        <Failed text={KIN_MONEY_HOME.loadFailed} onRetry={refresh} />
      ) : page === null ? (
        // Only someone who can read Money gets here: the figure was settled since, so no refusal.
        <p className="text-sm text-muted-foreground">{KIN_MONEY_HOME.nothingBehind}</p>
      ) : (
        <>
          <div className="flex flex-col gap-0.5">
            <span className="text-sm text-muted-foreground">{page.title}</span>
            {page.amounts.map((amount) => (
              <span
                key={amount}
                className="text-4xl font-semibold tracking-tight text-foreground tabular-nums"
              >
                {amount}
              </span>
            ))}
            {page.line === null ? null : (
              <span className="text-sm text-pretty text-muted-foreground">{page.line}</span>
            )}
          </div>
          <KinMoneyGroup>
            {page.rows.length === 0 ? (
              <KinMoneyRow label={KIN_MONEY_HOME.nothingBehind} />
            ) : (
              page.rows.map((one) => entryRow(one, props.onOpenKey))
            )}
          </KinMoneyGroup>
        </>
      )}
    </Frame>
  );
}
