import {
  kinAttention,
  kinNeedsYouBeside,
  kinTasksAttention,
  kinTasksBlock,
  type KinAttentionOpen,
  type KinAttentionRow,
} from "@t3tools/client-runtime/kin/kinAttention";
import { selectKinInboxView } from "@t3tools/client-runtime/kin/kinInboxModel";
import type { KinListOpen } from "@t3tools/client-runtime/kin/kinMoney";
import { kinOpenNeeds } from "@t3tools/client-runtime/kin/kinOpenList";
import { kinDirectory, kinMeIn } from "@t3tools/client-runtime/kin/kinScreenState";
import {
  KIN_WORK_HOME,
  kinNeedsPane,
  kinNeedsYou,
  type KinNeedsYouOpen,
  type KinNeedsYouRow,
} from "@t3tools/client-runtime/kin/kinWorkHome";
import type { KinAskId, KinRecord, KinRecordKey } from "@t3tools/contracts";
import type { KinWorkNames } from "@t3tools/client-runtime/kin/kinWork";
import { useNavigate } from "@tanstack/react-router";
import { BanknoteIcon, CircleAlertIcon, CircleCheckIcon, type LucideIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import {
  KinAttentionHandled,
  KinAttentionItem,
  kinAttentionNames,
  KinAttentionNotListed,
} from "./KinAttention";
import { KinAskDialog } from "./KinWaitingAsk";
import { KinWaitsForFolds } from "./KinWaitsFor";
import { KinWorkSection } from "./KinWorkParts";
import {
  useKinAttention,
  useKinAttentionHandle,
  useKinInboxShown,
  useKinOpen,
} from "./useKinAttention";
import { useKinOwnerLevel } from "./useKinOwnerLevel";
import { useNowMinuteMs } from "./useKinClock";
import { useKinInbox } from "./useKinHost";
import { kinListsOf, useKinLists, useKinMoneySummary } from "./useKinMoney";
import type { KinWorkDirectory, KinWorkTarget } from "./useKinWork";

const ICON: Record<KinNeedsYouRow["kind"], LucideIcon> = {
  task: CircleCheckIcon,
  money: BanknoteIcon,
  waiting: CircleAlertIcon,
};

/** Where a Needs-you row goes: the task over the list, a list, Money, or a chat. */
export interface KinNeedsYouGo {
  readonly onOpenTask: (key: KinRecordKey) => void;
  readonly onOpenList: (open: KinListOpen) => void;
  readonly onOpenMoney: () => void;
}

/**
 * What needs attention and what needs you, read for one screen: the host's open list where it
 * streams one, in its order. Else, as composed here: the attention rows, then your late tasks,
 * what clients owe past due, what an agent waits on you for, and your tasks today. Null while
 * `mine` is (still loading, or not asked for: then nothing is read), or the list is.
 */
function useKinNeedsRows(
  props: KinWorkTarget & { readonly names: KinWorkNames },
  mine: ReadonlyArray<KinRecord> | null,
) {
  const { environmentId, orgId, names } = props;
  const asked = mine !== null;
  const now = new Date(useNowMinuteMs());
  const money = useKinMoneySummary(props, { enabled: asked });
  const lists = useKinLists(props, { enabled: asked });
  const held = useKinInbox();
  const inbox = { ...held, state: useKinInboxShown(held.state, props) };
  const open = useKinOpen(asked ? props : null);
  const [expanded, setExpanded] = useState(false);
  // The first page until See all; then everything, the page standing in until it arrives. With
  // the open list these give only what was handled or set aside, which isn't in it.
  const pagedRead = useKinAttention(props, asked, true);
  const fullRead = useKinAttention(props, asked && expanded);
  const attentionRead = expanded && fullRead !== null ? fullRead : pagedRead;
  const handler = useKinAttentionHandle(props);
  if (mine === null || open === null) return null;
  const attentionNames = kinAttentionNames(names);
  const attention = kinAttention(attentionRead, {
    scope: { type: "all" },
    names: attentionNames,
    now,
  });
  const ready =
    inbox.state._tag === "ready" && inbox.state.environmentId === environmentId
      ? inbox.state
      : null;
  const inboxView = ready === null ? null : selectKinInboxView(ready.inbox.value);
  const before = kinNeedsYou({
    mine,
    // Where the host keeps money from this viewer, nothing owed shows here either.
    money: money.state._tag === "ready" ? money.state.value : null,
    lists: kinListsOf(lists),
    waiting: inboxView === null ? [] : inboxView.waiting.filter((item) => item.orgId === orgId),
    chats: ready?.inbox.value.chats ?? [],
    agentNames: kinDirectory(inbox.host).agentNames,
    names,
    now,
  });
  const listed =
    open === undefined
      ? null
      : kinOpenNeeds(open, {
          owed: before.find((row) => row.id === "money:overdue") ?? null,
          chats: ready?.inbox.value.chats ?? [],
          agentNames: kinDirectory(inbox.host).agentNames,
          names,
          now,
        });
  const listedOpen =
    listed === null
      ? null
      : kinAttention(listed.facts, { scope: { type: "all" }, names: attentionNames, now }).open;
  // Money's own rows live on Money; here they are one row that opens it.
  const split =
    listedOpen === null
      ? kinTasksAttention(attention.open, attentionRead)
      : kinTasksAttention(listedOpen);
  const needs: ReadonlyArray<KinNeedsYouRow> = [
    ...(split.moneyRow === null ? [] : [split.moneyRow]),
    ...(listed === null ? kinNeedsYouBeside(before, attention, attentionRead) : listed.needs),
  ];
  return {
    attention: split.rows,
    needs,
    // What waits on someone else the viewer may see, to look at only: a co-owner's view of the owner's.
    waitsFor: (inboxView?.waitsFor ?? []).flatMap((group) => {
      const items = group.items.filter((item) => item.orgId === orgId);
      return items.length === 0 ? [] : [{ ...group, items }];
    }),
    chats: ready?.inbox.value.chats ?? [],
    inboxDirectory: kinDirectory(inbox.host),
    // Who answers an ask opened here: the viewer, not always the row's person.
    viewerPersonId: kinMeIn(inbox.host, orgId),
    hidden: listed === null ? split.hidden : listed.hidden,
    handled: attention.handled,
    asides: attention.asides,
    notListed: attention.more,
    handler,
    expanded,
    setExpanded,
  };
}

/**
 * The wide window's top with no chat open: what needs you today, your own tasks included. For a
 * teammate that is what is on them.
 */
export function KinNeedsYou(
  props: KinWorkTarget &
    KinNeedsYouGo & {
      readonly directory: KinWorkDirectory;
      /** Your open tasks due by the end of today; null until read. */
      readonly mine: ReadonlyArray<KinRecord> | null;
    },
) {
  const read = useKinNeedsRows({ ...props, names: props.directory.names }, props.mine);
  const pane = kinNeedsPane(useKinOwnerLevel(props.environmentId));
  if (read === null) return null;
  const cut = kinTasksBlock({
    ownerLevel: true,
    onMe: new Set(),
    attention: read.attention,
    needs: read.needs,
    hidden: read.hidden,
    handled: read.handled.length + read.asides.length,
    expanded: read.expanded,
  });
  return (
    <KinNeedsBlock
      {...props}
      {...read}
      attention={cut?.attention ?? []}
      needs={cut?.needs ?? []}
      title={pane.title}
      total={cut?.total ?? 0}
      more={cut?.more ?? false}
      empty={pane.empty}
    />
  );
}

function KinNeedsBlock(
  props: KinWorkTarget &
    KinNeedsYouGo &
    NonNullable<ReturnType<typeof useKinNeedsRows>> & {
      readonly title: string;
      readonly total: number;
      readonly more: boolean;
      /** What an empty block says; null where it never shows empty. */
      readonly empty: string | null;
    },
) {
  const { environmentId, orgId, handler, expanded, setExpanded, total } = props;
  const navigate = useNavigate();
  const [ask, setAsk] = useState<KinAskId | null>(null);
  const rows: ReadonlyArray<KinNeedsYouRow> = props.needs;
  const attentionRows: ReadonlyArray<KinAttentionRow> = props.attention;
  const openAttention = (to: KinAttentionOpen) => {
    if (to.type === "record") props.onOpenTask(to.key);
    else if (to.type === "money") props.onOpenMoney();
  };
  const open = (to: KinNeedsYouOpen) => {
    if (to.type === "task") props.onOpenTask(to.key);
    else if (to.type === "list") props.onOpenList(to.open);
    else if (to.type === "money") props.onOpenMoney();
    else if (to.type === "ask") setAsk(to.askId);
    else
      void navigate({
        to: "/kin/$environmentId/$orgId/$chatId",
        params: { environmentId, orgId, chatId: to.chatId },
        search: to.messageId === null ? {} : { message: to.messageId },
      });
  };
  // The rows come already cut to what shows (`kinTasksBlock`); the money row leads.
  const lead = rows[0]?.id === "attention:money" ? 1 : 0;
  const shownAttention = attentionRows;
  const shown = rows;
  const needRow = (row: (typeof rows)[number]) => {
    const Icon = ICON[row.kind];
    return (
      <li key={row.id}>
        <button
          type="button"
          onClick={() => open(row.open)}
          className="flex w-full items-start gap-3 rounded-md px-2 py-1.5 text-start outline-none ring-ring hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset"
        >
          <Icon
            aria-hidden
            className={cn(
              "mt-0.5 size-4 shrink-0",
              row.late ? "text-destructive-foreground" : "text-muted-foreground",
            )}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-sm text-foreground">{row.title}</span>
            <span
              className={cn(
                "truncate text-xs",
                row.late ? "text-destructive-foreground" : "text-muted-foreground",
              )}
            >
              {row.detail}
            </span>
            {row.asking == null ? null : (
              <span className="text-xs text-muted-foreground">{row.asking}</span>
            )}
          </span>
        </button>
      </li>
    );
  };
  const seeAll = !props.more ? undefined : (
    <Button size="xs" variant="ghost" onClick={() => setExpanded(!expanded)}>
      {expanded ? KIN_WORK_HOME.seeFewer : KIN_WORK_HOME.seeAll(total)}
    </Button>
  );
  return (
    <KinWorkSection title={props.title} action={seeAll}>
      {shown.length === 0 && shownAttention.length === 0 && total === 0 ? (
        props.empty === null ? null : (
          <p className="px-2 text-sm text-muted-foreground">{props.empty}</p>
        )
      ) : (
        <ul className="flex flex-col">
          {shown.slice(0, lead).map(needRow)}
          {shownAttention.map((row) => (
            <KinAttentionItem
              key={row.id}
              environmentId={environmentId}
              orgId={orgId}
              row={row}
              handler={handler}
              onOpen={openAttention}
            />
          ))}
          {shown.slice(lead).map(needRow)}
        </ul>
      )}
      {total === 0 ? null : (
        <KinAttentionNotListed lines={props.notListed} onOpen={openAttention} />
      )}
      <KinWaitsForFolds
        groups={props.waitsFor}
        chats={props.chats}
        directory={props.inboxDirectory}
      />
      {ask === null ? null : (
        <KinAskDialog
          askId={ask}
          environmentId={environmentId}
          orgId={orgId}
          viewerPersonId={props.viewerPersonId}
          label={
            rows.find((row) => row.open.type === "ask" && row.open.askId === ask)?.detail ?? ""
          }
          open
          onOpenChange={(open) => {
            if (!open) setAsk(null);
          }}
        />
      )}
      <KinAttentionHandled rows={props.handled} asides={props.asides} handler={handler} />
      {handler.problem === null ? null : (
        <p role="alert" className="px-2 text-xs text-destructive-foreground">
          {handler.problem}
        </p>
      )}
    </KinWorkSection>
  );
}
