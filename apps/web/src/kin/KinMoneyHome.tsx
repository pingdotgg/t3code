import { useAtomValue } from "@effect/atom-react";
import { kinAttention } from "@t3tools/client-runtime/kin/kinAttention";
import { kinHostLink } from "@t3tools/client-runtime/kin/kinHost";
import { KIN_RETRY } from "@t3tools/client-runtime/kin/kinAnswers";
import { KIN_BANK } from "@t3tools/client-runtime/kin/kinLists";
import { KIN_MONEY, type KinListOpen } from "@t3tools/client-runtime/kin/kinMoney";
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
} from "@t3tools/client-runtime/kin/kinMoneyHome";
import { kinWorkReadUnreachable } from "@t3tools/client-runtime/kin/kinWorkForms";
import type { KinListDefinition, KinMoneySummary, KinRecordKey } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/skeleton";
import { cn } from "../lib/utils";
import { kinAttentionNames } from "./KinAttention";
import { kinClient } from "./kinClient";
import { KinPartnersToName } from "./KinMoneyAnswers";
import type { KinMoneyPageName } from "./kinPlaces";
import { openKinSettings } from "./kinSettingsAddress";
import { useKinAttention } from "./useKinAttention";
import { useNowMinuteMs } from "./useKinClock";
import { useKinHostAt } from "./useKinHost";
import { useKinAskAgent, useKinRates } from "./useKinMoney";
import { useKinCash, useKinOutlook } from "./useKinMoneyAnswers";
import type { KinWorkDirectory, KinWorkTarget } from "./useKinWork";

/** Opens one of Money's pages; `figure` names a partner's for `entries`. */
export type KinOpenMoneyPage = (page: KinMoneyPageName, figure?: string) => void;

const OPENS =
  "outline-none ring-ring hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset";

/** A heading over grouped rows, with an optional action beside it. */
export function KinMoneyGroup(props: {
  readonly title?: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2" aria-label={props.title}>
      {props.title === undefined && props.action === undefined ? null : (
        <div className="flex min-h-6 items-center justify-between gap-2 px-1">
          {props.title === undefined ? null : (
            <h2 className="text-xs font-medium text-muted-foreground">{props.title}</h2>
          )}
          {props.action}
        </div>
      )}
      <ul className="flex flex-col divide-y divide-border/60 overflow-hidden rounded-lg border border-border/60 bg-card">
        {props.children}
      </ul>
    </section>
  );
}

/** Spaces that never break, so "₹1,07,200 overdue" moves to the next line whole. */
const unbroken = (text: string) => text.replaceAll(" ", " ");

/**
 * A row with its name and line on the left and its exact amounts on the right. The amounts never
 * shrink; the name takes the squeeze, and the line wraps so a status word is never cut.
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
  readonly onOpen?: (() => void) | null;
}) {
  const onOpen = props.onOpen ?? null;
  const amounts = props.amounts ?? [];
  const line = props.line ?? null;
  const late = props.late ?? null;
  const body = (
    <>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="line-clamp-2 text-sm break-words text-foreground">{props.label}</span>
        {line === null && late === null ? null : (
          <span
            className={cn(
              "text-xs text-pretty",
              props.look ? "font-medium text-warning-foreground" : "text-muted-foreground",
            )}
          >
            {line}
            {late === null ? null : (
              <span className="text-destructive-foreground">
                {line === null ? unbroken(late) : ` · ${unbroken(late)}`}
              </span>
            )}
          </span>
        )}
      </span>
      {amounts.length === 0 && props.about == null ? null : (
        <span className="flex shrink-0 flex-col items-end text-sm text-foreground tabular-nums">
          {amounts.map((amount) => (
            <span key={amount}>{amount}</span>
          ))}
          {props.about == null ? null : (
            <span className="text-xs text-muted-foreground">{props.about}</span>
          )}
        </span>
      )}
      {onOpen === null ? null : (
        <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      )}
    </>
  );
  const shape = "flex min-h-12 w-full items-center gap-3 px-3 py-2 text-start";
  return (
    <li>
      {onOpen === null ? (
        <div className={shape}>{body}</div>
      ) : (
        <button type="button" onClick={onOpen} className={cn(shape, OPENS)}>
          {body}
        </button>
      )}
    </li>
  );
}

function PlainRow(props: { readonly children: string }) {
  return <li className="px-3 py-3 text-sm text-muted-foreground">{props.children}</li>;
}

function LoadingRow(props: { readonly label: string }) {
  return (
    <li role="status" aria-label={props.label} className="flex flex-col gap-2 px-3 py-3">
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-3 w-1/2" />
    </li>
  );
}

function FailedRow(props: { readonly text: string; readonly onRetry: () => void }) {
  return (
    <li className="flex items-center justify-between gap-2 px-3 py-2 text-sm text-muted-foreground">
      <span>{props.text}.</span>
      <Button size="xs" variant="ghost" onClick={props.onRetry}>
        {KIN_RETRY}
      </Button>
    </li>
  );
}

/** One currency's figure: the bank's own, or a labelled estimate, with where it came from. */
export function KinHeroFigure(props: {
  readonly figure: KinBankFigureView;
  readonly first: boolean;
}) {
  const { figure } = props;
  return (
    <span className="flex flex-col gap-0.5">
      {figure.amount === null ? null : (
        <span
          className={cn(
            "font-semibold tracking-tight text-foreground tabular-nums break-words",
            props.first && figure.large ? "text-4xl" : props.first ? "text-2xl" : "text-xl",
          )}
        >
          {figure.amount}
        </span>
      )}
      <span
        className={cn(
          "text-sm text-pretty",
          figure.basis === "withheld" ? "text-warning-foreground" : "text-muted-foreground",
        )}
      >
        {figure.source}
      </span>
      {figure.since === null ? null : (
        <span className="text-sm text-pretty text-muted-foreground">{figure.since}</span>
      )}
    </span>
  );
}

function BankHeading(props: { readonly estimate: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <span className="text-sm text-muted-foreground">{KIN_MONEY_HOME.bank}</span>
      {props.estimate ? (
        <Badge size="sm" variant="warning">
          {KIN_MONEY_HOME.estimate}
        </Badge>
      ) : null}
    </span>
  );
}

/**
 * In the bank: the bank's own figure first, never with Kin's records added in. A click opens what
 * it is made of. Absent for whoever can't read the bank, as before.
 */
export function KinMoneyBank(props: KinWorkTarget & { readonly onOpen: () => void }) {
  const router = useRouter();
  const now = new Date(useNowMinuteMs());
  const { state, refresh } = useKinCash(props, true);
  const rates = useKinRates(props);
  const agent = useKinAskAgent(props, "money");
  const canAlerts = useAtomValue(kinClient.bankSendersAdd.permissionAtom(props.environmentId));
  const link = kinHostLink(useKinHostAt(props.environmentId));
  if (state._tag === "refused" || state._tag === "gone") return null;
  if (kinWorkReadUnreachable(state, link)) return null;
  if (state._tag !== "ready")
    return (
      <section aria-label={KIN_MONEY_HOME.bank} className="flex flex-col gap-2">
        <BankHeading estimate={false} />
        {state._tag === "loading" ? (
          <div role="status" aria-label={KIN_MONEY_HOME.loading} className="flex flex-col gap-2">
            <Skeleton className="h-9 w-64" />
            <Skeleton className="h-4 w-80 max-w-full" />
          </div>
        ) : (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <span>{KIN_MONEY_HOME.loadFailed}.</span>
            <Button size="xs" variant="ghost" onClick={refresh}>
              {KIN_RETRY}
            </Button>
          </div>
        )}
      </section>
    );
  const hero = kinBankHero(state.value, now, rates?.home ?? null);
  if (hero.state === "notRead") {
    const alerts = canAlerts
      ? () => openKinSettings(router.history, "connections", undefined, "kin-bank-senders")
      : null;
    const statement = agent === null ? null : () => agent.ask(KIN_BANK.uploadMessage);
    return (
      <section aria-label={KIN_MONEY_HOME.bank} className="flex flex-col items-start gap-3">
        <span className="flex flex-col gap-0.5">
          <BankHeading estimate={false} />
          <span className="text-2xl font-semibold tracking-tight text-muted-foreground">
            {KIN_MONEY_HOME.notRead}
          </span>
          <span className="text-sm text-pretty text-muted-foreground">
            {KIN_MONEY_HOME.notReadDetail}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-2">
          {alerts === null ? null : <Button onClick={alerts}>{KIN_MONEY_HOME.turnOnAlerts}</Button>}
          {statement === null ? null : (
            <Button variant={alerts === null ? "default" : "ghost"} onClick={statement}>
              {alerts === null ? KIN_BANK.upload : KIN_MONEY_HOME.sendStatement}
            </Button>
          )}
        </span>
      </section>
    );
  }
  const estimate = hero.figures.some((one) => one.basis === "estimate");
  return (
    <section aria-label={KIN_MONEY_HOME.bank}>
      <button
        type="button"
        aria-label={[
          KIN_MONEY_HOME.bank,
          estimate ? KIN_MONEY_HOME.estimate : null,
          ...hero.figures.flatMap((one) => [one.amount, one.source, one.since]),
        ]
          .filter((part) => part !== null)
          .join(". ")}
        onClick={props.onOpen}
        className={cn(
          "-mx-2 flex w-[calc(100%+1rem)] flex-col gap-2 rounded-lg p-2 text-start",
          OPENS,
        )}
      >
        <BankHeading estimate={estimate} />
        {hero.figures.map((figure, index) => (
          <KinHeroFigure key={figure.id} figure={figure} first={index === 0} />
        ))}
      </button>
    </section>
  );
}

/** The bank's newest lines with what each was, five at most; All opens the whole list. */
export function KinMoneyRecent(
  props: KinWorkTarget & {
    readonly onOpenList: (open: KinListOpen) => void;
    readonly onOpenKey: (key: KinRecordKey) => void;
  },
) {
  const now = new Date(useNowMinuteMs());
  const { state } = useKinCash(props, true);
  if (state._tag !== "ready") return null;
  const view = kinRecentView(state.value, now);
  if (view === null) return null;
  const { all } = view;
  return (
    <KinMoneyGroup
      title={view.title}
      action={
        all === null ? undefined : (
          <Button
            size="xs"
            variant="ghost"
            aria-label={`${KIN_MONEY_HOME.all}: ${view.title}`}
            onClick={() => props.onOpenList(all)}
          >
            {KIN_MONEY_HOME.all}
          </Button>
        )
      }
    >
      {view.rows.map((row) => (
        <KinMoneyRow
          key={row.key}
          label={row.title}
          line={row.line}
          look={row.look}
          amounts={[row.amount]}
          onOpen={() => props.onOpenKey(row.key)}
        />
      ))}
    </KinMoneyGroup>
  );
}

/** Clients owe you, with overdue inside it in red, then You owe; one quiet line with neither. */
export function KinMoneyOwed(props: {
  readonly summary: KinMoneySummary | null;
  readonly failed?: (() => void) | null;
  readonly lists: ReadonlyArray<KinListDefinition>;
  readonly invoicesOn: boolean;
  readonly onOpenList: (open: KinListOpen) => void;
}) {
  const { summary } = props;
  const rows = summary === null ? [] : kinOwedRows(summary, props.lists, props.invoicesOn);
  const failed = props.failed ?? null;
  return (
    <KinMoneyGroup title={KIN_MONEY_HOME.owed}>
      {summary === null ? (
        failed === null ? (
          <LoadingRow label={KIN_MONEY_HOME.loading} />
        ) : (
          <FailedRow text={KIN_MONEY.loadFailed} onRetry={failed} />
        )
      ) : rows.length === 0 ? (
        <PlainRow>{KIN_MONEY_HOME.nothingOwed}</PlainRow>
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
              onOpen={open === null ? null : () => props.onOpenList(open)}
            />
          );
        })
      )}
    </KinMoneyGroup>
  );
}

/** Who is owed and who holds company money; absent when everyone is even. */
export function KinMoneyPartners(props: KinWorkTarget & { readonly onOpenPage: KinOpenMoneyPage }) {
  const now = new Date(useNowMinuteMs());
  const cash = useKinCash(props, true).state;
  const outlook = useKinOutlook(props, true).state;
  const rates = useKinRates(props);
  const rows = cash._tag === "ready" ? kinPartnerRows(cash.value) : [];
  const toName = outlook._tag === "ready" ? kinOutlookView(outlook.value, rates, now) : null;
  const unnamed = toName === null ? 0 : toName.partners.length + toName.unsaid.length;
  if (rows.length + unnamed === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {rows.length === 0 ? (
        <h2 className="px-1 text-xs font-medium text-muted-foreground">
          {KIN_MONEY_HOME.partners}
        </h2>
      ) : (
        <KinMoneyGroup title={KIN_MONEY_HOME.partners}>
          {rows.map((row) => (
            <KinMoneyRow
              key={row.id}
              label={row.title}
              line={row.line}
              amounts={row.amounts}
              // The figure's own id, never its label: an address carries no person's name.
              onOpen={() => props.onOpenPage("entries", row.id)}
            />
          ))}
        </KinMoneyGroup>
      )}
      {toName === null ? null : (
        <KinPartnersToName
          {...props}
          seq={null}
          rates={rates}
          rows={toName.partners}
          unsaid={toName.unsaid}
        />
      )}
    </div>
  );
}

/** Money facts open for this person, counted as the To look at page lists them. */
export function useKinMoneyFacts(target: KinWorkTarget, names: KinWorkDirectory["names"]) {
  const read = useKinAttention(target, true, false, { type: "money" });
  const now = new Date(useNowMinuteMs());
  return kinAttention(read, { scope: { type: "money" }, names: kinAttentionNames(names), now }).open
    .length;
}

/** To look at: one row, only when there is something; it opens its page. */
export function KinMoneyLook(props: {
  readonly summary: KinMoneySummary;
  readonly facts: number;
  readonly onOpenPage: KinOpenMoneyPage;
}) {
  const look = kinToLookLine(props.summary, props.facts);
  if (look === null) return null;
  return (
    <KinMoneyGroup>
      <KinMoneyRow
        label={KIN_MONEY_HOME.toLook}
        line={look}
        onOpen={() => props.onOpenPage("look")}
      />
    </KinMoneyGroup>
  );
}

/** This month and the next 30 days: one row each, each opening its page. */
export function KinMoneyMonthAndNext(
  props: KinWorkTarget & {
    readonly summary: KinMoneySummary;
    readonly onOpenPage: KinOpenMoneyPage;
  },
) {
  const outlook = useKinOutlook(props, true).state;
  const month = kinMonthFold(props.summary);
  return (
    <KinMoneyGroup title={KIN_MONEY_HOME.monthAndNext}>
      <KinMoneyRow label={month.title} line={month.line} onOpen={() => props.onOpenPage("month")} />
      {outlook._tag === "refused" || outlook._tag === "gone" ? null : (
        <KinMoneyRow
          label={KIN_MONEY_HOME.nextDays}
          line={
            outlook._tag === "ready"
              ? kinNextDaysLine(outlook.value)
              : outlook._tag === "loading"
                ? KIN_MONEY_HOME.loading
                : null
          }
          onOpen={() => props.onOpenPage("outlook")}
        />
      )}
    </KinMoneyGroup>
  );
}

/** The one quiet entry to everything set once, and the reports. */
export function KinMoneyMoreRow(props: { readonly onOpenPage: KinOpenMoneyPage }) {
  return (
    <KinMoneyGroup>
      <KinMoneyRow
        label={KIN_MONEY_HOME.moreTitle}
        line={KIN_MONEY_HOME.setup}
        onOpen={() => props.onOpenPage("more")}
      />
    </KinMoneyGroup>
  );
}
