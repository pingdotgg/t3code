import { KIN_MONEY, kinMoneyView, type KinListOpen } from "@t3tools/client-runtime/kin/kinMoney";
import type { KinWorkLive } from "@t3tools/client-runtime/kin/kinWorkStream";
import { kinNothingShown, kinScopeNote } from "@t3tools/client-runtime/kin/kinViewerScope";
import type { KinRecordKey } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { KIN_GOALS } from "@t3tools/client-runtime/kin/kinAttention";
import { KIN_BUDGETS, KIN_QUOTES } from "@t3tools/client-runtime/kin/kinMoneyAnswers";
import { KIN_RECEIPTS } from "@t3tools/client-runtime/kin/kinInvoices";
import { KIN_MONEY_FORMS } from "@t3tools/client-runtime/kin/kinMoneyForms";
import { KIN_BILLS } from "@t3tools/client-runtime/kin/kinBills";
import { KIN_SUBSCRIPTIONS } from "@t3tools/client-runtime/kin/kinSubscriptions";
import { MessageSquareIcon, PlusIcon, BotIcon } from "lucide-react";
import { KIN_CHIEF_OF_STAFF } from "@t3tools/client-runtime/kin/kinLeadPresentation";
import { useRef, useState, type ReactNode } from "react";

import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { toastManager } from "../components/ui/toast";
import { useKinBillReader } from "./useKinBills";
import { useKinOpenBillsChat } from "./useKinOpenChat";
import { KinCountryFirst } from "./KinCountryFirst";
import { kinClient } from "./kinClient";
import { KinBudgetDialog } from "./KinMoneyAnswers";
import {
  KinMoneyBank,
  KinMoneyLook,
  KinMoneyMonthAndNext,
  KinMoneyMoreRow,
  KinMoneyOwed,
  KinMoneyPartners,
  KinMoneyRecent,
  useKinMoneyFacts,
  type KinOpenMoneyPage,
} from "./KinMoneyHome";
import { KinNewExpenseDialog, KinNewInvoiceDialog } from "./KinMoneyForms";
import { KinNewReceiptDialog } from "./KinReceipts";
import { KinGoalSheet, KinGoals } from "./KinGoals";
import { openKinLeadForm } from "./KinNewLeadButton";
import { useKinGoals } from "./useKinAttention";
import { useKinOwnerLevel, useKinPlaceReach, useKinViewerScope } from "./useKinOwnerLevel";
import { KinWorkNotice, KinWorkSection, KinWorkStaleLine } from "./KinWorkParts";
import {
  kinListsOf,
  useKinAskAgent,
  useKinCountryNeeded,
  useKinMoneySummary,
  useKinRates,
  type KinListsHandle,
} from "./useKinMoney";
import type { KinWorkDirectory, KinWorkTarget } from "./useKinWork";
import { useKinSectionOn, useKinShell } from "./useKinShell";

type MoneyProps = KinWorkTarget & {
  readonly live: KinWorkLive;
  readonly stale: boolean;
  readonly directory: KinWorkDirectory;
  readonly lists: KinListsHandle;
  readonly onOpenList: (open: KinListOpen) => void;
  readonly onOpenKey: (key: KinRecordKey) => void;
  readonly onOpenPage: KinOpenMoneyPage;
  readonly onDates: () => void;
  /** Where the home was scrolled when one of its rows opened a page, taken back once on return. */
  readonly scroll: {
    readonly remember: (top: number | null) => void;
    readonly take: () => number | null;
  };
};

/**
 * Money: the bank's own figure first, then what moved, what is owed either way and the partners,
 * each opening its own page. The host adds everything up; this only lays it out.
 */
export function KinWorkMoney(props: MoneyProps) {
  return (
    <KinCountryFirst environmentId={props.environmentId} waiting={<WaitingMoney {...props} />}>
      <MoneyHome {...props} />
    </KinCountryFirst>
  );
}

/** Money while the country waits: no figures and nothing that records money; Dates and Goals stay. */
function WaitingMoney(props: MoneyProps) {
  const { state } = useKinMoneySummary(props, { enabled: true, use: "screen" });
  const goals = useKinGoals(props, { enabled: true, money: true });
  const upcoming = state._tag === "ready" ? state.value.upcomingTotal : 0;
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-1 px-4">
      {upcoming === 0 ? null : (
        <KinWorkSection
          title={KIN_MONEY.upcoming}
          fold={{ summary: KIN_MONEY.upcomingCount(upcoming), onOpen: props.onDates }}
        >
          {null}
        </KinWorkSection>
      )}
      <KinGoals {...props} goals={goals} />
    </div>
  );
}

/**
 * The home's two columns on a wide window: the bank, what to look at and what moved on the left;
 * owed, partners, the month and More on the right. Narrower, the left stacks over the right, so the
 * order on screen is the order of the page, and the keyboard's, at every width.
 */
function Columns(props: {
  readonly bank: ReactNode;
  readonly look: ReactNode;
  readonly recent: ReactNode;
  readonly owed: ReactNode;
  readonly partners: ReactNode;
  readonly month: ReactNode;
  readonly more: ReactNode;
}) {
  // A part with nothing to show leaves an empty slot; `empty:hidden` keeps it out of the gaps.
  const slot = "empty:hidden";
  return (
    <div className="@container">
      <div className="flex flex-col gap-6 @4xl:flex-row @4xl:items-start @4xl:gap-10">
        <div className="flex min-w-0 flex-col gap-6 @4xl:flex-[3]">
          <div className={slot}>{props.bank}</div>
          <div className={slot}>{props.look}</div>
          <div className={slot}>{props.recent}</div>
        </div>
        <div className="flex min-w-0 flex-col gap-6 @4xl:flex-[2]">
          <div className={slot}>{props.owed}</div>
          <div className={slot}>{props.partners}</div>
          <div className={slot}>{props.month}</div>
          <div className={slot}>{props.more}</div>
        </div>
      </div>
    </div>
  );
}

function MoneyHome(props: MoneyProps) {
  const { state, refresh } = useKinMoneySummary(props, { enabled: true, use: "screen" });
  const agent = useKinAskAgent(props);
  // Invoices and quotes off: what clients owe (invoices) leaves the page.
  const invoicesOn = useKinSectionOn(props.environmentId, "invoices");
  const shell = useKinShell(props.environmentId);
  const canAddLead = useAtomValue(kinClient.leadCreate.permissionAtom(props.environmentId));
  const facts = useKinMoneyFacts(props, props.directory.names);
  const scope = useKinViewerScope(props.environmentId);
  const scopeNote = kinScopeNote("money", scope);
  const scroller = useRef<HTMLDivElement | null>(null);
  if (state._tag === "refused") return <KinWorkNotice {...KIN_MONEY.onlyOwner} />;
  const leaving = () => {
    props.scroll.remember(scroller.current?.scrollTop ?? null);
  };
  const onOpenPage: KinOpenMoneyPage = (page, figure) => {
    leaving();
    props.onOpenPage(page, figure);
  };
  const onOpenList = (open: KinListOpen) => {
    leaving();
    props.onOpenList(open);
  };
  const ready = state._tag === "ready" ? state.value : null;
  const lists = kinListsOf(props.lists);
  const view = ready === null ? null : kinMoneyView(ready, lists, shell);
  const empty = view?.empty === true;
  // Before anything is tracked, one sentence says what Money will show, and the way to start.
  const first =
    !empty || !scope.all ? null : agent !== null ? (
      <Button onClick={() => agent.ask(KIN_MONEY.askMessage)}>
        <MessageSquareIcon />
        {KIN_MONEY.ask}
      </Button>
    ) : canAddLead ? (
      <Button
        onClick={() =>
          openKinLeadForm({
            environmentId: props.environmentId,
            orgId: props.orgId,
            lead: null,
            suggested: KIN_CHIEF_OF_STAFF,
          })
        }
      >
        <BotIcon />
        {KIN_MONEY.createChief}
      </Button>
    ) : null;
  return (
    <div
      ref={(node) => {
        scroller.current = node;
        // Back from a page this home opened lands where it was left.
        const top = node === null ? null : props.scroll.take();
        if (node !== null && top !== null) node.scrollTop = top;
      }}
      data-kin-money-home=""
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-8 scrollbar-gutter-both"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 pt-6 lg:px-8">
        {props.stale || (state._tag === "ready" && state.stale) ? (
          <KinWorkStaleLine
            environmentId={props.environmentId}
            onRetry={refresh}
            readAt={ready === null ? null : Date.parse(ready.asOf)}
          />
        ) : null}
        {scopeNote === null ? null : <p className="text-sm text-muted-foreground">{scopeNote}</p>}
        <Columns
          bank={<KinMoneyBank {...props} onOpen={() => onOpenPage("bank")} />}
          look={
            ready === null || empty ? null : (
              <KinMoneyLook summary={ready} facts={facts} onOpenPage={onOpenPage} />
            )
          }
          recent={<KinMoneyRecent {...props} onOpenList={onOpenList} onOpenKey={props.onOpenKey} />}
          owed={
            empty ? null : (
              <KinMoneyOwed
                summary={ready}
                failed={state._tag === "loading" ? null : refresh}
                lists={lists}
                invoicesOn={invoicesOn}
                onOpenList={onOpenList}
              />
            )
          }
          partners={<KinMoneyPartners {...props} onOpenPage={onOpenPage} />}
          month={
            ready === null || empty ? null : (
              <KinMoneyMonthAndNext {...props} summary={ready} onOpenPage={onOpenPage} />
            )
          }
          more={<KinMoneyMoreRow onOpenPage={onOpenPage} />}
        />
        {empty ? (
          <KinWorkNotice
            {...(kinNothingShown("money", scope) ?? KIN_MONEY.none)}
            {...(first === null ? {} : { action: first })}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * Money's ways in, beside its title: Ask its agent, and Add. While the country waits, only a goal:
 * nothing that records money. Whoever Money refuses gets none.
 */
export function KinMoneyActions(
  props: KinWorkTarget & {
    readonly live: KinWorkLive;
    readonly stale: boolean;
    readonly lists: KinListsHandle;
    /** Where a new invoice or expense opens once saved. */
    readonly onOpenKey: (key: KinRecordKey) => void;
  },
) {
  const { state } = useKinMoneySummary(props, { enabled: true, use: "screen" });
  const agent = useKinAskAgent(props);
  const rates = useKinRates(props);
  const goals = useKinGoals(props, { enabled: true, money: true });
  const needed = useKinCountryNeeded(props);
  const ownerLevel = useKinOwnerLevel(props.environmentId);
  const reach = useKinPlaceReach(props.environmentId);
  const waiting = needed && (ownerLevel || reach?.money === true);
  const canBudget = useAtomValue(kinClient.workSetBudget.permissionAtom(props.environmentId));
  const canReceipt = useAtomValue(kinClient.makeReceipt.permissionAtom(props.environmentId));
  const invoicesOn = useKinSectionOn(props.environmentId, "invoices");
  const canInvoice =
    useAtomValue(kinClient.workNewInvoice.permissionAtom(props.environmentId)) && invoicesOn;
  const canExpense = useAtomValue(kinClient.workNewExpense.permissionAtom(props.environmentId));
  const reader = useKinBillReader(props);
  const openBills = useKinOpenBillsChat();
  // Bills are added in the chat with the agent that reads them.
  const canBills =
    useAtomValue(kinClient.billsAdd.permissionAtom(props.environmentId)) && reader != null;
  const [adding, setAdding] = useState<
    "goal" | "budget" | "receipt" | "invoice" | "expense" | null
  >(null);
  if (!waiting && state._tag !== "ready") return null;
  const addBills = async () => {
    if (reader == null) return;
    const problem = await openBills(props.environmentId, props.orgId, reader.agentId);
    if (problem !== null) toastManager.add({ type: "error", title: problem });
  };
  const records = !waiting;
  const anything =
    goals.canSave ||
    (records &&
      (canBudget || canReceipt || canInvoice || canExpense || canBills || agent !== null));
  const seq = props.stale ? null : props.live.seq;
  return (
    <>
      {!records || agent === null ? null : (
        <Button size="sm" variant="outline" onClick={() => agent.ask("")}>
          <MessageSquareIcon />
          Ask {agent.name}
        </Button>
      )}
      {!anything ? null : (
        <Menu>
          <MenuTrigger render={<Button size="sm" variant="outline" />}>
            <PlusIcon />
            {KIN_MONEY.add}
          </MenuTrigger>
          <MenuPopup align="end">
            {records && canInvoice ? (
              <MenuItem onClick={() => setAdding("invoice")}>
                {KIN_MONEY_FORMS.invoice.add}
              </MenuItem>
            ) : null}
            {records && canExpense ? (
              <MenuItem onClick={() => setAdding("expense")}>
                {KIN_MONEY_FORMS.expense.add}
              </MenuItem>
            ) : null}
            {records && canBills ? (
              <MenuItem onClick={() => void addBills()}>{KIN_BILLS.add}</MenuItem>
            ) : null}
            {goals.canSave ? (
              <MenuItem onClick={() => setAdding("goal")}>{KIN_GOALS.add}</MenuItem>
            ) : null}
            {records && canBudget ? (
              <MenuItem onClick={() => setAdding("budget")}>{KIN_BUDGETS.add}</MenuItem>
            ) : null}
            {records && canReceipt ? (
              <MenuItem onClick={() => setAdding("receipt")}>{KIN_RECEIPTS.newReceipt}</MenuItem>
            ) : null}
            {!records || agent === null ? null : (
              <MenuItem onClick={() => agent.ask(KIN_SUBSCRIPTIONS.addMessage)}>
                {KIN_SUBSCRIPTIONS.add}
              </MenuItem>
            )}
            {!records || agent === null || !invoicesOn ? null : (
              <MenuItem onClick={() => agent.ask(KIN_QUOTES.askMessage)}>
                {KIN_MONEY.newQuote}
              </MenuItem>
            )}
          </MenuPopup>
        </Menu>
      )}
      {adding === "goal" ? (
        <KinGoalSheet
          environmentId={props.environmentId}
          goal={null}
          goals={goals}
          onClose={() => setAdding(null)}
        />
      ) : adding === "budget" ? (
        <KinBudgetDialog
          {...props}
          seq={seq}
          rates={rates}
          expenses={kinListsOf(props.lists).find((one) => one.list === "expenses") ?? null}
          budget={null}
          onClose={() => setAdding(null)}
        />
      ) : adding === "receipt" ? (
        <KinNewReceiptDialog {...props} onClose={() => setAdding(null)} />
      ) : adding === "invoice" ? (
        <KinNewInvoiceDialog {...props} onClose={() => setAdding(null)} />
      ) : adding === "expense" ? (
        <KinNewExpenseDialog {...props} onClose={() => setAdding(null)} />
      ) : null}
    </>
  );
}
