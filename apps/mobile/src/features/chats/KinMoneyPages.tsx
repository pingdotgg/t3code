import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { kinChartView } from "@t3tools/client-runtime/kin/kinChart";
import { KIN_CURRENCY } from "@t3tools/client-runtime/kin/kinCurrency";
import { kinDatesAgenda } from "@t3tools/client-runtime/kin/kinDates";
import { KIN_BANK } from "@t3tools/client-runtime/kin/kinLists";
import { KIN_MONEY, kinMoneyView, type KinMoneyFigure } from "@t3tools/client-runtime/kin/kinMoney";
import { kinCashView } from "@t3tools/client-runtime/kin/kinMoneyAnswers";
import {
  KIN_MONEY_HOME,
  kinBankDetail,
  kinFigureEntries,
  kinRatesLine,
} from "@t3tools/client-runtime/kin/kinMoneyHome";
import type { KinAttentionOpen } from "@t3tools/client-runtime/kin/kinAttention";
import {
  EnvironmentId,
  KinOrgId,
  type KinMoneySummary,
  type KinRecordKey,
} from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { KinAttentionSection } from "./KinAttention";
import { KinBankSendersSection } from "./KinBankSenders";
import { KinGoals } from "./KinGoals";
import { KinReceiptsSection } from "./KinInvoice";
import { KinBudgetsSection, KinOutlookSection, KinQuotesSection } from "./KinMoneyAnswers";
import { KinHeroFigure, KinMoneyRow, type KinMoneyPageParams } from "./KinMoneyHome";
import { KinMoneySuggested } from "./KinMoneySuggested";
import { KinSubscriptionsSection } from "./KinSubscriptions";
import { KinDateRowLine, useKinOpenList } from "./KinWorkMoney";
import { KinLoadFailedRow } from "./components/KinLoadFailed";
import { KinFoldSection, KinWorkFrame, KinWorkLoading } from "./components/KinWorkPieces";
import { KinChart } from "./widgets/KinChart";
import { kinClient } from "./state/kinClient";
import {
  kinListsOf,
  useKinAskAgent,
  useKinCompanyProfile,
  useKinLists,
  useKinMoneySummary,
  useKinRates,
} from "./state/useKinMoney";
import { useKinCash } from "./state/useKinMoneyAnswers";
import { useKinSectionOn } from "./state/useKinShell";
import { useKinWorkDirectory, useKinWorkZone, type KinWorkTarget } from "./state/useKinWork";

/** A page Money's home opens: In the bank, the month, the next 30 days, To look at, set-up. */
export function KinMoneyPageScreen({ route }: StaticScreenProps<KinMoneyPageParams>) {
  const target = {
    environmentId: EnvironmentId.make(route.params.environmentId),
    orgId: KinOrgId.make(route.params.orgId),
  };
  switch (route.params.page) {
    case "bank":
      return <BankPage {...target} />;
    case "month":
      return <MonthPage {...target} />;
    case "outlook":
      return <OutlookPage {...target} />;
    case "look":
      return <LookPage {...target} />;
    case "setup":
      return <SetupPage {...target} />;
    case "entries":
      return <EntriesPage {...target} figure={route.params.figure ?? ""} />;
  }
}

function Page(props: { readonly title: string; readonly children: React.ReactNode }) {
  const navigation = useNavigation();
  return (
    <KinWorkFrame title={props.title} onBack={() => navigation.goBack()}>
      {props.children}
    </KinWorkFrame>
  );
}

function Plain(props: { readonly children: string }) {
  return (
    <Text textRole="body" className="bg-grouped-card px-4 py-3 text-foreground-muted">
      {props.children}
    </Text>
  );
}

/** The Money summary as the home reads it, so a page opens on what the home already holds. */
function useSummary(target: KinWorkTarget) {
  const datesAllowed = useAtomValue(kinClient.workDates.permissionAtom(target.environmentId));
  return useKinMoneySummary(target, { enabled: true, use: datesAllowed ? "screen" : "rows" });
}

const useOpenEntry = (target: KinWorkTarget) => {
  const navigation = useNavigation();
  return (task: KinRecordKey) => navigation.navigate("KinWorkItem", { ...target, task });
};

/** In the bank: each account's figures as rows, what was recorded since, and what isn't counted. */
function BankPage(props: KinWorkTarget) {
  const now = new Date(useNowMinuteMs());
  const { state, refresh } = useKinCash(props, true);
  const rates = useKinRates(props);
  const open = useOpenEntry(props);
  if (state._tag !== "ready")
    return (
      <Page title={KIN_MONEY_HOME.bank}>
        {state._tag === "loading" ? (
          <KinWorkLoading label={KIN_MONEY_HOME.loading} />
        ) : (
          <ListSection>
            <KinLoadFailedRow
              title={KIN_MONEY_HOME.loadFailed}
              cause={state._tag === "failed" ? state.cause : null}
              onRetry={refresh}
            />
          </ListSection>
        )}
      </Page>
    );
  const detail = kinBankDetail(state.value, now, rates?.home ?? null);
  const row = (one: (typeof detail.notCounted)[number]) => {
    const { key } = one;
    return (
      <KinMoneyRow
        key={one.id}
        label={one.label}
        line={one.line}
        look={one.look}
        amounts={one.amount === null ? [] : [one.amount]}
        onPress={key === null ? null : () => open(key as KinRecordKey)}
      />
    );
  };
  return (
    <Page title={KIN_MONEY_HOME.bank}>
      {detail.hero.state === "read" ? (
        <View className="gap-2 px-2">
          {detail.hero.figures.map((figure, index) => (
            <KinHeroFigure key={figure.id} figure={figure} first={index === 0} />
          ))}
        </View>
      ) : (
        <Text textRole="body" className="px-2 text-foreground-muted">
          {KIN_MONEY_HOME.notReadDetail}
        </Text>
      )}
      {detail.accounts.map((account) => (
        <ListSection key={account.id} title={account.title}>
          {account.rows.map(row)}
        </ListSection>
      ))}
      {detail.recorded.map((group) => (
        <ListSection key={group.id} title={group.title}>
          {group.rows.map(row)}
        </ListSection>
      ))}
      {detail.hero.state === "read" ? (
        <Text textRole="footnote" className="px-4 text-foreground-muted">
          {detail.note}
        </Text>
      ) : null}
      {detail.notCounted.length === 0 ? null : (
        <ListSection title={KIN_MONEY_HOME.detail.notCounted}>
          {detail.notCounted.map(row)}
        </ListSection>
      )}
    </Page>
  );
}

/** One figure, a line per currency. It opens the entries it was added up from. */
function Figure(props: {
  readonly figure: KinMoneyFigure;
  readonly onOpen: (open: NonNullable<KinMoneyFigure["open"]>) => void;
}) {
  const { figure } = props;
  const { open } = figure;
  return (
    <Pressable
      accessibilityRole={open === null ? "text" : "button"}
      accessibilityLabel={[figure.label, figure.lines.join(" and "), figure.note]
        .filter((part) => part !== null)
        .join(". ")}
      {...(open === null ? {} : { accessibilityHint: "Shows the entries" })}
      disabled={open === null}
      onPress={() => (open === null ? undefined : props.onOpen(open))}
      className="min-h-11 min-w-0 flex-1 gap-0.5 active:opacity-60"
    >
      <Text textRole="footnote" className="text-foreground-muted">
        {figure.label}
      </Text>
      {figure.lines.map((line) => (
        <Text
          key={line}
          textRole="headline"
          selectable
          className={cn(
            "font-t3-bold tabular-nums",
            figure.late ? "text-danger-foreground" : "text-foreground",
          )}
        >
          {line}
        </Text>
      ))}
      {figure.note === null ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          {figure.note}
        </Text>
      )}
    </Pressable>
  );
}

function SummaryPage(props: {
  readonly target: KinWorkTarget;
  readonly title: (summary: KinMoneySummary) => string;
  readonly children: (summary: KinMoneySummary) => React.ReactNode;
}) {
  const money = useSummary(props.target);
  const { state } = money;
  if (state._tag !== "ready")
    return (
      <Page title={KIN_MONEY.title}>
        {state._tag === "loading" ? (
          <KinWorkLoading label="Loading Money" />
        ) : (
          <ListSection>
            <KinLoadFailedRow
              title={KIN_MONEY.loadFailed}
              cause={state._tag === "failed" ? state.cause : null}
              onRetry={money.refresh}
            />
          </ListSection>
        )}
      </Page>
    );
  return <Page title={props.title(state.value)}>{props.children(state.value)}</Page>;
}

/** This month: what came in and went out, tax withheld, and spending by category. */
function MonthPage(props: KinWorkTarget) {
  const lists = useKinLists(props, { enabled: true, money: true });
  const openList = useKinOpenList(props);
  return (
    <SummaryPage target={props} title={(summary) => kinMoneyView(summary, []).monthLabel}>
      {(summary) => {
        const view = kinMoneyView(summary, kinListsOf(lists));
        return (
          <>
            <ListSection>
              <View className="flex-row gap-4 bg-grouped-card px-4 py-2.5">
                <Figure figure={view.received} onOpen={openList} />
                <Figure figure={view.spent} onOpen={openList} />
              </View>
              {view.tdsDeducted === null ? null : (
                <View className="flex-row gap-4 bg-grouped-card px-4 py-2.5">
                  <Figure figure={view.tdsDeducted} onOpen={openList} />
                </View>
              )}
            </ListSection>
            {view.categories.length === 0 ? null : (
              <ListSection title={KIN_MONEY.byCategory}>
                {view.categories.map((category) => {
                  const { open } = category;
                  return (
                    <KinMoneyRow
                      key={category.key}
                      label={category.label}
                      amounts={[category.amount]}
                      onPress={open === null ? null : () => openList(open)}
                    />
                  );
                })}
              </ListSection>
            )}
          </>
        );
      }}
    </SummaryPage>
  );
}

function OutlookPage(props: KinWorkTarget) {
  const rates = useKinRates(props);
  return (
    <Page title={KIN_MONEY_HOME.nextDays}>
      <KinOutlookSection {...props} seq={null} rates={rates} partners={false} />
    </Page>
  );
}

/** What to look at: money facts for this person, and entries agents suggested. */
function LookPage(props: KinWorkTarget) {
  const navigation = useNavigation();
  const openList = useKinOpenList(props);
  const lists = useKinLists(props, { enabled: true, money: true });
  const directory = useKinWorkDirectory(props, true);
  const open = useOpenEntry(props);
  const money = useSummary(props);
  const openRecord = (to: KinAttentionOpen) => {
    if (to.type === "record") navigation.navigate("KinWorkItem", { ...props, task: to.key });
  };
  const view =
    money.state._tag === "ready" ? kinMoneyView(money.state.value, kinListsOf(lists)) : null;
  return (
    <Page title={KIN_MONEY_HOME.toLook}>
      <KinAttentionSection
        {...props}
        scope={{ type: "money" }}
        names={directory.names}
        onOpen={openRecord}
      />
      {view === null || view.suggested.length === 0 ? null : (
        <KinMoneySuggested
          {...props}
          rows={view.suggested}
          more={view.suggestedMore}
          onOpenKey={open}
          onOpenList={openList}
          onChanged={money.refresh}
        />
      )}
    </Page>
  );
}

/**
 * More: the places people go from Money (quotes, expenses, dates, goals, the year and the charts),
 * then what is set once: bank alerts, statements and exchange rates.
 */
function SetupPage(props: KinWorkTarget) {
  const navigation = useNavigation();
  const now = new Date(useNowMinuteMs());
  const agent = useKinAskAgent(props, "money");
  const cash = useKinCash(props, true).state;
  const rates = useKinRates(props);
  const ratesAllowed = useAtomValue(kinClient.companyRead.permissionAtom(props.environmentId));
  const profile = useKinCompanyProfile(props, ratesAllowed).state;
  const { zone } = useKinWorkZone(props);
  const datesAllowed = useAtomValue(kinClient.workDates.permissionAtom(props.environmentId));
  const invoicesOn = useKinSectionOn(props.environmentId, "invoices");
  const lists = useKinLists(props, { enabled: true, money: true });
  const directory = useKinWorkDirectory(props, true);
  const openList = useKinOpenList(props);
  const open = useOpenEntry(props);
  const cashView = cash._tag === "ready" ? kinCashView(cash.value, null, now) : null;
  return (
    <SummaryPage target={props} title={() => KIN_MONEY_HOME.setupTitle}>
      {(summary) => {
        const view = kinMoneyView(summary, kinListsOf(lists));
        const { expenses } = view;
        return (
          <>
            <View className="gap-2">
              {invoicesOn ? (
                <KinQuotesSection {...props} seq={null} rates={rates} lists={kinListsOf(lists)} />
              ) : null}
              <KinBudgetsSection {...props} seq={null} rates={rates} lists={kinListsOf(lists)} />
              {expenses === null ? null : (
                <KinFoldSection
                  title={expenses.label}
                  summary={expenses.summary}
                  onOpen={() => openList(expenses.open)}
                />
              )}
              <KinSubscriptionsSection
                {...props}
                lists={kinListsOf(lists)}
                directory={directory}
                seq={null}
                rates={rates}
              />
              {summary.upcomingTotal === 0 ? null : datesAllowed ? (
                <KinFoldSection
                  title={KIN_MONEY.upcoming}
                  summary={KIN_MONEY.upcomingCount(summary.upcomingTotal)}
                  onOpen={() => navigation.navigate("KinDates", props)}
                />
              ) : (
                <KinFoldSection
                  title={KIN_MONEY.upcoming}
                  summary={KIN_MONEY.upcomingCount(summary.upcomingTotal)}
                >
                  {kinDatesAgenda(summary.upcoming, directory.names, now).flatMap((day) =>
                    day.rows.map((row) => (
                      <KinDateRowLine key={row.id} row={row} onPress={() => open(row.key)} />
                    )),
                  )}
                </KinFoldSection>
              )}
              <KinReceiptsSection {...props} seq={null} />
              <KinGoals {...props} seq={null} />
              <KinFoldSection title={view.yearLabel} summary={null}>
                <View className="flex-row gap-4 bg-grouped-card px-4 py-2.5">
                  <Figure figure={view.yearReceived} onOpen={openList} />
                  <Figure figure={view.yearSpent} onOpen={openList} />
                </View>
                {view.yearTdsDeducted === null ? null : (
                  <View className="flex-row gap-4 bg-grouped-card px-4 py-2.5">
                    <Figure figure={view.yearTdsDeducted} onOpen={openList} />
                  </View>
                )}
              </KinFoldSection>
              <KinFoldSection title={KIN_MONEY.months} summary={null}>
                {view.charts.map((chart) => (
                  <View
                    key={chart.unit.kind === "money" ? chart.unit.currency : ""}
                    className="bg-grouped-card px-4 py-2.5"
                  >
                    <KinChart view={kinChartView(chart)} />
                  </View>
                ))}
                {view.months.map((month) => {
                  const received = month.openReceived;
                  const spent = month.openSpent;
                  return (
                    <View key={month.month} className="gap-1 bg-grouped-card px-4 py-2.5">
                      <Text textRole="footnote" className="text-foreground-muted">
                        {month.label}
                      </Text>
                      <View className="flex-row gap-4">
                        <MonthFigure
                          label={KIN_MONEY.received}
                          amount={month.received}
                          onOpen={received === null ? null : () => openList(received)}
                        />
                        <MonthFigure
                          label={KIN_MONEY.spent}
                          amount={month.spent}
                          onOpen={spent === null ? null : () => openList(spent)}
                        />
                      </View>
                    </View>
                  );
                })}
              </KinFoldSection>
            </View>
            <Text
              textRole="title"
              accessibilityRole="header"
              className="px-2 pt-2 font-t3-bold text-foreground"
            >
              {KIN_MONEY_HOME.setupGroup}
            </Text>
            <KinBankSendersSection {...props} />
            {cash._tag === "refused" ? null : (
              <ListSection title={KIN_MONEY_HOME.statements}>
                {agent === null ? (
                  <Plain>{cashView?.bank ?? KIN_MONEY.noBank}</Plain>
                ) : (
                  <ListActionRow
                    label={KIN_BANK.upload}
                    {...(cashView?.bank == null ? {} : { description: cashView.bank })}
                    onPress={() => agent.ask(KIN_BANK.uploadMessage)}
                  />
                )}
              </ListSection>
            )}
            {!ratesAllowed ? null : (
              <KinFoldSection
                title={KIN_CURRENCY.rates}
                summary={
                  profile._tag === "ready"
                    ? kinRatesLine(profile.value, now, zone)
                    : KIN_MONEY_HOME.loading
                }
                onOpen={() =>
                  navigation.navigate("KinRates", {
                    environmentId: String(props.environmentId),
                    orgId: String(props.orgId),
                  })
                }
              />
            )}
          </>
        );
      }}
    </SummaryPage>
  );
}

function MonthFigure(props: {
  readonly label: string;
  readonly amount: string;
  readonly onOpen: (() => void) | null;
}) {
  const { onOpen } = props;
  return (
    <Pressable
      accessibilityRole={onOpen === null ? "text" : "button"}
      accessibilityLabel={`${props.label}: ${props.amount}`}
      disabled={onOpen === null}
      onPress={() => onOpen?.()}
      className="min-h-11 min-w-0 flex-1 justify-center active:opacity-60"
    >
      <Text textRole="footnote" className="text-foreground-muted">
        {props.label}
      </Text>
      <Text textRole="body" className="tabular-nums text-foreground">
        {props.amount}
      </Text>
    </Pressable>
  );
}

/** A partner's figure: its total at the top, then each entry behind it, each opening its entry. */
function EntriesPage(props: KinWorkTarget & { readonly figure: string }) {
  const now = new Date(useNowMinuteMs());
  const { state } = useKinCash(props, true);
  const open = useOpenEntry(props);
  const label = props.figure.split("\n")[1];
  const page = state._tag === "ready" ? kinFigureEntries(state.value, props.figure, now) : null;
  return (
    <Page title={label ?? KIN_MONEY.title}>
      {state._tag === "loading" ? (
        <KinWorkLoading label={KIN_MONEY_HOME.loading} />
      ) : page === null ? (
        <ListSection>
          <Plain>{KIN_MONEY_HOME.nothingBehind}</Plain>
        </ListSection>
      ) : (
        <>
          <View accessible className="gap-0.5 px-2">
            <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
              {page.title}
            </Text>
            {page.amounts.map((amount) => (
              <Text
                key={amount}
                textRole="largeTitle"
                selectable
                className="font-t3-bold tabular-nums text-foreground"
              >
                {amount}
              </Text>
            ))}
            {page.line === null ? null : (
              <Text textRole="footnote" className="text-foreground-muted">
                {page.line}
              </Text>
            )}
          </View>
          <ListSection>
            {page.rows.map((row) => {
              const { key } = row;
              return (
                <KinMoneyRow
                  key={row.id}
                  label={row.label}
                  line={row.line}
                  amounts={row.amount === null ? [] : [row.amount]}
                  onPress={key === null ? null : () => open(key as KinRecordKey)}
                />
              );
            })}
            {page.rows.length === 0 ? <Plain>{KIN_MONEY_HOME.nothingBehind}</Plain> : null}
          </ListSection>
        </>
      )}
    </Page>
  );
}
