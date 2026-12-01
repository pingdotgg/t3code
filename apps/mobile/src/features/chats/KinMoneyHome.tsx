import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { kinHostLink } from "@t3tools/client-runtime/kin/kinHost";
import { KIN_BANK } from "@t3tools/client-runtime/kin/kinLists";
import type { KinListOpen } from "@t3tools/client-runtime/kin/kinMoney";
import { kinOutlookView } from "@t3tools/client-runtime/kin/kinMoneyAnswers";
import {
  KIN_MONEY_HOME,
  kinBankHero,
  kinMonthFold,
  kinNextDaysLine,
  kinOwedRows,
  kinPartnerRows,
  kinRecentView,
  kinToLookLine,
  type KinBankFigureView,
  type KinPartnerRowView,
} from "@t3tools/client-runtime/kin/kinMoneyHome";
import { kinWorkReadUnreachable } from "@t3tools/client-runtime/kin/kinWorkForms";
import type { KinListDefinition, KinMoneySummary, KinRecordKey } from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ListSection } from "../../components/ui/ListSection";
import { RowPressable } from "../../components/ui/RowPressable";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { KinLoadFailedRow } from "./components/KinLoadFailed";
import { kinLines, useKinTextGrows } from "./components/kinTextGrows";
import { KinPartnersToName } from "./KinMoneyAnswers";
import { kinClient } from "./state/kinClient";
import { useKinAskAgent, useKinRates } from "./state/useKinMoney";
import { useKinCash, useKinOutlook } from "./state/useKinMoneyAnswers";
import { useKinHostAt } from "./state/useKinHost";
import type { KinWorkTarget } from "./state/useKinWork";

/** The pages Money's home opens, each one tap away. */
export type KinMoneyPageName = "bank" | "month" | "outlook" | "look" | "setup" | "entries";

export type KinMoneyPageParams = {
  readonly environmentId: string;
  readonly orgId: string;
  readonly page: KinMoneyPageName;
  /** For `entries`: the named figure, as `name\nlabel`. */
  readonly figure?: string;
};

export function useKinOpenMoneyPage(target: KinWorkTarget) {
  const navigation = useNavigation();
  return (page: KinMoneyPageName, figure?: string) =>
    navigation.navigate("KinMoneyPage", {
      environmentId: String(target.environmentId),
      orgId: String(target.orgId),
      page,
      ...(figure === undefined ? {} : { figure }),
    });
}

const Chevron = () => (
  <SymbolView
    name="chevron.right"
    size={13}
    tintColorClassName="accent-icon-muted"
    type="monochrome"
  />
);

/**
 * A row with its name and line on the left and its exact amounts on the right. The amounts never
 * shrink or cut; the name takes the squeeze, and the line wraps so a status word is never cut.
 */
export function KinMoneyRow(props: {
  readonly label: string;
  readonly line?: string | null;
  /** Drawn after the line in red: the overdue or late part only. */
  readonly late?: string | null;
  /** The line in orange: something to look at. */
  readonly look?: boolean;
  readonly amounts?: ReadonlyArray<string>;
  readonly about?: string | null;
  readonly onPress?: (() => void) | null;
}) {
  const grows = useKinTextGrows();
  const onPress = props.onPress ?? null;
  const amounts = props.amounts ?? [];
  const line = props.line ?? null;
  return (
    <RowPressable
      accessibilityRole={onPress === null ? "text" : "button"}
      accessibilityLabel={[props.label, line, props.late ?? null, ...amounts, props.about ?? null]
        .filter((part) => part !== null && part !== "")
        .join(". ")}
      disabled={onPress === null}
      onPress={onPress ?? undefined}
      className={cn(
        "min-h-11 bg-grouped-card px-4 py-2.5",
        grows ? "gap-1" : "flex-row items-center gap-3",
      )}
    >
      <View className={cn("gap-0.5", !grows && "min-w-0 flex-1")}>
        <Text textRole="body" numberOfLines={kinLines(1, grows)} className="text-foreground">
          {props.label}
        </Text>
        {line === null && (props.late ?? null) === null ? null : (
          <Text
            textRole="footnote"
            className={
              props.look ? "font-t3-medium text-warning-foreground" : "text-foreground-muted"
            }
          >
            {line}
            {props.late == null ? null : (
              <Text textRole="footnote" className="text-danger-foreground">
                {line === null ? props.late : ` · ${props.late}`}
              </Text>
            )}
          </Text>
        )}
      </View>
      {amounts.length === 0 && onPress === null ? null : (
        <View className={cn("flex-row items-center gap-2", !grows && "shrink-0")}>
          <View className={grows ? "items-start" : "items-end"}>
            {amounts.map((amount) => (
              <Text key={amount} textRole="body" className="tabular-nums text-foreground">
                {amount}
              </Text>
            ))}
            {props.about == null ? null : (
              <Text textRole="footnote" className="tabular-nums text-foreground-muted">
                {props.about}
              </Text>
            )}
          </View>
          {onPress === null || grows ? null : <Chevron />}
        </View>
      )}
    </RowPressable>
  );
}

function Plain(props: { readonly children: string }) {
  return (
    <Text textRole="body" className="bg-grouped-card px-4 py-3 text-foreground-muted">
      {props.children}
    </Text>
  );
}

/** One currency's figure: the bank's own, or a labelled estimate, with where it came from. */
export function KinHeroFigure(props: {
  readonly figure: KinBankFigureView;
  readonly first: boolean;
}) {
  const { figure } = props;
  return (
    <View className="gap-0.5">
      {figure.amount === null ? null : (
        <Text
          textRole={figure.large && props.first ? "largeTitle" : "title"}
          selectable
          className="font-t3-bold tabular-nums text-foreground"
        >
          {figure.amount}
        </Text>
      )}
      <Text
        textRole="footnote"
        className={
          figure.basis === "withheld" ? "text-warning-foreground" : "text-foreground-muted"
        }
      >
        {figure.source}
      </Text>
      {figure.since === null ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          {figure.since}
        </Text>
      )}
    </View>
  );
}

/**
 * In the bank: the bank's own figure first, never with Kin's records added in. A tap opens what
 * it is made of. Absent for whoever can't read the bank, as before.
 */
export function KinMoneyBank(
  props: KinWorkTarget & {
    readonly onOpen: () => void;
    /** Another button is the page's one primary action: these stay text buttons. */
    readonly quiet?: boolean;
  },
) {
  const now = new Date(useNowMinuteMs());
  const { state, refresh } = useKinCash(props, true);
  const rates = useKinRates(props);
  const agent = useKinAskAgent(props, "money");
  const navigation = useNavigation();
  const canAlerts = useAtomValue(kinClient.bankSendersAdd.permissionAtom(props.environmentId));
  const link = kinHostLink(useKinHostAt(props.environmentId));
  if (state._tag === "refused" || state._tag === "gone") return null;
  if (kinWorkReadUnreachable(state, link)) return null;
  const heading = (estimate: boolean) => (
    <View className="flex-row items-center gap-2">
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {KIN_MONEY_HOME.bank}
      </Text>
      {estimate ? <Chip label={KIN_MONEY_HOME.estimate} tone="warning" size="small" /> : null}
    </View>
  );
  if (state._tag !== "ready")
    return (
      <View className="gap-2">
        <View className="px-2">{heading(false)}</View>
        <ListSection>
          {state._tag === "loading" ? (
            <Plain>{KIN_MONEY_HOME.loading}</Plain>
          ) : (
            <KinLoadFailedRow
              title={KIN_MONEY_HOME.loadFailed}
              cause={state._tag === "failed" ? state.cause : null}
              onRetry={refresh}
            />
          )}
        </ListSection>
      </View>
    );
  const hero = kinBankHero(state.value, now, rates?.home ?? null);
  if (hero.state === "notRead") {
    const alerts = canAlerts
      ? () =>
          navigation.navigate("KinBankSenderAdd", {
            environmentId: String(props.environmentId),
            orgId: String(props.orgId),
          })
      : null;
    const statement = agent === null ? null : () => agent.ask(KIN_BANK.uploadMessage);
    return (
      <View className="gap-3 px-2">
        <View className="gap-0.5">
          {heading(false)}
          <Text textRole="title" className="font-t3-bold text-foreground-muted">
            {KIN_MONEY_HOME.notRead}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {KIN_MONEY_HOME.notReadDetail}
          </Text>
        </View>
        {alerts === null ? null : (
          <Button
            tone={props.quiet ? "text" : "primary"}
            fullWidth
            label={KIN_MONEY_HOME.turnOnAlerts}
            onPress={alerts}
          />
        )}
        {statement === null ? null : (
          <Button
            tone={alerts === null && !props.quiet ? "primary" : "text"}
            fullWidth
            label={alerts === null ? KIN_BANK.upload : KIN_MONEY_HOME.sendStatement}
            onPress={statement}
          />
        )}
      </View>
    );
  }
  const estimate = hero.figures.some((one) => one.basis === "estimate");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        KIN_MONEY_HOME.bank,
        estimate ? KIN_MONEY_HOME.estimate : null,
        ...hero.figures.flatMap((one) => [one.amount, one.source, one.since]),
      ]
        .filter((part) => part !== null)
        .join(". ")}
      accessibilityHint="Shows where the figure comes from"
      onPress={props.onOpen}
      className="gap-2 px-2 active:opacity-60"
    >
      {heading(estimate)}
      {hero.figures.map((figure, index) => (
        <KinHeroFigure key={figure.id} figure={figure} first={index === 0} />
      ))}
    </Pressable>
  );
}

/** The bank's newest lines with what each was, five at most; All opens the whole list. */
export function KinMoneyRecent(
  props: KinWorkTarget & { readonly onOpenList: (open: KinListOpen) => void },
) {
  const now = new Date(useNowMinuteMs());
  const navigation = useNavigation();
  const { state } = useKinCash(props, true);
  if (state._tag !== "ready") return null;
  const view = kinRecentView(state.value, now);
  if (view === null) return null;
  const { all } = view;
  return (
    <ListSection
      title={view.title}
      {...(all === null
        ? {}
        : {
            trailing: (
              <Button
                tone="text"
                size="compact"
                label={KIN_MONEY_HOME.all}
                accessibilityLabel={`${KIN_MONEY_HOME.all}: ${view.title}`}
                onPress={() => props.onOpenList(all)}
              />
            ),
          })}
    >
      {view.rows.map((row) => (
        <KinMoneyRow
          key={row.key}
          label={row.title}
          line={row.line}
          look={row.look}
          amounts={[row.amount]}
          onPress={() => navigation.navigate("KinWorkItem", { ...props, task: row.key })}
        />
      ))}
    </ListSection>
  );
}

/** Clients owe you, with overdue inside it in red, then You owe; one quiet line with neither. */
export function KinMoneyOwed(props: {
  readonly summary: KinMoneySummary;
  readonly lists: ReadonlyArray<KinListDefinition>;
  readonly invoicesOn: boolean;
  readonly onOpenList: (open: KinListOpen) => void;
}) {
  const rows = kinOwedRows(props.summary, props.lists, props.invoicesOn);
  return (
    <ListSection title={KIN_MONEY_HOME.owed}>
      {rows.length === 0 ? (
        <Plain>{KIN_MONEY_HOME.nothingOwed}</Plain>
      ) : (
        rows.map((row) => {
          const { open } = row;
          return (
            <KinMoneyRow
              key={row.id}
              label={row.title}
              line={row.line}
              late={row.late}
              amounts={row.amounts}
              about={row.about}
              onPress={open === null ? null : () => props.onOpenList(open)}
            />
          );
        })
      )}
    </ListSection>
  );
}

/** Opens what a partner figure is made of: the one entry, or the page that lists them. */
export function useKinOpenPartner(target: KinWorkTarget) {
  const navigation = useNavigation();
  const openPage = useKinOpenMoneyPage(target);
  return (row: Pick<KinPartnerRowView, "keys" | "more">, figure: string) => {
    const [only] = row.keys;
    if (row.keys.length === 1 && row.more === 0 && only !== undefined)
      return navigation.navigate("KinWorkItem", { ...target, task: only as KinRecordKey });
    if (row.keys.length > 0) openPage("entries", figure);
  };
}

/** Who is owed and who holds company money; absent when everyone is even. */
export function KinMoneyPartners(props: KinWorkTarget) {
  const now = new Date(useNowMinuteMs());
  const cash = useKinCash(props, true).state;
  const outlook = useKinOutlook(props, true).state;
  const rates = useKinRates(props);
  const open = useKinOpenPartner(props);
  const rows = cash._tag === "ready" ? kinPartnerRows(cash.value) : [];
  const toName = outlook._tag === "ready" ? kinOutlookView(outlook.value, rates, now) : null;
  const unnamed = toName === null ? 0 : toName.partners.length + toName.unsaid.length;
  if (rows.length + unnamed === 0) return null;
  return (
    <ListSection title={KIN_MONEY_HOME.partners}>
      {rows.map((row) => (
        <KinMoneyRow
          key={row.id}
          label={row.title}
          line={row.line}
          amounts={row.amounts}
          onPress={row.keys.length === 0 ? null : () => open(row, row.figure)}
        />
      ))}
      {toName === null ? null : (
        <KinPartnersToName
          {...props}
          seq={null}
          rates={rates}
          rows={toName.partners}
          unsaid={toName.unsaid}
        />
      )}
    </ListSection>
  );
}

function OpenRow(props: {
  readonly title: string;
  readonly line: string | null;
  readonly onPress: () => void;
}) {
  const grows = useKinTextGrows();
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={[props.title, props.line].filter((part) => part !== null).join(". ")}
      onPress={props.onPress}
      className="min-h-11 flex-row items-center gap-3 bg-grouped-card px-4 py-2.5"
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text
          textRole="body"
          numberOfLines={kinLines(1, grows)}
          className="font-t3-medium text-foreground"
        >
          {props.title}
        </Text>
        {props.line === null ? null : (
          <Text textRole="footnote" className="text-foreground-muted">
            {props.line}
          </Text>
        )}
      </View>
      <Chevron />
    </RowPressable>
  );
}

/** This month, the next 30 days and what to look at: one row each, each opening its page. */
export function KinMoneyFolds(
  props: KinWorkTarget & {
    readonly summary: KinMoneySummary;
    /** Money facts open for this person, counted as the To look at page lists them. */
    readonly facts: number;
  },
) {
  const openPage = useKinOpenMoneyPage(props);
  const outlook = useKinOutlook(props, true).state;
  const month = kinMonthFold(props.summary);
  const look = kinToLookLine(props.summary, props.facts);
  return (
    <ListSection>
      <OpenRow title={month.title} line={month.line} onPress={() => openPage("month")} />
      {outlook._tag === "refused" || outlook._tag === "gone" ? null : (
        <OpenRow
          title={KIN_MONEY_HOME.nextDays}
          line={
            outlook._tag === "ready"
              ? kinNextDaysLine(outlook.value)
              : outlook._tag === "loading"
                ? KIN_MONEY_HOME.loading
                : null
          }
          onPress={() => openPage("outlook")}
        />
      )}
      {look === null ? null : (
        <OpenRow title={KIN_MONEY_HOME.toLook} line={look} onPress={() => openPage("look")} />
      )}
    </ListSection>
  );
}

/** The one quiet entry to everything set once, and the reports. */
export function KinMoneySetupRow(props: KinWorkTarget) {
  const openPage = useKinOpenMoneyPage(props);
  return (
    <ListSection>
      <OpenRow title={KIN_MONEY_HOME.setup} line={null} onPress={() => openPage("setup")} />
    </ListSection>
  );
}
