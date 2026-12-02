import { KIN_JOINED } from "@t3tools/client-runtime/kin/kinJoin";
import { KIN_MONEY } from "@t3tools/client-runtime/kin/kinMoney";
import { KIN_PEOPLE_CHAT } from "@t3tools/client-runtime/kin/kinPeopleChat";
import { LegendList } from "@legendapp/list/react-native";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { kinAgentAvatar } from "@t3tools/client-runtime/kin/kinScreenState";
import type { KinNewChatAgent } from "@t3tools/client-runtime/kin/kinPeopleChat";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  EnvironmentId,
  KIN_CHATS_SETTLE_AFTER_DEFAULT_HOURS,
  type KinAgentId,
  type KinChatId,
  type KinChatsSettleAfterHours,
  type KinLeadsListResult,
  type KinOrgId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState, type ReactElement, type ReactNode } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarProps } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useAppActive } from "../../lib/appState";
import { KIN_ONLY } from "../../lib/kinOnly";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadListV2SettledShelfHeader } from "../threads/thread-list-v2-items";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { KinMemoryEntry } from "./KinMemoryScreen";
import { KinTeamEntry } from "./KinTeamScreen";
import { KinOutOfDockEntries, KinWorkEntry } from "./KinWorkScreen";
import { kinPlacesOutOfDock } from "@t3tools/client-runtime/kin/kinShell";
import { kinPlacesAtom } from "./state/kinChatOnly";
import { useKinShell } from "./state/useKinShell";
import { KinAvatar } from "./components/KinAvatar";
import { KinChatRow, KinChatRowSkeletons } from "./components/KinChatRow";
import { KinInboxNotice, KinScreenState } from "./components/KinScreenState";
import { KinWaitingBanner } from "./components/KinWaitingBanner";
import { selectKinInboxView } from "@t3tools/client-runtime/kin/kinInboxModel";
import {
  kinChatListAgents,
  kinChatListFold,
  kinChatListRowLabel,
  kinChatListRows,
  kinChatsKeptUp,
  kinChatsSettleAfterHours,
  kinRoomLine,
  KIN_CHATS_PIN,
  type KinChatListRow,
  KIN_CHATS_AGENTS_TITLE,
  KIN_CHATS_EMPTY,
  KIN_CHATS_INTRO,
} from "@t3tools/client-runtime/kin/kinChatListRows";
import { kinNowMs } from "@t3tools/client-runtime/kin/kinNow";
import {
  formatKinTime,
  kinDirectory,
  kinWaitingBannerView,
  type KinChatRowView,
  type KinDirectory,
  type KinInboxScreenState,
} from "@t3tools/client-runtime/kin/kinScreenState";
import { kinClient } from "./state/kinClient";
import { kinWaiting } from "./state/kinWaiting";
import { useKinWaitingCount } from "@t3tools/client-runtime/kin/react/kinWaitingHooks";
import {
  dismissKinIntroAtom,
  kinIntroDismissedAtom,
  kinIntroPersonKey,
} from "./state/kinIntroDismissed";
import { kinChatsSettledOpenAtom, setKinChatsSettledOpenAtom } from "./state/kinChatsSettledOpen";
import { kinJoinedNameAtom } from "./state/kinJoin";
import { useKinOpenAgentChat } from "./state/useKinOpenChat";
import { useKinInboxShown } from "./state/useKinAttention";
import { useKinInboxAt } from "./state/useKinInbox";
import { useKinHost, useKinHostAt } from "./state/useKinHost";
import type { KinHost } from "@t3tools/client-runtime/kin/kinHost";
import { useKinProfiles } from "./state/useKinProfiles";
import { kinTabFoot, useKinTab } from "./components/KinTab";

const NO_ENVIRONMENT = EnvironmentId.make("kin:none");

type LeadsResult = AsyncResult.AsyncResult<KinLeadsListResult, unknown> | null;
const noLeadsAtom: Atom.Atom<LeadsResult> = Atom.make<LeadsResult>(null);

/** The Kin list as a page over coding threads: opening and leaving it is the switch between them. */
export function KinChatsScreen() {
  const navigation = useNavigation();
  return <KinChatsList onBack={() => navigation.goBack()} />;
}

export function KinCompanyChatsScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly orgId: KinOrgId }>) {
  const navigation = useNavigation();
  const host = useKinHostAt(route.params.environmentId);
  return (
    <KinChatsForHost
      host={host._tag === "unpaired" ? { _tag: "none" } : host}
      company={route.params.orgId}
      onBack={() => navigation.goBack()}
    />
  );
}

type KinChatsListProps = Pick<AppBarProps, "onBack" | "actions"> & {
  readonly empty?: { readonly title: string; readonly detail: string };
  readonly bottomClearance?: number;
};

/** The chat list under its own bar: a page over coding threads, or the first tab of the Kin home. */
export function KinChatsList(props: KinChatsListProps) {
  return <KinChatsForHost {...props} host={useKinHost()} />;
}

function KinChatsForHost({
  host,
  company,
  empty,
  bottomClearance = 0,
  ...bar
}: KinChatsListProps & { readonly host: KinHost; readonly company?: KinOrgId }) {
  const navigation = useNavigation();
  const probe = host._tag === "host" ? host.probe : null;
  const identity =
    probe?._tag !== "ready"
      ? undefined
      : company === undefined
        ? probe.orgs.me[0]
        : probe.orgs.me.find((one) => one.orgId === company);
  const orgId = identity?.orgId ?? null;
  const myPersonId = identity?.personId ?? null;
  const { state: inbox, retry } = useKinInboxAt(host);
  const visible: KinInboxScreenState =
    company === undefined || inbox._tag !== "ready"
      ? inbox
      : orgId === null
        ? { _tag: "noIdentity" }
        : {
            ...inbox,
            inbox: {
              ...inbox.inbox,
              value: {
                chats: inbox.inbox.value.chats.filter((chat) => chat.orgId === company),
                waiting: inbox.inbox.value.waiting.filter((item) => item.orgId === company),
              },
            },
          };
  const state = useKinInboxShown(
    visible,
    host._tag === "host" && orgId !== null ? { environmentId: host.environmentId, orgId } : null,
  );
  const { held: profiles } = useKinProfiles(
    host._tag === "host" ? host.environmentId : null,
    orgId,
  );
  const myProfile = profiles?.profiles.find((profile) => profile.personId === myPersonId) ?? null;
  const settleAfterHours = kinChatsSettleAfterHours(myProfile);
  const newLeadAt =
    state._tag === "ready" && orgId !== null ? { environmentId: state.environmentId, orgId } : null;
  const canAddLead = useAtomValue(
    kinClient.leadCreate.permissionAtom(newLeadAt?.environmentId ?? NO_ENVIRONMENT),
  );
  // Who may message whom is the host's rule; it lists them, and a failed read lists none.
  const leadsResult = useAtomValue(
    newLeadAt === null
      ? noLeadsAtom
      : kinClient.leads({
          environmentId: newLeadAt.environmentId,
          input: { orgId: newLeadAt.orgId },
        }),
  );
  const leads = leadsResult === null ? null : Option.getOrNull(AsyncResult.value(leadsResult));
  const agents =
    state._tag === "ready" && leads !== null
      ? kinChatListAgents(state.inbox.value.chats, leads, kinDirectory(host).me)
      : [];
  const openAgentChat = useKinOpenAgentChat();
  const docked = useKinTab() !== null;
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      {newLeadAt === null ? (
        <AppBar title="Avalon Flow" {...bar} />
      ) : (
        <KinChatsBar environmentId={newLeadAt.environmentId} orgId={newLeadAt.orgId} bar={bar} />
      )}
      <ScreenContent surface="screen">
        <KinChatsView
          state={state}
          directory={kinDirectory(host)}
          onRetry={retry}
          bottomClearance={bottomClearance}
          {...(empty === undefined ? {} : { empty })}
          mainAgentId={leads?.teamAgentId ?? null}
          settleAfterHours={settleAfterHours}
          agents={agents}
          onOpenAgent={(agentId) => {
            if (newLeadAt === null) return;
            void openAgentChat(newLeadAt.environmentId, newLeadAt.orgId, agentId).then(
              (problem) => {
                if (problem !== null) Dialog.alert(problem);
              },
            );
          }}
          memory={
            <>
              {state._tag === "ready" && orgId !== null && myPersonId !== null ? (
                <KinJoinedName
                  environmentId={state.environmentId}
                  orgId={orgId}
                  personId={myPersonId}
                />
              ) : null}
              {state._tag === "ready" && myPersonId !== null ? (
                <KinWhatKinIs environmentId={state.environmentId} personId={myPersonId} />
              ) : null}
              {newLeadAt === null || !docked ? null : (
                <KinOutOfDock environmentId={newLeadAt.environmentId} orgId={newLeadAt.orgId} />
              )}
              {
                // Where Kin is the whole app, or a dock is drawn under the list, these are
                // Settings pages and tabs, and the list is chats.
                newLeadAt === null || KIN_ONLY || docked ? null : (
                  <>
                    <KinWorkEntry environmentId={newLeadAt.environmentId} orgId={newLeadAt.orgId} />
                    <KinMemoryEntry
                      environmentId={newLeadAt.environmentId}
                      orgId={newLeadAt.orgId}
                    />
                    <KinTeamEntry environmentId={newLeadAt.environmentId} orgId={newLeadAt.orgId} />
                  </>
                )
              }
            </>
          }
          {...(newLeadAt === null || !canAddLead
            ? {}
            : {
                onCreateFirstAgent: () =>
                  navigation.navigate("KinLeadForm", { ...newLeadAt, suggest: "chief" }),
              })}
          onOpenWaiting={() => navigation.navigate("KinWaiting")}
          onOpenChat={(chatId) => {
            if (state._tag !== "ready") return;
            const chat = state.inbox.value.chats.find((held) => held.chatId === chatId);
            if (chat === undefined) return;
            navigation.navigate("KinChat", {
              environmentId: state.environmentId,
              orgId: chat.orgId,
              chatId,
            });
          }}
        />
      </ScreenContent>
    </View>
  );
}

/** Rows for this person's places the company took out of the phone's dock. */
function KinOutOfDock(props: { readonly environmentId: EnvironmentId; readonly orgId: KinOrgId }) {
  const places = useAtomValue(kinPlacesAtom(props));
  const shell = useKinShell(props.environmentId);
  if (!places.answered) return null;
  const out = kinPlacesOutOfDock(places.destinations, shell);
  return out.length === 0 ? null : <KinOutOfDockEntries {...props} places={out} />;
}

/** Right after joining: the name the team gave this person, to keep or change. */
function KinJoinedName(props: {
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly personId: string;
}) {
  const navigation = useNavigation();
  // Only on the computer just joined: elsewhere this person may go by another name.
  const joined = useAtomValue(kinJoinedNameAtom) === props.environmentId;
  const setJoined = useAtomSet(kinJoinedNameAtom);
  const { held } = useKinProfiles(joined ? props.environmentId : null, props.orgId);
  const mine = held?.profiles.find((profile) => profile.personId === props.personId) ?? null;
  if (!joined || mine === null) return null;
  return (
    <View className="px-4 pb-2 pt-2">
      <Notice
        icon="person.crop.circle"
        message={KIN_JOINED.banner(mine.displayName)}
        dismissLabel={KIN_JOINED.keep}
        onDismiss={() => setJoined(null)}
        action={{
          label: KIN_JOINED.change,
          onPress: () => {
            setJoined(null);
            navigation.navigate("KinProfileEdit", {
              environmentId: props.environmentId,
              orgId: props.orgId,
              personId: mine.personId,
            });
          },
        }}
      />
    </View>
  );
}

/** One line saying what Kin is, on the first Chats screen, until this person dismisses it here. */
function KinWhatKinIs(props: { readonly environmentId: EnvironmentId; readonly personId: string }) {
  const person = kinIntroPersonKey(props.environmentId, props.personId);
  const dismissed = useAtomValue(kinIntroDismissedAtom);
  const dismiss = useAtomSet(dismissKinIntroAtom);
  const [gone, setGone] = useState(false);
  // Right after joining, the joined banner is the one banner; this line waits until it goes.
  const joinedHere = useAtomValue(kinJoinedNameAtom) === props.environmentId;
  // Hidden until the saved answer loads, so a dismissed line never flashes back.
  if (joinedHere || gone || !AsyncResult.isSuccess(dismissed) || dismissed.value.has(person))
    return null;
  return (
    <View className="px-4 pb-2 pt-2">
      <Notice
        icon="info.circle"
        message={KIN_CHATS_INTRO.line}
        dismissLabel={KIN_CHATS_INTRO.dismiss}
        onDismiss={() => {
          setGone(true);
          dismiss(person);
        }}
      />
    </View>
  );
}

/** The list's bar with its "+": a chat with a teammate for everyone; a group or lead by grant. */
function KinChatsBar(props: {
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly bar: Pick<AppBarProps, "onBack" | "actions">;
}) {
  const navigation = useNavigation();
  const canAddLead = useAtomValue(kinClient.leadCreate.permissionAtom(props.environmentId));
  const canAddGroup = useAtomValue(kinClient.groupCreate.permissionAtom(props.environmentId));
  const canAddTeammate = useAtomValue(kinClient.inviteCreate.permissionAtom(props.environmentId));
  const target = { environmentId: props.environmentId, orgId: props.orgId };
  return (
    <AppBar
      title="Avalon Flow"
      {...props.bar}
      menus={[
        {
          title: "New",
          icon: "plus",
          items: [
            {
              id: "person",
              title: KIN_PEOPLE_CHAT.newChat,
              icon: "bubble.left",
              onPress: () => navigation.navigate("KinPeoplePick", target),
            },
            ...(canAddGroup
              ? [
                  {
                    id: "group",
                    title: "New group",
                    icon: "person.2",
                    onPress: () => navigation.navigate("KinGroupForm", target),
                  },
                ]
              : []),
            ...(canAddLead
              ? [
                  {
                    id: "lead",
                    title: "New agent",
                    icon: "robot",
                    onPress: () => navigation.navigate("KinLeadForm", target),
                  },
                ]
              : []),
            ...(canAddTeammate
              ? [
                  {
                    id: "teammate",
                    title: "Add teammate",
                    icon: "person.badge.plus",
                    onPress: () => navigation.navigate("KinInvite", target),
                  },
                ]
              : []),
          ],
        },
      ]}
    />
  );
}

/** The chat list for one inbox state. Also rendered from fixtures in the component catalog. */
export function KinChatsView(props: {
  readonly state: KinInboxScreenState;
  readonly directory: KinDirectory;
  readonly onRetry: () => void;
  /** The owner's way in to what the leads remember, above the chats. */
  readonly memory?: ReactNode;
  /** What an empty list says, for a viewer who can't start chats with agents. */
  readonly empty?: { readonly title: string; readonly detail: string };
  /** Room under the last row for a tab dock drawn over the list. */
  readonly bottomClearance?: number;
  readonly onOpenWaiting: () => void;
  readonly onOpenChat: (chatId: KinChatRowView["chatId"]) => void;
  /** A company with no chats yet starts here: its first agent, the Chief of staff suggested. */
  readonly onCreateFirstAgent?: () => void;
  /** Agents the viewer may message and has no chat with yet, under the chats. */
  readonly agents?: ReadonlyArray<KinNewChatAgent>;
  readonly onOpenAgent?: (agentId: KinAgentId) => void;
  /** The host's team agent, whose chat stays on top; null when off or not read yet. */
  readonly mainAgentId?: KinAgentId | null;
  /** Hours after a chat's newest message before a read chat settles; defaults to 12. */
  readonly settleAfterHours?: KinChatsSettleAfterHours;
}) {
  const { state, onOpenChat } = props;
  const inbox = state._tag === "ready" ? state.inbox.value : null;
  const view = inbox === null ? null : selectKinInboxView(inbox);
  const banner =
    view === null ? null : kinWaitingBannerView(view.waiting, view.waitsFor, inbox?.chats);
  const agents =
    props.agents === undefined ||
    props.agents.length === 0 ||
    props.onOpenAgent === undefined ? null : (
      <KinAgentsToMessage agents={props.agents} onOpen={props.onOpenAgent} />
    );
  if (state._tag !== "ready" || view === null || view.rows.length === 0) {
    return (
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          padding: 16,
          paddingBottom: kinTabFoot(props.bottomClearance ?? 0),
          gap: 12,
        }}
      >
        <KinScreenState state={state} onRetry={props.onRetry} loading={<KinChatRowSkeletons />}>
          {() => (
            <>
              {banner === null ? null : (
                <View className="-mx-4">
                  <KinWaitingBanner view={banner} onPress={props.onOpenWaiting} />
                </View>
              )}
              {props.memory == null ? null : <View className="-mx-4">{props.memory}</View>}
              {props.onCreateFirstAgent === undefined ? (
                <EmptyState
                  title={props.empty?.title ?? KIN_CHATS_EMPTY.title}
                  detail={props.empty?.detail ?? KIN_CHATS_EMPTY.none}
                />
              ) : (
                <EmptyState
                  title={KIN_CHATS_EMPTY.firstAgent}
                  detail={KIN_CHATS_EMPTY.chiefPitch}
                  action={
                    <Button
                      tone="primary"
                      label={KIN_MONEY.createChief}
                      onPress={props.onCreateFirstAgent}
                    />
                  }
                />
              )}
              {agents === null ? null : <View className="-mx-4">{agents}</View>}
            </>
          )}
        </KinScreenState>
      </ScreenScrollView>
    );
  }
  return (
    <KinChatsFoldedList
      state={state}
      rows={kinChatListRows(view, props.directory)}
      directory={props.directory}
      mainAgentId={props.mainAgentId ?? null}
      settleAfterHours={props.settleAfterHours ?? KIN_CHATS_SETTLE_AFTER_DEFAULT_HOURS}
      bottomClearance={props.bottomClearance ?? 0}
      banner={banner}
      memory={props.memory}
      agents={agents}
      onOpenWaiting={props.onOpenWaiting}
      onOpenChat={onOpenChat}
    />
  );
}

type KinChatsItem =
  | { readonly type: "chat"; readonly row: KinChatListRow; readonly pinnable: boolean }
  | { readonly type: "settled"; readonly count: number };

const NOBODY_KEPT: ReadonlySet<KinChatId> = new Set();

/**
 * The chats on top, then one "Settled (N)" line over the rest. Who is up is worked out when the
 * list comes into view (the tab is focused, the app comes back); while it stays in view a row
 * only ever joins the top, so nothing moves from under a finger.
 */
function KinChatsFoldedList(props: {
  readonly state: Extract<KinInboxScreenState, { _tag: "ready" }>;
  readonly rows: ReadonlyArray<KinChatListRow>;
  readonly directory: KinDirectory;
  readonly mainAgentId: KinAgentId | null;
  readonly settleAfterHours: KinChatsSettleAfterHours;
  readonly bottomClearance: number;
  readonly banner: ReturnType<typeof kinWaitingBannerView>;
  readonly memory: ReactNode;
  readonly agents: ReactElement | null;
  readonly onOpenWaiting: () => void;
  readonly onOpenChat: (chatId: KinChatRowView["chatId"]) => void;
}) {
  const { state, onOpenChat, banner } = props;
  const focused = useIsFocused();
  const active = useAppActive();
  const inView = focused && active;
  const [kept, setKept] = useState(() => ({
    inView: false,
    settleAfterHours: props.settleAfterHours,
    now: kinNowMs(),
    ids: NOBODY_KEPT,
  }));
  const entering = inView && !kept.inView;
  const refold = entering || kept.settleAfterHours !== props.settleAfterHours;
  const foldNow = refold ? kinNowMs() : kept.now;
  const fold = kinChatListFold(props.rows, {
    mainAgentId: props.mainAgentId,
    keptUp: refold ? NOBODY_KEPT : kept.ids,
    now: foldNow,
    settleAfterHours: props.settleAfterHours,
  });
  const keptNext = kinChatsKeptUp(refold ? NOBODY_KEPT : kept.ids, fold.up);
  if (
    inView !== kept.inView ||
    props.settleAfterHours !== kept.settleAfterHours ||
    foldNow !== kept.now ||
    keptNext !== kept.ids
  )
    setKept({ inView, settleAfterHours: props.settleAfterHours, now: foldNow, ids: keptNext });
  const saved = useAtomValue(kinChatsSettledOpenAtom);
  const saveOpen = useAtomSet(setKinChatsSettledOpenAtom);
  const [openNow, setOpenNow] = useState<boolean | null>(null);
  const open = openNow ?? (AsyncResult.isSuccess(saved) && saved.value);
  const canPin = useAtomValue(kinClient.pin.permissionAtom(state.environmentId));
  const runPin = useAtomCommand(kinClient.pin, KIN_CHATS_PIN.failed);
  const pinOf = (row: KinChatListRow) =>
    canPin
      ? {
          pinned: row.pinnedAt !== null,
          onToggle: () => {
            void runPin({
              environmentId: state.environmentId,
              input: { chatId: row.chat.chatId, pinned: row.pinnedAt === null },
            });
          },
        }
      : undefined;
  const chat = (row: KinChatListRow): KinChatsItem => ({
    type: "chat",
    row,
    pinnable: !fold.fixed.has(row.chat.chatId),
  });
  const items: ReadonlyArray<KinChatsItem> = [
    ...fold.up.map(chat),
    ...(fold.settled.length === 0
      ? []
      : [
          { type: "settled" as const, count: fold.settled.length },
          ...(open ? fold.settled.map(chat) : []),
        ]),
  ];
  return (
    <LegendList
      renderScrollComponent={NativeScrollView}
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        paddingTop: 4,
        paddingBottom: kinTabFoot(props.bottomClearance),
      }}
      data={items}
      keyExtractor={(item) => (item.type === "chat" ? item.row.chat.chatId : "settled")}
      getItemType={(item) => item.type}
      estimatedItemSize={64}
      recycleItems
      renderItem={({ item, index }) => {
        if (item.type === "settled")
          return (
            <ThreadListV2SettledShelfHeader
              count={item.count}
              expanded={open}
              onToggle={() => {
                setOpenNow(!open);
                saveOpen(!open);
              }}
            />
          );
        const pin = item.pinnable ? pinOf(item.row) : undefined;
        return (
          <>
            {item.row.company ? (
              <KinCompanyChatRow
                row={item.row}
                environmentId={state.environmentId}
                me={props.directory.me}
                onPress={() => onOpenChat(item.row.chat.chatId)}
              />
            ) : (
              <KinListChatRow
                row={item.row}
                environmentId={state.environmentId}
                onPress={() => onOpenChat(item.row.chat.chatId)}
                {...(pin === undefined ? {} : { pin })}
              />
            )}
            {items[index + 1]?.type === "chat" ? (
              <View className="ml-5 h-px bg-border-subtle" />
            ) : null}
          </>
        );
      }}
      ListHeaderComponent={
        <>
          <KinInboxNotice state={state} className="px-4 pb-2 pt-2" />
          {banner === null ? null : (
            <>
              <KinWaitingBanner view={banner} onPress={props.onOpenWaiting} />
              <View className="ml-5 h-px bg-border-subtle" />
            </>
          )}
          {props.memory}
        </>
      }
      ListFooterComponent={props.agents}
    />
  );
}

/** Agents not yet talked to, each with what it is for; a tap opens a chat with it. */
function KinAgentsToMessage(props: {
  readonly agents: ReadonlyArray<KinNewChatAgent>;
  readonly onOpen: (agentId: KinAgentId) => void;
}) {
  return (
    <View className="px-4 pt-4">
      <ListSection title={KIN_CHATS_AGENTS_TITLE}>
        {props.agents.map((agent) => (
          <ListActionRow
            key={agent.agentId}
            label={agent.name}
            {...(agent.intro === null ? {} : { description: agent.intro })}
            accessibilityLabel={`Message ${agent.name}`}
            leading={<KinAvatar avatar={kinAgentAvatar(agent.agentId)} size="small" />}
            onPress={() => props.onOpen(agent.agentId)}
          />
        ))}
      </ListSection>
    </View>
  );
}

/** A chat's row; what this phone keeps waiting to send there stands in for its last line. */
function KinListChatRow(props: {
  readonly row: KinChatListRow;
  readonly environmentId: EnvironmentId;
  readonly onPress: () => void;
  readonly pin?: { readonly pinned: boolean; readonly onToggle: () => void };
}) {
  const waiting = useKinWaitingCount(kinWaiting, {
    environmentId: props.environmentId,
    chatId: props.row.chat.chatId,
  });
  const label = kinChatListRowLabel(props.row, (date) => formatKinTime(date));
  return (
    <KinChatRow
      row={props.row}
      waiting={waiting}
      accessibilityLabel={waiting === null ? label : `${label}, ${waiting}`}
      onPress={props.onPress}
      {...(props.pin === undefined ? {} : { pin: props.pin })}
    />
  );
}

/** The company chat's row, with who is in it under its last line. */
function KinCompanyChatRow(props: {
  readonly row: KinChatListRow;
  readonly environmentId: EnvironmentId;
  readonly me: ReadonlySet<string>;
  readonly onPress: () => void;
}) {
  const members = Option.getOrNull(
    AsyncResult.value(
      useAtomValue(
        kinClient.chatMembers({
          environmentId: props.environmentId,
          input: { chatId: props.row.chat.chatId },
        }),
      ),
    ),
  )?.members;
  const roomLine = members === undefined ? null : kinRoomLine(members, props.me);
  return (
    <KinChatRow
      row={props.row}
      roomLine={roomLine}
      accessibilityLabel={[kinChatListRowLabel(props.row, (date) => formatKinTime(date)), roomLine]
        .filter((part) => part !== null)
        .join(" ")}
      onPress={props.onPress}
    />
  );
}
