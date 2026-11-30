import { kinReplyButtons } from "@t3tools/client-runtime/kin/kinReplyButtons";
import type { KinCardGroupRow } from "@t3tools/client-runtime/kin/kinCardGroups";
import {
  KIN_LAND_MARK_MS,
  kinChatFeedFollow,
  kinChatFeedRows,
  kinChatReads,
  kinChatScreen,
  type KinChatRow,
} from "@t3tools/client-runtime/kin/kinChatScreen";
import { kinIsDealKey } from "@t3tools/client-runtime/kin/kinDeals";
import { KIN_DEVICE_COPY } from "@t3tools/client-runtime/kin/kinDevice";
import { KIN_PEOPLE_CHAT } from "@t3tools/client-runtime/kin/kinPeopleChat";
import { kinAwayLine } from "@t3tools/client-runtime/kin/kinAway";
import { kinAccessEndedCopy } from "@t3tools/client-runtime/kin/kinJoin";
import { useKinAppShell, useKinOwnerLevel } from "./state/kinChatOnly";
import { environmentSession } from "../../state/session";
import { KIN_ONLY } from "../../lib/kinOnly";
import { KIN_ONLY_NO_HOST, KIN_ONLY_UNAUTHORIZED, KIN_ONLY_UNPAIRED } from "./kinOnlyCopy";
import { kinListRoute } from "./state/kinHome";
import { useAtomValue } from "@effect/atom-react";
import {
  type LegendListRef,
  type OnViewableItemsChangedInfo,
  type ViewabilityConfigCallbackPairs,
} from "@legendapp/list/react-native";
import {
  useIsFocused,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import {
  EnvironmentId,
  KinChatId,
  type KinChatHistoryInput,
  type KinChatHistoryResult,
  type KinChatMember,
  type KinChatMembersResult,
  type KinLeadsListResult,
  type KinMessage,
  type KinReaction,
  type KinReactionEmoji,
  type KinWidget,
  type KinPresence,
  type KinWakeupId,
  KinOrgId,
  kinWhenFormat,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom, AsyncResult } from "effect/reactivity";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import { use, useEffect, useRef, useState, type ComponentPropsWithRef } from "react";
import {
  AppState,
  Platform,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import Animated, { useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { LoadingStrip } from "../../components/ui/LoadingStrip";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useBarOverlap, useContentTopInset } from "../../components/ui/useBarInset";
import { useReduceMotionEnabled } from "../../lib/appState";
import { NativeScrollViewMarker } from "../../native/NativeScrollViewMarker";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { HeaderItemsWidthContext } from "../../native/header-items-width";
import { useNativeFontScale } from "../settings/appearance/useScaledTextRole";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { appAtomRegistry } from "../../state/atom-registry";
import { AppText } from "../../components/ui/AppText";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useResolveClassNames } from "uniwind";
import type { NativeMarkdownTextStyle } from "../../native/SelectableMarkdownText";
import type { ComposerEditorHandle } from "../../native/T3ComposerEditor.types";
import {
  KIN_COMPOSER_COLLAPSED_HEIGHT,
  KIN_COMPOSER_GUTTER,
  KinComposer,
  type KinComposerHandle,
} from "./components/KinComposer";
import { KinFoldLine } from "./components/KinFoldLine";
import { askForKinNotifications } from "./notifications/installKinNotifications";
import { kinStackWithoutChat } from "./state/kinChatStack";
import { resetRootStack } from "../../lib/root-stack-reset";
import { KinMessageSheet } from "./components/KinMessageSheet";
import { useKinOpenTarget } from "./components/KinMessagePage";
import { KinTurnReceiptSheet } from "./components/KinTurnReceiptSheet";
import type { KinFace } from "./components/KinAgentFace";
import { KinChatTitle } from "./components/KinChatTitle";
import {
  KinOfflineState,
  KinStaleNoticeView,
  KinStandInLine,
  useKinStandIn,
} from "./components/KinScreenState";
import { KinIntro } from "./components/KinIntro";
import { KinPresenceLines, useKinPresenceNow } from "./components/KinPresenceLine";
import {
  KinDayLine,
  KinDraftBubble,
  KinMessageBubble,
  KinReplyFooter,
  KinPendingBubble,
  KinSystemLine,
  KinRelayBubble,
} from "./components/KinMessageBubble";
import {
  kinChatGoneCopy,
  initialKinPaging,
  kinActivePaging,
  kinChatScreenState,
  kinChatStatusLine,
  kinFeedViewer,
  kinLinkToOpen,
  kinMarkReadRearms,
  kinNextNewLineHold,
  kinOwnReadSeq,
  kinRowSeq,
  kinSeqToMarkRead,
  kinUnreadToMark,
  latestKinSeq,
  type KinChatScreenState,
  type KinFeedRow,
  type KinFeedViewer,
  type KinNewLineHold,
  type KinPaging,
  KIN_CHAT_COPY,
} from "@t3tools/client-runtime/kin/kinChatFeed";
import { kinMessageCopyText } from "@t3tools/client-runtime/kin/kinMessagePage";
import { useLocalDayStartMs } from "./state/useLocalDayStartMs";
import { kinClient, type KinSynced } from "./state/kinClient";
import { deliverKinOutbox, kinOutbox } from "./state/kinOutboxDelivery";
import {
  initialKinFeedFollow,
  kinRepinsEnd,
  resolveKinFeedFollow,
  type KinFeedFollowEvent,
} from "@t3tools/client-runtime/kin/kinFeedFollow";
import {
  applyKinChatEvent,
  applyKinChatHistory,
  emptyKinChat,
  KIN_CACHED_MESSAGE_LIMIT,
  type KinChatState,
  type KinInboxState,
} from "@t3tools/client-runtime/kin/kinInboxModel";
import {
  kinMayStopAgent,
  kinPresenceLine,
  kinPresenceNeedsClock,
  kinLatestReadableSeq,
  kinWorkingLines,
  type KinLabelHoldSnapshot,
  type KinStopState,
} from "@t3tools/client-runtime/kin/kinLive";
import { useKinLabelHold } from "@t3tools/client-runtime/kin/react/kinFaceHooks";
import { kinNowMs } from "@t3tools/client-runtime/kin/kinNow";
import {
  kinAgentAvatar,
  type KinAvatarView,
  kinStaleNotice,
} from "@t3tools/client-runtime/kin/kinScreenState";
import {
  kinAgentFaceState,
  kinFaceTurn,
  kinLastTurnFailed,
  kinLiveFaces,
} from "@t3tools/client-runtime/kin/kinFaces";
import {
  kinHeldCardAgent,
  kinRetiredChatLine,
  kinRetiredEmptyChat,
  kinRetiredGroupLine,
} from "@t3tools/client-runtime/kin/kinAgentRetire";
import {
  KIN_NOTICES_ONLY_LINE,
  kinChatReadOnlyLine,
} from "@t3tools/client-runtime/kin/kinLeadPresentation";
import { useKinAgentRetire } from "./state/useKinAgentRetire";
import { useKinHostAt } from "./state/useKinHost";
import { useKinReconnect } from "./state/useKinReconnect";
import { useKinProfiles } from "./state/useKinProfiles";
import { kinStopNotice } from "@t3tools/client-runtime/kin/kinStop";
import { useKinStopLine } from "./state/useKinStop";
import {
  kinMemberNames,
  kinMentionsIn,
  type KinMentionCandidate,
} from "@t3tools/client-runtime/kin/kinGroups";
import {
  kinReactionChips,
  kinReactionToggle,
  kinViewerMemberId,
} from "@t3tools/client-runtime/kin/kinReactions";
import { KinChatPushWatch } from "./notifications/KinChatPushWatch";
import {
  KIN_WORKING_COPY,
  kinChatWorkingItems,
  kinWorkingPillItems,
  kinWorkingPillLabel,
  kinWorkingPillStop,
  kinWorkingRereadKey,
  type KinWorkingItem,
} from "@t3tools/client-runtime/kin/kinChatWorking";
import {
  FLOATING_WORKING_CONTROL_COVERAGE,
  FloatingWorkingControl,
} from "../threads/floating-working-control";
import { KinWorkingSheet, useKinWorkingStop } from "./components/KinWorkingSheet";
import { KinWaitingSheet } from "./components/KinWaitingSheet";
import { kinWaiting } from "./state/kinWaiting";
import { kinWaitingChat, type KinWaitingChat } from "@t3tools/client-runtime/kin/kinWaiting";
import {
  useKinWaiting,
  type KinWaitingSendResult,
} from "@t3tools/client-runtime/kin/react/kinWaitingHooks";
import { KinChatPinsStrip, useKinChatPins } from "./components/KinChatPins";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { runKinCommand } from "@t3tools/client-runtime/kin/kinRunCommand";

type KinChatParams = {
  readonly environmentId: string;
  readonly orgId: string;
  readonly chatId: string;
  /** A message a notification opened the chat on, brought into view once it has loaded. */
  readonly message?: string;
};

type KinFixtures = typeof import("@t3tools/client-runtime/kin/kinChatFixtures");

export function KinChatScreen({ route }: StaticScreenProps<KinChatParams>) {
  // `KIN_FIXTURE_CHAT_ID`; required inside the `__DEV__` branch so release builds drop it.
  if (__DEV__ && route.params.chatId === "dev-fixture") {
    return (
      <KinFixtureChat
        fixtures={require("@t3tools/client-runtime/kin/kinChatFixtures") as KinFixtures}
      />
    );
  }
  const environmentId = decodeEnvironmentId(route.params.environmentId);
  if (Option.isNone(environmentId)) {
    return (
      <KinChatPage
        orgId={route.params.orgId}
        chatId={route.params.chatId as KinChatId}
        title="Chat"
        agentName={null}
        unread={null}
        markRead={null}
        state={{ _tag: "noHost" }}
        viewer={{ personId: null, agentNames: new Map() }}
        onRetry={() => {}}
        readHistory={null}
      />
    );
  }
  return (
    <KinLiveChat
      environmentId={environmentId.value}
      orgId={route.params.orgId}
      chatId={route.params.chatId}
    />
  );
}

type ChatResult = AsyncResult.AsyncResult<KinSynced<KinChatState>, unknown> | null;
type InboxResult = AsyncResult.AsyncResult<KinSynced<KinInboxState>, unknown> | null;
const noChatAtom: Atom.Atom<ChatResult> = Atom.make<ChatResult>(null);
const noInboxAtom: Atom.Atom<InboxResult> = Atom.make<InboxResult>(null);
type LeadsResult = AsyncResult.AsyncResult<KinLeadsListResult, unknown> | null;
const noLeadsAtom: Atom.Atom<LeadsResult> = Atom.make<LeadsResult>(null);

/** This direct chat's agent is retired: its history stays, with Restore where the owner may. */
interface KinRetiredChat {
  readonly name: string;
  readonly restoring: boolean;
  readonly restore: (() => void) | null;
}
type MembersResult = AsyncResult.AsyncResult<KinChatMembersResult, unknown> | null;
const noMembersAtom: Atom.Atom<MembersResult> = Atom.make<MembersResult>(null);

const decodeChatId = Schema.decodeUnknownOption(KinChatId);
/** Read at render: a mute only ends when its time passes, and a re-render reads it again. */
const screenNow = (input: Omit<Parameters<typeof kinChatScreen>[0], "nowMs">) =>
  kinChatScreen({ ...input, nowMs: Date.now() });
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

function KinLiveChat(props: {
  readonly environmentId: EnvironmentId;
  readonly orgId: string;
  readonly chatId: string;
}) {
  // The route's host, not the saved one: every Kin host uses the same org id.
  const host = useKinHostAt(props.environmentId);
  const chatFocused = useIsFocused();
  const askNotifications = chatFocused && host._tag === "host" && host.connected;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the OS for Kin's notifications while a Kin chat is on screen with its host, the moment that explains them
  useEffect(() => {
    if (askNotifications) askForKinNotifications();
  }, [askNotifications]);
  const chatId = Option.getOrNull(decodeChatId(props.chatId));
  const environmentId = host._tag === "host" ? host.environmentId : null;
  const chatAtom: Atom.Atom<ChatResult> =
    environmentId === null || chatId === null
      ? noChatAtom
      : kinClient.chat({ environmentId, input: { chatId } });
  const inboxAtom: Atom.Atom<InboxResult> =
    environmentId === null ? noInboxAtom : kinClient.inbox({ environmentId, input: {} });
  const chatResult = useAtomValue(chatAtom);
  const inbox = useAtomValue(inboxAtom);
  const state: KinChatScreenState =
    chatId === null ? { _tag: "gone", reason: "not_found" } : kinChatScreenState(host, chatResult);
  const viewer = kinFeedViewer(
    host._tag === "host" && host.probe._tag === "ready" ? host.probe.orgs : null,
    props.orgId,
  );
  const canRestore = useAtomValue(kinClient.leadRestore.permissionAtom(props.environmentId));
  const retire = useKinAgentRetire(props.environmentId);
  const chats = inbox?._tag === "Success" ? inbox.value.value.chats : null;
  const reads = kinChatReads({ chatId, chats, canRestore });
  // A direct chat's lead has details to open: the viewer's own, or one they were let message.
  // The owner's list carries their retired agents too, so a retired one still has details.
  const leads = useAtomValue(
    environmentId === null || reads.orgId === null || reads.leads === null
      ? noLeadsAtom
      : reads.leads === "agents"
        ? kinClient.agents({ environmentId, orgId: reads.orgId })
        : kinClient.leads({ environmentId, input: { orgId: reads.orgId } }),
  );
  // A group's row carries only the viewer's own member; who else is in it is read by name.
  const groupResult = useAtomValue(
    environmentId === null || chatId === null || !reads.group
      ? noMembersAtom
      : kinClient.chatMembers({ environmentId, input: { chatId } }),
  );
  const groupRead = groupResult === null ? null : Option.getOrNull(AsyncResult.value(groupResult));
  const screen = screenNow({
    chatId,
    orgId: props.orgId,
    viewer,
    chats,
    canRestore,
    // The phone names an untitled direct chat from what it has, before the host says who you are.
    namesKnown: true,
    leads: leads !== null && AsyncResult.isSuccess(leads) ? leads.value : null,
    group: groupRead,
  });
  const { summary, teamRoomId, ownedAgentId, contact, pairWith, muted } = screen;
  const group = screen.isGroup;
  const groupMembers = groupRead?.members ?? null;
  const pairProfiles = useKinProfiles(
    pairWith === null ? null : environmentId,
    summary === undefined ? null : summary.orgId,
  ).held;
  const pairProfile =
    pairProfiles === null || pairProfiles === undefined
      ? undefined
      : pairProfiles.profiles.find((profile) => profile.personId === pairWith);
  const away = pairProfile === undefined ? null : kinAwayLine(pairProfile, { mine: false });
  // A chat between people goes on while agents are stopped.
  const stopLine = useKinStopLine(
    environmentId === null || summary === undefined || pairWith !== null
      ? null
      : { environmentId, orgId: summary.orgId },
  );
  const navigation = useNavigation();
  const canInterrupt = useAtomValue(kinClient.leadInterrupt.permissionAtom(props.environmentId));
  const session = useAtomValue(
    environmentId === null
      ? noSessionAtom
      : environmentSession.sessionStateValueAtom(environmentId),
  );
  const ownerLevel = useKinOwnerLevel(environmentId, session);
  const canMute = useAtomValue(kinClient.mute.permissionAtom(props.environmentId));
  const runMute = useAtomCommand(kinClient.mute, "Muting this chat");
  const restorable = screen.retired?.restorable ?? null;

  const retry = () => {
    if (environmentId === null) return;
    if (state._tag === "error" && state.retry === "orgs") {
      appAtomRegistry.refresh(kinClient.orgs({ environmentId, input: {} }));
    } else if (state._tag === "error" || (state._tag === "ready" && state.error !== null)) {
      appAtomRegistry.refresh(chatAtom);
    }
  };

  return (
    <>
      <KinChatPushWatch environmentId={props.environmentId} chatId={props.chatId} />
      <KinChatPage
        environmentId={props.environmentId}
        orgId={props.orgId}
        chatId={chatId ?? (props.chatId as KinChatId)}
        title={screen.title ?? "Chat"}
        avatar={screen.avatar ?? undefined}
        pair={
          environmentId === null || summary === undefined || pairWith === null
            ? null
            : {
                privacy: away === null ? KIN_PEOPLE_CHAT.privacy : KIN_CHAT_COPY.awayHolds(away),
                open: () =>
                  navigation.navigate("KinProfile", {
                    environmentId,
                    orgId: summary.orgId,
                    personId: pairWith,
                  }),
              }
        }
        agentName={screen.agentName}
        unread={kinUnreadToMark(summary)}
        teamRoomId={teamRoomId}
        mute={
          environmentId === null || chatId === null || summary === undefined || !canMute
            ? null
            : {
                muted,
                toggle: () => {
                  void runMute({ environmentId, input: { chatId, muted: !muted } });
                },
              }
        }
        mayStop={kinMayStopAgent({
          canInterrupt,
          direct: summary?.kind === "direct",
          ownedAgentId,
          retired: screen.retired !== null,
          ownerLevel,
        })}
        stopLead={
          environmentId === null || summary === undefined
            ? null
            : (wakeupId) =>
                runKinCommand(appAtomRegistry, kinClient.leadInterrupt, {
                  environmentId,
                  input: { orgId: summary.orgId, wakeupId: wakeupId as KinWakeupId },
                }).then((result) => result._tag === "Success")
        }
        markRead={
          environmentId === null || chatId === null
            ? null
            : (seq) =>
                runKinCommand(appAtomRegistry, kinClient.markRead, {
                  environmentId,
                  input: { chatId, seq },
                }).then((result) => result._tag === "Success")
        }
        state={state}
        viewer={group ? { ...viewer, memberNames: kinMemberNames(groupMembers) } : viewer}
        members={groupMembers ?? summary?.members ?? []}
        mentionable={group ? screen.mentionable : undefined}
        retired={
          screen.retired === null
            ? null
            : {
                name: screen.retired.name,
                restoring: retire.busy !== null,
                restore: restorable === null ? null : () => retire.restore(restorable),
              }
        }
        groupNotice={kinStopNotice(
          stopLine,
          screen.silentAnswerer === null
            ? null
            : kinRetiredGroupLine(screen.silentAnswerer, canRestore),
        )}
        group={
          environmentId === null || summary === undefined || !group || pairWith !== null
            ? null
            : () =>
                navigation.navigate("KinGroup", {
                  environmentId,
                  orgId: summary.orgId,
                  chatId: summary.chatId,
                })
        }
        direct={summary?.kind === "direct"}
        waitingChat={kinWaitingChat(summary)}
        ownsLead={ownedAgentId !== null}
        lead={
          environmentId === null || summary === undefined
            ? null
            : ownedAgentId !== null
              ? {
                  // Uncut: the phone's intro cuts a long charter itself.
                  charter: screen.lead?.charter ?? null,
                  setsUp: screen.setsUp,
                  open: () =>
                    navigation.navigate("KinLead", {
                      environmentId,
                      orgId: summary.orgId,
                      agentId: ownedAgentId,
                    }),
                }
              : contact !== null
                ? {
                    charter: null,
                    setsUp: false,
                    open: () =>
                      navigation.navigate("KinLead", {
                        environmentId,
                        orgId: summary.orgId,
                        agentId: contact.agentId,
                      }),
                  }
                : null
        }
        about={screen.about?.trim() ?? null}
        readOnly={
          !screen.readOnly
            ? null
            : screen.noticesOnly
              ? KIN_NOTICES_ONLY_LINE
              : kinChatReadOnlyLine(
                  pairWith === null
                    ? { kind: "agent", name: screen.agentName }
                    : { kind: "person", name: pairProfile?.displayName ?? null },
                )
        }
        onRetry={retry}
        canInterrupt={canInterrupt}
        workingChats={chats?.flatMap((chat) => (chat.working === true ? [chat.chatId] : [])) ?? []}
        readHistory={
          state._tag === "ready" && state.connected
            ? (input) => kinClient.readHistoryPage(state.environmentId, input)
            : null
        }
      />
    </>
  );
}

// Mirrors the host's reactable cards; the host still refuses the rest.
const REACTABLE_WIDGETS = new Set(["choice", "task", "routine"]);

let fixtureMessages: ReadonlyArray<KinMessage> | null = null;
const readFixtureMessages = (fixtures: KinFixtures) =>
  (fixtureMessages ??= fixtures.makeKinFixtureMessages(500));

/**
 * Dev only: 500 local messages, the latest 50 live, older ones paged in by "Load earlier". On
 * open, a scripted lead turn streams in: presence, a draft reply, its message, then a stall.
 */
function KinFixtureChat({ fixtures }: { readonly fixtures: KinFixtures }) {
  const getFixtureMessages = () => readFixtureMessages(fixtures);
  const [value, setValue] = useState<KinChatState>(() => ({
    ...emptyKinChat,
    messages: getFixtureMessages().slice(-KIN_CACHED_MESSAGE_LIMIT),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the fixture's scripted stream on timers, as a host would
  useEffect(() => {
    const script = fixtures.kinFixtureReplyScript(latestKinSeq(getFixtureMessages()), Date.now());
    const timers = script.map(({ atMs, event }) =>
      setTimeout(() => setValue((current) => applyKinChatEvent(current, event)), atMs),
    );
    return () => timers.forEach(clearTimeout);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- plays once per open.
  }, []);
  const chat: KinSynced<KinChatState> = { value, live: true, savedAt: null };
  return (
    <KinChatPage
      orgId="dev"
      chatId={fixtures.KIN_FIXTURE_CHAT_ID}
      title="Tech lead"
      avatar={kinAgentAvatar(fixtures.KIN_FIXTURE_AGENT)}
      agentName="Tech lead"
      unread={null}
      markRead={null}
      state={{
        _tag: "ready",
        environmentId: "dev-fixture" as EnvironmentId,
        connected: true,
        offline: false,
        chat,
        error: null,
      }}
      viewer={{
        personId: fixtures.KIN_FIXTURE_OWNER,
        agentNames: new Map([[fixtures.KIN_FIXTURE_AGENT, "Tech lead"]]),
      }}
      onRetry={() => {}}
      mayStop={() => true}
      stopLead={() => {
        setValue((current) =>
          applyKinChatEvent(current, {
            _tag: "presence",
            agentId: fixtures.KIN_FIXTURE_AGENT,
            presence: null,
          }),
        );
        return Promise.resolve(true);
      }}
      readHistory={(input) =>
        Promise.resolve(Exit.succeed(fixtures.readKinFixtureHistory(getFixtureMessages(), input)))
      }
    />
  );
}

type ReadHistory = (
  input: KinChatHistoryInput,
) => Promise<Exit.Exit<KinChatHistoryResult, unknown>>;

type MarkRead = (seq: number) => Promise<boolean>;
type StopLead = (wakeupId: string) => Promise<boolean>;

/** The lead's presence while the feed is live; a stale one would claim work that may be over. */
const livePresence = (state: KinChatScreenState): KinPresence | undefined =>
  livePresenceAll(state).at(-1);
const livePresenceAll = (state: KinChatScreenState): ReadonlyArray<KinPresence> =>
  state._tag === "ready" && state.connected && state.chat.live
    ? state.chat.value.presence
    : NO_PRESENCE;
const noStop = () => false;
const noSessionAtom = Atom.make(null);

// The glass bar's title size (GLASS_HEADER_OPTIONS) and UIKit's subtitle size, for the bars
// that keep UIKit's own title. The bar is one fixed height, so it stops growing at 1.5x.
const KIN_BAR_TITLE_SIZE = 18;
const KIN_BAR_SUBTITLE_SIZE = 12;
const KIN_BAR_MAX_FONT_SCALE = 1.5;

/**
 * The chat's bar, as on a thread: Back and who the chat is with. The avatar and name open the
 * chat's details; presence sits in the status row above the composer.
 */
function KinChatAppBar(props: {
  readonly title: string;
  readonly avatar: KinAvatarView;
  readonly face: KinFace | undefined;
  readonly presence: KinPresence | undefined;
  readonly tasks: string | null;
  readonly onBack: () => void;
  readonly details: KinChatDetails | null;
}) {
  const ios = Platform.OS === "ios";
  const now = useKinPresenceNow(!ios && kinPresenceNeedsClock(props.presence));
  const subtitle = ios ? null : (kinPresenceLine(props.presence, now)?.subtitle ?? props.tasks);
  // The native bar sets fixed font sizes, so it follows Dynamic Type only through these.
  const scale = useNativeFontScale(KIN_BAR_MAX_FONT_SCALE);
  const { title, avatar, face, tasks, details } = props;
  const renderTitle = () => (
    <KinChatHeaderTitle
      title={title}
      avatar={avatar}
      face={face}
      detail={tasks}
      details={details}
    />
  );
  return (
    <>
      <AppBar
        title={title}
        subtitle={subtitle}
        onBack={props.onBack}
        titleContent={
          <KinChatTitle
            title={title}
            avatar={avatar}
            face={face}
            detail={null}
            onPress={details?.open}
            accessibilityHint={details?.hint}
          />
        }
      />
      {/* Always set, so going back to the default size resets the bar. */}
      <NativeStackScreenOptions
        optionsVersion={[
          title,
          avatar.seed,
          avatar.kind,
          tasks,
          details?.hint,
          face?.state,
          face?.live,
          face?.quietSince,
        ]}
        options={{
          headerTitleStyle: { fontSize: KIN_BAR_TITLE_SIZE * scale, fontWeight: "800" },
          headerSubtitleStyle: { fontSize: KIN_BAR_SUBTITLE_SIZE * scale },
          headerTitle: ios ? renderTitle : undefined,
        }}
      />
    </>
  );
}

/** What a tap on the chat's avatar or name opens. */
type KinChatDetails = { readonly open: () => void; readonly hint: string };

function KinChatHeaderTitle(props: {
  readonly title: string;
  readonly avatar: KinAvatarView;
  readonly face: KinFace | undefined;
  readonly detail: string | null;
  readonly details: KinChatDetails | null;
}) {
  const { width } = useWindowDimensions();
  const maxWidth = Math.max(120, width - (use(HeaderItemsWidthContext) ?? 160));
  return (
    <KinChatTitle
      title={props.title}
      avatar={props.avatar}
      face={props.face}
      detail={props.detail}
      maxWidth={maxWidth}
      onPress={props.details?.open}
      accessibilityHint={props.details?.hint}
    />
  );
}

function KinChatPage(props: {
  /** The route's host, for Reconnect while offline; unset in the dev fixture. */
  readonly environmentId?: EnvironmentId;
  readonly orgId: string;
  readonly chatId: KinChatId;
  readonly title: string;
  /** Who the chat is with, for the title pill; unset until the inbox loads. */
  readonly avatar?: KinAvatarView;
  /** The agent a direct chat is with, for the empty chat's copy; null when unknown. */
  readonly agentName: string | null;
  /** The inbox's unread count for this chat; null until the inbox loads. */
  readonly unread: number | null;
  /** The org's Team room, where a discussion's outcome links to. */
  readonly teamRoomId?: KinChatId | null;
  /** Null where nothing can be marked, such as the dev fixture. */
  readonly markRead: MarkRead | null;
  /** Interrupts a wake-up in this chat; null where nothing here can be stopped. */
  readonly stopLead?: StopLead | null;
  /** Whether the viewer may stop this agent's run here; the host still decides. */
  readonly mayStop?: (agentId: string) => boolean;
  /** The viewer's mute for this chat's notifications; null until it can be set. */
  readonly mute?: { readonly muted: boolean; readonly toggle: () => void } | null;
  readonly state: KinChatScreenState;
  readonly viewer: KinFeedViewer;
  readonly onRetry: () => void;
  /** Null while older pages can't be read, such as offline. */
  readonly readHistory: ReadHistory | null;
  /** The chat's members from the inbox, for reactions; empty until it loads. */
  readonly members?: ReadonlyArray<KinChatMember>;
  readonly direct?: boolean;
  /** A direct chat's agent, which messages can wait on; null until the chat is known. */
  readonly waitingChat?: KinWaitingChat;
  /** The viewer owns this direct chat's lead, so a first run shows the intro. */
  readonly ownsLead?: boolean;
  /** This direct chat's lead, for its details and the owner's intro; null otherwise. */
  readonly lead?: {
    readonly charter: string | null;
    /** The viewer's own Chief of staff, whose intro may name the company's answer. */
    readonly setsUp: boolean;
    readonly open: () => void;
  } | null;
  /** What the owner of someone else's lead wrote for the people let message it. */
  readonly about?: string | null;
  /** The viewer may read this chat and no longer write in it: the line saying so. */
  readonly readOnly?: string | null;
  readonly retired?: KinRetiredChat | null;
  readonly groupNotice?: string | null;
  /** Opens a group's details; null for any other chat. */
  readonly group?: (() => void) | null;
  /** A chat between two people: who may read it, and the other one's profile. */
  readonly pair?: { readonly privacy: string; readonly open: () => void } | null;
  /** A group's leads, which the composer offers on `@`. */
  readonly mentionable?: ReadonlyArray<KinMentionCandidate>;
  /** The host lets this person stop an agent's turn (`kin.lead.interrupt`). */
  readonly canInterrupt?: boolean;
  /** The viewer's chats with an agent at work, from the inbox: a hand-off may have moved. */
  readonly workingChats?: ReadonlyArray<string>;
}) {
  const navigation = useNavigation();
  const lead = props.lead ?? null;
  const { mute } = props;
  // A lead's details hold its mute; a chat without them asks about the mute directly.
  const details: KinChatDetails | null =
    props.pair != null
      ? { open: props.pair.open, hint: "Opens their profile" }
      : lead !== null
        ? { open: lead.open, hint: "Opens this agent's details" }
        : props.group != null
          ? { open: props.group, hint: "Opens this group's details" }
          : mute == null
            ? null
            : {
                hint: mute.muted ? "Offers to unmute this chat" : "Offers to mute this chat",
                open: () =>
                  Dialog.confirm({
                    title: props.title,
                    message: mute.muted
                      ? "Notifications from this chat are muted."
                      : "You get a notification for each new message in this chat.",
                    confirmText: mute.muted ? "Unmute notifications" : "Mute notifications",
                    onConfirm: mute.toggle,
                  }),
              };
  const topInset = useContentTopInset();
  const pageFocused = useIsFocused();
  const { state } = props;
  const tasks = state._tag === "ready" ? kinChatStatusLine(state.chat.value.widgets) : null;
  const avatar = props.avatar ?? { kind: "agent", seed: `chat:${props.chatId}` };
  const messages = state._tag === "ready" ? state.chat.value.messages : null;
  const presenceAll = livePresenceAll(state);
  const held = useKinLabelHold(presenceAll);
  // The face reads only the line's words, which no clock changes.
  const faceNow = useKinPresenceNow(false);
  const headerRow = kinWorkingLines(presenceAll, faceNow, noStop, held).find(
    (row) => kinAgentAvatar(row.presence.agentId).seed === avatar.seed,
  );
  // A direct chat's agent: alive in the bar while the chat is on screen.
  const headerFace: KinFace | undefined =
    avatar.kind !== "agent" || props.direct !== true || messages === null
      ? undefined
      : {
          state: kinAgentFaceState(headerRow, kinLastTurnFailed(messages)),
          landing: { turn: headerRow === undefined ? null : kinFaceTurn(headerRow), messages },
          live: pageFocused && kinLiveFaces({ direct: true, lines: [] }).header,
          quietSince: messages.at(-1)?.createdAt ?? null,
        };
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <KinChatAppBar
        title={props.title}
        avatar={avatar}
        face={headerFace}
        presence={livePresence(state)}
        tasks={tasks ?? props.pair?.privacy ?? null}
        onBack={() => navigation.goBack()}
        details={details}
      />
      <ScreenContent surface="screen">
        {state._tag === "ready" ? (
          <KinChatFeed
            // Paging, folds and follow belong to one chat.
            key={`${state.environmentId}:${props.chatId}`}
            orgId={props.orgId}
            title={props.title}
            environmentId={state.environmentId}
            chatId={props.chatId}
            agentName={props.agentName}
            charter={lead?.charter ?? null}
            setsUp={lead?.setsUp === true}
            chat={state.chat}
            connected={state.connected}
            offline={state.offline}
            error={state.error}
            onRetry={props.onRetry}
            viewer={props.viewer}
            readHistory={props.readHistory}
            unread={props.unread}
            teamRoomId={props.teamRoomId ?? null}
            markRead={props.markRead}
            presence={presenceAll}
            held={held}
            mayStop={props.mayStop ?? noStop}
            stopLead={props.stopLead ?? null}
            members={props.members ?? []}
            direct={props.direct ?? false}
            waitingChat={props.waitingChat ?? null}
            ownsLead={props.ownsLead ?? false}
            about={props.about ?? null}
            readOnly={props.readOnly ?? null}
            retired={props.retired ?? null}
            groupNotice={props.groupNotice ?? null}
            mentionable={props.mentionable}
            canInterrupt={props.canInterrupt ?? false}
            workingChats={props.workingChats ?? NO_CHATS}
          />
        ) : (
          <KinChatStateView
            state={state}
            chatId={props.chatId}
            environmentId={props.environmentId ?? null}
            onRetry={props.onRetry}
          />
        )}
      </ScreenContent>
      {state._tag === "loading" ? (
        <View pointerEvents="none" className="absolute inset-x-0" style={{ top: topInset }}>
          <LoadingStrip />
        </View>
      ) : null}
    </View>
  );
}

const ACCESS_ENDED = kinAccessEndedCopy("phone");
const NO_CHATS: ReadonlyArray<string> = [];
const NO_PRESENCE: ReadonlyArray<KinPresence> = [];

function KinChatStateView(props: {
  readonly state: Exclude<KinChatScreenState, { readonly _tag: "ready" }>;
  readonly chatId: string;
  readonly environmentId: EnvironmentId | null;
  readonly onRetry: () => void;
}) {
  const navigation = useNavigation();
  const { state } = props;
  // A teammate doesn't run the host, so a lost session is access that ended, not a pairing to redo.
  const teammate = useKinAppShell() === "chatOnly";
  const body = (() => {
    switch (state._tag) {
      case "loading":
        return null;
      case "offline":
        return <KinOfflineState environmentId={props.environmentId} resource="This chat loads" />;
      case "noHost":
        return (
          <EmptyState
            variant="plain"
            {...(KIN_ONLY
              ? {
                  ...KIN_ONLY_NO_HOST,
                  onAction: () => navigation.navigate("SettingsEnvironmentNew"),
                }
              : {
                  title: "No server with Kin yet",
                  detail: "Connect this phone to a T3 Code server that has Kin turned on.",
                  actionLabel: "Open environments",
                  onAction: () => navigation.navigate("SettingsEnvironments"),
                })}
          />
        );
      case "unpaired":
        return (
          <EmptyState
            variant="plain"
            {...(KIN_ONLY
              ? {
                  ...KIN_ONLY_UNPAIRED,
                  onAction: () => navigation.navigate("SettingsEnvironmentNew"),
                }
              : {
                  // Never paired and removed look the same here: no record of that server.
                  title: "This phone isn't paired with that server",
                  detail: KIN_DEVICE_COPY.pairToOpen,
                  actionLabel: "Open environments",
                  onAction: () => navigation.navigate("SettingsEnvironments"),
                })}
          />
        );
      case "unauthorized":
        return teammate ? (
          <EmptyState
            variant="plain"
            title={ACCESS_ENDED.title}
            detail={ACCESS_ENDED.detail}
            actionLabel={ACCESS_ENDED.action}
            onAction={() => navigation.navigate("KinJoin")}
          />
        ) : (
          <EmptyState
            variant="plain"
            {...(KIN_ONLY
              ? KIN_ONLY_UNAUTHORIZED
              : {
                  title: KIN_DEVICE_COPY.cantReadChats("phone"),
                  detail: KIN_DEVICE_COPY.pairAgain,
                })}
          />
        );
      case "noIdentity":
        return (
          <EmptyState
            variant="plain"
            title="You're not in Kin on this server yet"
            detail="Ask whoever runs it to add you, then come back."
          />
        );
      case "gone":
        return (
          <EmptyState
            variant="plain"
            {...kinChatGoneCopy(state.reason)}
            actionLabel={KIN_CHAT_COPY.back}
            onAction={() =>
              resetRootStack(navigation, (stack) =>
                kinStackWithoutChat(stack, props.chatId, kinListRoute()),
              )
            }
          />
        );
      case "error":
        return (
          <View className="gap-3">
            <ErrorBanner message={state.message} />
            <View className="self-start">
              <Button tone="secondary" size="compact" label="Retry" onPress={props.onRetry} />
            </View>
          </View>
        );
    }
  })();
  return <View className="flex-1 justify-center p-4">{body}</View>;
}

const offlineTime = kinWhenFormat("time");
/** The outbox had already handed the message to the host when the reader asked to take it back. */
const alreadySending = () => Dialog.alert("It's already sending.");

// A row counts as seen once half of it shows, or once it fills half the screen: a message taller
// than two screens never shows half of itself. A row peeking under the edge still lights the pill.
const SEEN_ROW_CONFIGS = [
  { id: "kin-seen-row", itemVisiblePercentThreshold: 50 },
  { id: "kin-seen-area", viewAreaCoveragePercentThreshold: 50 },
] as const;

// The phone draws its own author line on each bubble; it reads only `hidden` from the display.
const NO_HEAD_TIME = () => "";

function KinChatFeed(props: {
  readonly orgId: string;
  readonly title: string;
  readonly environmentId: EnvironmentId;
  readonly chatId: KinChatId;
  readonly agentName: string | null;
  /** What the viewer made their lead for, shown on the first-run intro. */
  readonly charter: string | null;
  readonly setsUp: boolean;
  readonly chat: KinSynced<KinChatState>;
  readonly connected: boolean;
  /** Known unreachable, not just still on its first connection attempt. */
  readonly offline: boolean;
  /** The stream failed after the feed loaded. */
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly viewer: KinFeedViewer;
  readonly readHistory: ReadHistory | null;
  readonly unread: number | null;
  readonly teamRoomId: KinChatId | null;
  readonly markRead: MarkRead | null;
  readonly presence: ReadonlyArray<KinPresence>;
  /** The chat's label hold, shared with the bar's face. */
  readonly held: KinLabelHoldSnapshot;
  readonly mayStop: (agentId: string) => boolean;
  readonly stopLead: StopLead | null;
  readonly members: ReadonlyArray<KinChatMember>;
  readonly direct: boolean;
  readonly waitingChat: KinWaitingChat;
  readonly ownsLead: boolean;
  readonly about: string | null;
  readonly readOnly: string | null;
  readonly retired: KinRetiredChat | null;
  /** Said over the composer of a group whose answering agent is retired. */
  readonly groupNotice: string | null;
  readonly mentionable?: ReadonlyArray<KinMentionCandidate>;
  readonly canInterrupt: boolean;
  readonly workingChats: ReadonlyArray<string>;
}) {
  const listRef = useRef<LegendListRef>(null);
  const editorRef = useRef<ComposerEditorHandle>(null);
  const composerRef = useRef<KinComposerHandle>(null);
  const dragging = useRef(false);
  const lastScroll = useRef({ offset: 0, content: 0 });
  const markedSeq = useRef(0);
  const attemptedSeq = useRef(0);
  const marking = useRef(false);
  const focused = useIsFocused();
  const navigation = useNavigation();
  const dayStartMs = useLocalDayStartMs();
  const lastRequest = useRef(0);
  const reduceMotion = useReduceMotionEnabled();
  // A stand-in computer's chat says whose it is before anyone types into it, in its own room
  // under the bar so it never covers a message. Pinned cards share that slot.
  const standIn = useKinStandIn(props.environmentId);
  const pins = useKinChatPins({
    environmentId: props.environmentId,
    orgId: KinOrgId.make(props.orgId),
    chatId: props.chatId,
    personId: props.viewer.personId,
    members: props.members,
  });
  const barSpace = useBarOverlap();
  const hasTopSlot = standIn !== null || pins.visible;
  const barOverlap = hasTopSlot ? 0 : barSpace;
  const markdownStyle = useMarkdownPreviewStyles().nativeTextStyle;
  const ownMarkdownStyle = useMarkdownStyleIn(markdownStyle, "text-user-bubble-foreground");
  const updateMarkdownStyle = useMarkdownStyleIn(markdownStyle, "text-foreground-muted");
  // Each open gets its own sheet, so a dismissal the list never heard of can't block the next.
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [actions, setActions] = useState<{ readonly messageId: string; readonly open: number }>({
    messageId: "",
    open: 0,
  });
  const openActions = (messageId: string) =>
    setActions((current) => ({ messageId, open: current.open + 1 }));
  const actionsFor = actions.messageId === "" ? null : actions.messageId;
  const [receiptFor, setReceiptFor] = useState<string | null>(null);
  const safeBottom = useSafeAreaInsets().bottom;
  // Clears the home indicator; the keyboard offset gives that space back while the keyboard is up.
  const composerInset = Math.max(safeBottom, KIN_COMPOSER_GUTTER);
  const keyboardOffset = composerInset - KIN_COMPOSER_GUTTER;
  // As in the thread feed: the composer overlays the feed, whose end inset tracks the composer's
  // measured height, safe area included, and the keyboard.
  const contentInsetEndAdjustment = useSharedValue(KIN_COMPOSER_COLLAPSED_HEIGHT + composerInset);
  const [composerHeight, setComposerHeight] = useState(
    KIN_COMPOSER_COLLAPSED_HEIGHT + composerInset,
  );
  const [listHeight, setListHeight] = useState(0);
  const onComposerLayout = (event: LayoutChangeEvent) => {
    contentInsetEndAdjustment.set(event.nativeEvent.layout.height);
    setComposerHeight(event.nativeEvent.layout.height);
  };
  // Android can lose IME hide callbacks on backgrounding, as in the thread feed: hold the composer
  // down on resume until the keyboard reports again or the composer is focused.
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const keyboardHeight = useKeyboardState((state) => state.height);
  const [keyboardSuspect, setKeyboardSuspect] = useState(false);
  const composerFocused = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to AppState on Android to mark keyboard state suspect when the app resumes
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") setKeyboardSuspect(!composerFocused.current);
    });
    return () => subscription.remove();
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the suspect flag whenever the native keyboard reports a visibility or height change
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Any native keyboard report clears the suspect flag set when the app resumed.
    setKeyboardSuspect(false);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Any keyboard visibility or height report clears the suspect flag set when the app resumed.
  }, [keyboardVisible, keyboardHeight]);
  const onComposerFocus = (focused: boolean) => {
    composerFocused.current = focused;
    if (focused) setKeyboardSuspect(false);
  };
  const openLink = useOpenPullRequest();
  const [heldPaging, setPaging] = useState<KinPaging>(initialKinPaging);
  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<string>>(new Set());
  const [follow, setFollow] = useState(() =>
    initialKinFeedFollow(
      kinLatestReadableSeq(props.chat.value.messages, props.chat.value.presence),
    ),
  );

  const live = props.chat.value;
  const paging = kinActivePaging(heldPaging, live);
  const outbox = useAtomValue(kinOutbox.chatAtom(props.environmentId, props.chatId));
  const params: unknown = useRoute().params;
  const landOn =
    typeof params === "object" && params !== null && "message" in params
      ? String(params.message)
      : null;
  const viewerMemberId = kinViewerMemberId(props.members, props.viewer.personId);
  const [heldLine, setHeldLine] = useState<KinNewLineHold | null>(null);
  const newLine = kinNextNewLineHold(
    heldLine,
    props.chatId,
    kinOwnReadSeq(live, viewerMemberId),
    heldLine?.upTo ?? kinLatestReadableSeq(live.messages, live.presence),
  );
  if (newLine !== heldLine) setHeldLine(newLine);
  // Apart from `follow`, so a scroll recomputes only where the feed stands, not its rows.
  const feed = kinChatFeedRows({
    chatId: props.chatId,
    live,
    earlier: paging.earlier,
    exhausted: paging.exhausted,
    outbox,
    viewer: props.viewer,
    expandedRuns,
    dayStart: new Date(dayStartMs),
    teamRoomId: props.teamRoomId,
    direct: props.direct,
    formatTime: NO_HEAD_TIME,
    landOn,
    caughtUp: props.chat.live,
    ownsLead: props.ownsLead,
    agentName: props.agentName,
    retired: props.retired !== null,
    readOnly: props.readOnly !== null,
    newLine,
    buttonsInMenu: true,
  });
  const { streamed, messages, widgets, pending, feedRows, rows, landIndex, openRow, earlierPage } =
    feed;
  const { followsEnd, unseen } = kinChatFeedFollow(
    feed.visibleMessages,
    follow,
    props.viewer.personId,
  );
  const echoedKey = feed.echoed.join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- frees outbox entries once the stream carries their message
  useEffect(() => {
    if (echoedKey !== "") kinOutbox.forgetEchoed(new Set(echoedKey.split("\n")));
  }, [echoedKey]);
  const canReactHere = useAtomValue(kinClient.react.permissionAtom(props.environmentId));
  const react = useAtomCommand(kinClient.react, "react");
  const canReact =
    canReactHere &&
    viewerMemberId !== null &&
    props.members.some((member) => member.memberId === viewerMemberId && member.role !== "guest");
  const reactorName = (memberId: string) => {
    const member = props.members.find((candidate) => candidate.memberId === memberId);
    if (member === undefined) return null;
    return member.principal._tag === "agent"
      ? (props.viewer.agentNames.get(member.principal.agentId) ?? "Agent")
      : (props.viewer.memberNames?.get(memberId) ?? (member.role === "owner" ? "Owner" : "Member"));
  };
  // Per wake-up, so a new run starts with a fresh Stop and one agent's Stop never shows on another.
  const [stops, setStops] = useState<ReadonlyMap<string, KinStopState>>(new Map());
  // This person's last send here, from the composer or a tapped prompt: the composer's Stop waits on it.
  const [sentAt, setSentAt] = useState<number | null>(null);
  const markSent = () => setSentAt(kinNowMs());
  const { stopLead } = props;
  const waiting = useKinWaiting(kinWaiting, {
    key:
      props.viewer.personId === null
        ? null
        : {
            environmentId: props.environmentId,
            personId: props.viewer.personId,
            chatId: props.chatId,
          },
    chat: props.waitingChat,
    live: props.connected && props.chat.live,
    presence: props.presence,
    messages: props.chat.value.messages,
    send: (body) => sendWaiting(body),
  });
  const [waitingOpen, setWaitingOpen] = useState(false);
  // The sheet opens from the pill and closes with its last row.
  if (waitingOpen && waiting.rows.length === 0) setWaitingOpen(false);
  const setStopState = (wakeupId: string, state: KinStopState) =>
    setStops((current) => new Map(current).set(wakeupId, state));
  const onStop =
    stopLead === null
      ? null
      : (wakeupId: string) => {
          // What waits behind it is held before the Stop goes anywhere.
          waiting.stopped(wakeupId);
          if (stops.get(wakeupId) === "stopping") return;
          setStopState(wakeupId, "stopping");
          // Stopping holds until the wake-up's presence clears.
          void stopLead(wakeupId).then((sent) => {
            if (!sent) setStopState(wakeupId, "failed");
          });
        };
  const landed = useRef<string | null>(null);
  const openingLine = useRef(false);
  // The message a row opened, tinted a moment once it has loaded so the eye lands on it.
  const [markDone, setMarkDone] = useState<string | null>(null);
  // LegendList grows an empty list to its frame, under both insets, which hid the intro under the
  // composer; the visible height ends it above the composer instead.
  const emptyMinHeight =
    rows.length === 0 && listHeight > 0
      ? Math.max(0, listHeight - barOverlap - composerHeight)
      : null;
  const loading = paging.request !== null;
  const canLoadEarlier = props.readHistory !== null && earlierPage !== null;
  const { latestSeq, showIntro } = feed;
  const { connected, markRead, unread } = props;
  const seesEnd = followsEnd && focused && connected && props.chat.live;
  const reading = useRef({ markRead, seesEnd, latestSeq, unread, connected, focused });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the host what the reader has seen, one call in flight at a time
  useEffect(() => {
    const next = { markRead, seesEnd, latestSeq, unread, connected, focused };
    if (kinMarkReadRearms(reading.current, next)) attemptedSeq.current = markedSeq.current;
    reading.current = next;
    // Re-reads the latest inputs when a call settles, so a message that arrived meanwhile is marked.
    const send = () => {
      const current = reading.current;
      if (current.markRead === null || marking.current) return;
      const seq = kinSeqToMarkRead({
        ...current,
        markedSeq: markedSeq.current,
        attemptedSeq: attemptedSeq.current,
      });
      if (seq === null) return;
      marking.current = true;
      attemptedSeq.current = seq;
      void current.markRead(seq).then((marked) => {
        marking.current = false;
        if (marked) markedSeq.current = Math.max(markedSeq.current, seq);
        send();
      });
    };
    send();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- lists every value the effect reads; the rest are refs. The rule started flagging it once the feed grew.
  }, [markRead, seesEnd, latestSeq, unread, connected, focused]);

  // Read by scroll callbacks in the same frame as the reader's drag, before React renders.
  const followRef = useRef(follow);
  const transition = (event: KinFeedFollowEvent) => {
    const next = resolveKinFeedFollow(followRef.current, event);
    if (next === followRef.current) return;
    followRef.current = next;
    setFollow(next);
  };
  const reconnect = useKinReconnect(props.environmentId);
  const notice = kinStaleNotice(
    {
      connected: props.connected,
      offline: props.offline,
      live: props.chat.live,
      savedAt: props.chat.savedAt,
    },
    reconnect.status,
    (date) => offlineTime.format(date),
  );

  const loadEarlier = () => {
    const read = props.readHistory;
    if (read === null || earlierPage === null || loading) return;
    const request = ++lastRequest.current;
    // Starts from the paging that fits the stream, so pages dropped by a reset stay dropped.
    setPaging({
      ...paging,
      anchorSeq: paging.anchorSeq ?? live.messages[0]?.seq ?? null,
      request,
      error: null,
    });
    transition({ type: "page-start" });
    void read(earlierPage).then((exit) => {
      // A newer request or a remount owns the state now.
      if (lastRequest.current !== request) return;
      setPaging((current) =>
        Exit.isSuccess(exit)
          ? {
              ...current,
              earlier: applyKinChatHistory(current.earlier, exit.value),
              exhausted: !exit.value.hasMore,
              request: null,
            }
          : { ...current, request: null, error: KIN_CHAT_COPY.earlierFailed },
      );
      transition({
        type: "page-settled",
        added: Exit.isSuccess(exit) && exit.value.messages.length > 0,
      });
    });
  };

  const seekBefore = feed.landPage?.beforeSeq ?? null;
  const pageFailed = paging.error !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads back, a page at a time, to the message the chat was opened on; stops at the chat's start or a failed page
  useEffect(() => {
    if (seekBefore === null || pageFailed || loading || !canLoadEarlier) return;
    if (landed.current === landOn) return;
    loadEarlier();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- loadEarlier is rebuilt each render and reads the page these name.
  }, [seekBefore, pageFailed, loading, canLoadEarlier, landOn, landed]);

  const openKind = openRow?.kind ?? null;
  const openKey = openRow?.key ?? null;
  const openIndex = openRow?.index ?? -1;
  const openViewPosition = openRow?.viewPosition ?? 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list, outside React, to the requested message or the "New" line on open
  useEffect(() => {
    if (openKind === null || openKey === null || openIndex < 0) return;
    if (openKind === "new-line" ? landed.current !== null : landed.current === openKey) return;
    // Leave the scroll position alone when the reader already moved away before the backlog arrived.
    if (openKind === "new-line" && !followsEnd && !openingLine.current) {
      landed.current = openKey;
      return;
    }
    // Let go of the end first, so the list's pin to its end can't take the reader back down.
    if (followsEnd) {
      if (openKind === "new-line") openingLine.current = true;
      return transition({ type: "land", seq: reading.current.latestSeq });
    }
    openingLine.current = false;
    landed.current = openKey;
    const list = listRef.current;
    if (list === null) return;
    let active = true;
    void list
      .scrollToIndex({ index: openIndex, animated: false, viewPosition: openViewPosition })
      .then(() => {
        if (!active || openKind !== "new-line" || followRef.current.away) return;
        if (list.getState().isAtEnd) transition({ type: "jump-to-end" });
      });
    return () => {
      active = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- transition reads only refs and the stable setFollow.
  }, [openKind, openKey, openIndex, openViewPosition, followsEnd, listRef, landed]);
  const marked = landOn !== null && landIndex >= 0 && markDone !== landOn;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer: the mark on the message a row opened lasts a moment, then goes
  useEffect(() => {
    if (!marked || landOn === null) return;
    const timer = setTimeout(() => setMarkDone(landOn), KIN_LAND_MARK_MS);
    return () => clearTimeout(timer);
  }, [marked, landOn]);

  const pinToEnd = (animated: boolean) => {
    // The list's own end, as maintainScrollAtEnd pins it: scrollToEnd counts the presence footer
    // twice and overshoots by its height.
    const list = listRef.current;
    if (list === null) return;
    const { contentLength, scrollLength } = list.getState();
    void list.scrollToOffset({ offset: contentLength - scrollLength, animated });
  };
  const checkEnd = () => {
    const isAtEnd = listRef.current?.getState().isAtEnd ?? true;
    // The list skips its own re-pin while its opening scroll runs; following, pin it ourselves.
    if (!dragging.current && kinRepinsEnd(followRef.current, isAtEnd)) pinToEnd(false);
    transition({ type: "end-check", isAtEnd });
  };
  const leftEndByHand = () => transition({ type: "navigated", seq: reading.current.latestSeq });
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const offset = event.nativeEvent.contentOffset.y;
    const content = event.nativeEvent.contentSize.height;
    // Only the reader lets go of the end: a drag, or a move up with the content unchanged (VoiceOver,
    // a scroll command). A layout, a late measure or the list's own re-pin never does.
    const movedUp =
      offset < lastScroll.current.offset - 1 && content === lastScroll.current.content;
    lastScroll.current = { offset, content };
    if ((dragging.current || movedUp) && listRef.current?.getState().isAtEnd === false) {
      leftEndByHand();
    }
    checkEnd();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list's own signal that it re-pinned to its end, which a scroll event can read a frame early
  useEffect(
    () => listRef.current?.getState().listen("isAtEnd", checkEnd),
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- checkEnd and transition read only refs and the stable setFollow.
    [],
  );

  const markSeen = ({ viewableItems }: OnViewableItemsChangedInfo<KinChatRow>) => {
    const seq = Math.max(
      0,
      ...viewableItems.map((token) =>
        token.item.type === "pending"
          ? 0
          : kinRowSeq(token.item.type === "cards" ? token.item.tasks.at(-1)! : token.item),
      ),
    );
    if (seq > 0) transition({ type: "seen", seq });
  };
  const seenPairs: ViewabilityConfigCallbackPairs<KinChatRow> = SEEN_ROW_CONFIGS.map(
    (viewabilityConfig) => ({ viewabilityConfig, onViewableItemsChanged: markSeen }),
  );

  const jumpToEnd = () => {
    transition({ type: "jump-to-end" });
    pinToEnd(!reduceMotion);
  };

  // What is working for this chat: only while the feed is live, as a stale turn may be over.
  const turnsHere = props.connected && props.chat.live ? live.presence : NO_PRESENCE;
  const workingAtom = kinClient.chatWorking({
    environmentId: props.environmentId,
    input: { chatId: props.chatId },
  });
  const workingRead = useAtomValue(workingAtom);
  const rereadKey = kinWorkingRereadKey({
    presence: turnsHere,
    workingChats: props.workingChats,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the chat's hand-offs again when a turn here or another chat's work starts or ends; the host pushes those, never a timer
  useEffect(() => {
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the atom is keyed by this chat; the key is what moves.
    appAtomRegistry.refresh(workingAtom);
  }, [rereadKey]);
  const presenceNow = useKinPresenceNow(turnsHere.some((presence) => presence.state === "stalled"));
  const workingItems =
    props.connected && props.chat.live
      ? kinChatWorkingItems({
          presence: turnsHere,
          widgets: live.widgets,
          messages,
          handoffs: Option.getOrNull(AsyncResult.value(workingRead))?.handoffs ?? [],
          workingChats: props.workingChats,
          agentNames: props.viewer.agentNames,
          now: presenceNow,
        })
      : [];
  const workingLabel = kinWorkingPillLabel(workingItems);
  const workingStop = useKinWorkingStop(props.environmentId, props.orgId, waiting.stopped);
  const pillStop = kinWorkingPillStop(workingItems, props.canInterrupt);
  const [workingOpen, setWorkingOpen] = useState(false);
  // The sheet opens from the pill and closes with it.
  if (workingOpen && workingLabel === null) setWorkingOpen(false);
  const { themeAppearance } = useAppearancePreferences();
  const openWorking = () => {
    appAtomRegistry.refresh(workingAtom);
    setWorkingOpen(true);
  };
  const openWorkingItem = (item: KinWorkingItem) => {
    setWorkingOpen(false);
    const open = item.open;
    if (open === null) return;
    if (open.kind === "end") return jumpToEnd();
    if (open.kind === "chat")
      return navigation.navigate("KinChat", {
        environmentId: props.environmentId,
        orgId: props.orgId,
        chatId: open.chatId,
      });
    const index = rows.findIndex(
      (row) =>
        (row.type === "message" && row.message.messageId === open.messageId) ||
        (row.type === "cards" &&
          [row.first, ...row.tasks].some((task) => task.message.messageId === open.messageId)),
    );
    if (index < 0) return navigation.setParams({ message: open.messageId });
    leftEndByHand();
    void listRef.current?.scrollToIndex({ index, animated: !reduceMotion, viewPosition: 0.3 });
  };
  const workingStatus =
    workingLabel === null
      ? null
      : {
          kind: "stop" as const,
          label: workingLabel,
          unresponsive: kinWorkingPillItems(workingItems).every((item) => item.held),
          onPress: openWorking,
          action:
            pillStop === null
              ? null
              : {
                  label:
                    workingStop.stopping === null
                      ? KIN_WORKING_COPY.stop
                      : KIN_WORKING_COPY.stopping,
                  accessibilityLabel: `${KIN_WORKING_COPY.stop} ${pillStop.name}`,
                  disabled: workingStop.stopping !== null,
                  onPress: () => workingStop.confirmStop(pillStop, "alert"),
                },
        };
  const showScrollToEnd = !followsEnd && rows.length > 0;
  const pillShown = workingStatus !== null || waiting.rows.length > 0;
  const floatingShown = pillShown || showScrollToEnd;

  const toggleRun = (runId: string) => {
    setExpandedRuns((current) => {
      const next = new Set(current);
      if (!next.delete(runId)) next.add(runId);
      return next;
    });
  };

  const onLinkPress = (href: string) => {
    const url = kinLinkToOpen(href);
    if (url !== null) void openLink(url);
  };

  // A waiting message goes as an ordinary message, through the outbox like Send.
  const sendWaiting = async (body: string): Promise<KinWaitingSendResult> => {
    const queued = await kinOutbox.enqueue({
      environmentId: props.environmentId,
      chatId: props.chatId,
      body,
      mentions: kinMentionsIn(body, props.mentionable ?? []),
    });
    if (queued._tag !== "queued") return queued._tag;
    markSent();
    jumpToEnd();
    void deliverKinOutbox();
    return "queued";
  };

  const sendingSample = useRef(false);
  const sendSample = (body: string) => {
    if (sendingSample.current) return;
    sendingSample.current = true;
    markSent();
    void kinOutbox
      .enqueue({
        environmentId: props.environmentId,
        chatId: props.chatId,
        body,
        // A resent message asks the same lead it named the first time.
        mentions: kinMentionsIn(body, props.mentionable ?? []),
      })
      .then((queued) => {
        if (queued._tag !== "queued") return;
        jumpToEnd();
        void deliverKinOutbox();
      })
      .finally(() => {
        sendingSample.current = false;
      });
  };
  const renderMessage = (
    item: Extract<KinFeedRow, { readonly type: "message" }>,
    group?: KinCardGroupRow,
  ) => {
    const { message } = item;
    const widget = message.widgetId === null ? undefined : widgets.get(message.widgetId);
    const chips = kinReactionChips(
      streamed.reactions,
      message.messageId,
      viewerMemberId,
      reactorName,
    );
    // The host refuses reactions on approval and deferral cards.
    const reactable =
      canReact &&
      message.status === "posted" &&
      (message.widgetId === null || (widget !== undefined && REACTABLE_WIDGETS.has(widget.type)));
    return (
      <KinMessageBubble
        row={item}
        markdownStyle={markdownStyle}
        ownMarkdownStyle={ownMarkdownStyle}
        updateMarkdownStyle={updateMarkdownStyle}
        direct={props.direct}
        onPressPreview={setPreviewFile}
        onOpenPerson={(personId) =>
          navigation.navigate("KinProfile", {
            environmentId: props.environmentId,
            orgId: props.orgId,
            personId,
          })
        }
        onOpenActions={
          message.status !== "deleted" && (reactable || message.body.trim().length > 0)
            ? () => openActions(message.messageId)
            : null
        }
        onOpenReceipt={() => setReceiptFor(message.messageId)}
        onLinkPress={onLinkPress}
        widget={widget}
        environmentId={props.environmentId}
        viewerPersonId={props.viewer.personId}
        firstName={props.viewer.firstName ?? null}
        heldFor={kinHeldCardAgent(message.author, props.viewer, props.retired?.name ?? null)}
        readOnly={props.readOnly !== null}
        agentNames={props.viewer.agentNames}
        reactions={chips}
        onReact={
          reactable
            ? (emoji: KinReactionEmoji) =>
                void react({
                  environmentId: props.environmentId,
                  input: kinReactionToggle(chips, message.messageId, emoji),
                })
            : null
        }
        {...(group === undefined
          ? {}
          : {
              group: {
                question:
                  group.question?.message.widgetId == null
                    ? undefined
                    : widgets.get(group.question.message.widgetId),
                tasks: group.tasks.map((task) =>
                  task.message.widgetId === null ? undefined : widgets.get(task.message.widgetId),
                ),
              },
            })}
      />
    );
  };

  const renderItem = ({ item }: { readonly item: KinChatRow }) => {
    switch (item.type) {
      case "message":
        return renderMessage(item);
      case "footer":
        return (
          <KinReplyFooter
            standalone
            message={item.message}
            onOpenReceipt={() => setReceiptFor(item.message.messageId)}
          />
        );
      case "cards":
        return renderMessage(item.first, item);
      case "system": {
        const { retry } = item;
        const room = props.teamRoomId;
        // An unsent message is already a retry in flight.
        return (
          <KinSystemLine
            row={item}
            onLinkPress={onLinkPress}
            onOpenAgents={() =>
              navigation.navigate("KinAgents", {
                environmentId: props.environmentId,
                orgId: props.orgId,
              })
            }
            onRetry={retry === null || pending.length > 0 ? null : () => sendSample(retry)}
            onOpen={(open) => {
              const target = { environmentId: props.environmentId, orgId: props.orgId };
              if (open.kind === "project")
                navigation.navigate("KinProject", { ...target, project: open.key });
              else if (kinIsDealKey(open.key))
                navigation.navigate("KinDeal", { ...target, deal: open.key });
              else navigation.navigate("KinWorkItem", { ...target, task: open.key });
            }}
            onOpenDiscussion={
              room === null
                ? null
                : (discussionId) =>
                    navigation.navigate("KinChat", {
                      environmentId: props.environmentId,
                      orgId: props.orgId,
                      chatId: room,
                      message: discussionId,
                    })
            }
          />
        );
      }
      case "fold":
        return <KinFoldLine row={item} onToggle={() => toggleRun(item.runId)} />;
      case "relay": {
        const room = props.teamRoomId;
        return (
          <KinRelayBubble
            row={item}
            environmentId={props.environmentId}
            markdownStyle={markdownStyle}
            onLinkPress={onLinkPress}
            onOpenDiscussion={
              room === null
                ? null
                : () =>
                    navigation.navigate("KinChat", {
                      environmentId: props.environmentId,
                      orgId: props.orgId,
                      chatId: room,
                      ...(item.discussionId === null ? {} : { message: item.discussionId }),
                    })
            }
          />
        );
      }
      case "pending":
        return (
          <KinPendingBubble
            entry={item.entry}
            environmentId={props.environmentId}
            orgId={props.orgId}
            onPressPreview={setPreviewFile}
            connected={props.connected}
            continues={item.continues}
            onEdit={() => {
              const composer = composerRef.current;
              if (composer === null) return;
              void composer.edit(item.entry.clientMessageId).then((edited) => {
                if (!edited) alreadySending();
              });
            }}
            onDiscard={() =>
              void kinOutbox.discard(item.entry.clientMessageId).then((body) => {
                if (body === null) alreadySending();
              })
            }
          />
        );
      case "day":
        return <KinDayLine row={item} />;
      case "draft":
        return (
          <KinDraftBubble
            row={item}
            markdownStyle={markdownStyle}
            onLinkPress={onLinkPress}
            direct={props.direct}
          />
        );
    }
  };

  const composer =
    feed.composer === "retired" && props.retired !== null ? (
      <View className="items-center gap-3 px-6 pt-3" style={{ paddingBottom: composerInset + 12 }}>
        <AppText textRole="footnote" className="text-center text-foreground-muted">
          {kinRetiredChatLine(props.retired.name, props.retired.restore !== null)}
        </AppText>
        {props.retired.restore === null ? null : (
          <Button
            tone="secondary"
            fullWidth
            label={props.retired.restoring ? "Restoring…" : "Restore"}
            disabled={props.retired.restoring}
            onPress={props.retired.restore}
          />
        )}
      </View>
    ) : feed.composer === "read-only" ? (
      <View className="px-6 pt-3" style={{ paddingBottom: composerInset + 12 }}>
        <AppText textRole="footnote" className="text-center text-foreground-muted">
          {props.readOnly}
        </AppText>
      </View>
    ) : (
      <KinComposer
        orgId={props.orgId}
        chatId={props.chatId}
        environmentId={props.environmentId}
        recipient={props.direct && props.agentName === null ? null : props.title}
        connected={props.connected}
        bottomInset={composerInset}
        onSend={jumpToEnd}
        onSending={markSent}
        sentAt={sentAt}
        onFocusChange={onComposerFocus}
        editorRef={editorRef}
        ref={composerRef}
        mentionable={props.mentionable}
        waiting={waiting.offered ? waiting : null}
        stop={
          // Offline a Stop can't reach the host, and the working state may be stale.
          onStop === null || !props.connected
            ? null
            : {
                presence: props.presence,
                mayStop: props.mayStop,
                stops,
                agentNames: props.viewer.agentNames,
                onStop,
              }
        }
      />
    );

  const startSample = (body: string) => composerRef.current?.fill(body);
  const intro =
    showIntro && props.agentName !== null ? (
      <KinIntro
        environmentId={props.environmentId}
        orgId={KinOrgId.make(props.orgId)}
        agentName={props.agentName}
        charter={props.charter}
        setsUp={props.setsUp}
        onSend={sendSample}
        onStart={startSample}
      />
    ) : null;

  const header = (
    <View className="gap-3 px-4 pb-3">
      {props.error === null ? null : (
        <View className="gap-3">
          <ErrorBanner message={props.error} />
          <View className="self-start">
            <Button tone="secondary" size="compact" label="Retry" onPress={props.onRetry} />
          </View>
        </View>
      )}
      {canLoadEarlier ? (
        <View className="items-center">
          <Button
            tone="secondary"
            size="compact"
            icon="chevron.up"
            label={
              loading
                ? KIN_CHAT_COPY.loadingEarlier
                : paging.error === null
                  ? "Load earlier"
                  : "Retry"
            }
            accessibilityLabel={
              paging.error === null ? "Load earlier messages" : "Retry loading earlier messages"
            }
            loading={loading}
            disabled={loading}
            onPress={loadEarlier}
          />
        </View>
      ) : null}
      {paging.error === null ? null : <ErrorBanner message={paging.error} />}
      {rows.length === 0 ? null : intro}
    </View>
  );

  // Above the composer, so a long chat opened at its end still shows why it stopped updating.
  const noticeBar =
    notice === null ? null : (
      <View className="px-4 pb-3">
        <KinStaleNoticeView
          notice={notice}
          status={reconnect.status}
          reconnect={reconnect.reconnect}
          floating
        />
      </View>
    );

  // Inside the list, so the first send keeps the same tree and the composer keeps the keyboard.
  const retiredEmpty = props.retired === null ? null : kinRetiredEmptyChat(props.retired.name);
  const empty = feed.empty ? (
    <View className="p-4">
      {intro ?? (
        <EmptyState
          variant="plain"
          title={
            retiredEmpty !== null
              ? retiredEmpty.title
              : props.agentName !== null
                ? KIN_CHAT_COPY.sayHello(props.agentName)
                : props.direct
                  ? // Until this phone learns the agent's name.
                    "Say hello to get started"
                  : KIN_CHAT_COPY.none
          }
          detail={
            retiredEmpty !== null
              ? retiredEmpty.detail
              : props.agentName === null && !props.direct
                ? KIN_CHAT_COPY.empty
                : (props.about ?? KIN_CHAT_COPY.emptyDirect)
          }
        />
      )}
    </View>
  ) : null;

  const actionsRow =
    actionsFor === null
      ? undefined
      : feedRows.find(
          (candidate) => candidate.type === "message" && candidate.message.messageId === actionsFor,
        );
  const actionsMessage = actionsRow?.type === "message" ? actionsRow.message : null;
  const receiptRow =
    receiptFor === null
      ? undefined
      : feedRows.find(
          (candidate) => candidate.type === "message" && candidate.message.messageId === receiptFor,
        );
  const receiptMessage = receiptRow?.type === "message" ? receiptRow.message : null;

  return (
    <View className="flex-1">
      {!hasTopSlot ? null : (
        <View style={{ paddingTop: barSpace }}>
          {standIn === null ? null : (
            <View className="px-4 pb-1">
              <KinStandInLine line={standIn} />
            </View>
          )}
          <KinChatPinsStrip pins={pins} />
        </View>
      )}
      {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- KinFeedScrollView is passed through the iOS-only spread below, as in the thread feed. */}
      <KeyboardAwareLegendList
        ref={listRef}
        style={{ flex: 1 }}
        // RN 0.81+ drops inset-area touches (facebook/react-native#54123).
        applyWorkaroundForContentInsetHitTestBug
        {...(Platform.OS === "ios" ? { ScrollViewComponent: KinFeedScrollView } : {})}
        // Manual insets, as in the thread feed: LegendList can't see the ones UIKit adds.
        contentInsetAdjustmentBehavior="never"
        automaticallyAdjustsScrollIndicatorInsets={Platform.OS === "ios"}
        scrollIndicatorInsets={{ top: barOverlap, bottom: 0 }}
        {...(barOverlap > 0 ? { contentInset: { top: barOverlap } } : {})}
        // The presence footer is the feed's last 32 pt, reserved even when empty.
        contentContainerStyle={{
          paddingTop: 8,
          paddingBottom: 4,
          ...(emptyMinHeight === null ? {} : { minHeight: emptyMinHeight }),
        }}
        onLayout={(event) => setListHeight(event.nativeEvent.layout.height)}
        data={rows}
        keyExtractor={(row) => row.key}
        // A draft recycles into the agent bubble its message will take.
        // A recycled WebView would load another row's page, so frames get a type of their own.
        getItemType={(row) =>
          row.type === "message"
            ? row.own
              ? "own"
              : row.message.embeds?.some((embed) => embed._tag === "visual") === true
                ? "page-visual"
                : "other"
            : row.type === "draft"
              ? "other"
              : row.type
        }
        renderItem={({ item, index }: { readonly item: KinChatRow; readonly index: number }) =>
          marked && index === landIndex ? (
            <View className="bg-primary/10">{renderItem({ item })}</View>
          ) : (
            renderItem({ item })
          )
        }
        // Both reach rows only through renderItem, which the list doesn't watch.
        extraData={[
          marked,
          streamed.widgets,
          streamed.reactions,
          canReact,
          markdownStyle,
          ownMarkdownStyle,
          updateMarkdownStyle,
        ]}
        estimatedItemSize={72}
        drawDistance={500}
        contentInsetEndAdjustment={contentInsetEndAdjustment}
        keyboardOffset={keyboardOffset}
        keyboardLiftBehavior="whenAtEnd"
        scrollToOverflowEnabled
        alignItemsAtEnd
        initialScrollAtEnd
        maintainScrollAtEnd={
          followsEnd
            ? { animated: false, on: { dataChange: true, itemLayout: true, layout: true } }
            : false
        }
        maintainVisibleContentPosition={followsEnd ? false : { data: true, size: true }}
        onScroll={onScroll}
        onScrollToTop={() => {
          leftEndByHand();
          checkEnd();
        }}
        viewabilityConfigCallbackPairs={seenPairs}
        onScrollBeginDrag={() => {
          dragging.current = true;
          transition({ type: "drag-begin" });
        }}
        onScrollEndDrag={() => {
          dragging.current = false;
          checkEnd();
        }}
        onMomentumScrollBegin={() => {
          dragging.current = true;
        }}
        onMomentumScrollEnd={() => {
          dragging.current = false;
          checkEnd();
        }}
        scrollEventThrottle={32}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        ListFooterComponent={
          // The pill floats over the feed's end: the line keeps clear of it while it shows.
          <View
            style={{
              paddingBottom: pillShown ? FLOATING_WORKING_CONTROL_COVERAGE : 0,
            }}
          >
            <KinPresenceLines
              presence={props.presence}
              held={props.held}
              direct={props.direct}
              messages={props.chat.value.messages}
              visible={focused && followsEnd}
              showName={!props.direct}
              agentNames={props.viewer.agentNames}
              stops={stops}
            />
          </View>
        }
      />
      <KeyboardStickyView
        enabled={!keyboardSuspect}
        pointerEvents="box-none"
        style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}
        offset={{ closed: 0, opened: keyboardOffset }}
      >
        <View onLayout={onComposerLayout} pointerEvents="box-none">
          <FloatingWorkingControl
            colorScheme={themeAppearance}
            status={workingStatus}
            devicePreview={null}
            browserPreview={null}
            showScrollToEnd={showScrollToEnd}
            onScrollToEnd={jumpToEnd}
            agents={null}
            onOpenAgents={openWorking}
            queuedCount={waiting.rows.length}
            queueLabel={waiting.count}
            onOpenQueue={() => setWaitingOpen(true)}
          />
          {unseen > 0 ? (
            // Out of the overlay's measured height, so the pill never moves the feed.
            <View
              pointerEvents="box-none"
              className="absolute inset-x-0 items-center pb-4"
              style={{
                bottom: "100%",
                marginBottom: floatingShown ? FLOATING_WORKING_CONTROL_COVERAGE : 0,
              }}
            >
              <ControlPill
                variant="pill"
                icon="chevron.down"
                label="New messages"
                accessibilityLabel={KIN_CHAT_COPY.unseen(unseen)}
                onPress={jumpToEnd}
              />
            </View>
          ) : null}
          {noticeBar}
          {props.groupNotice === null ? null : (
            <View className="px-6 pb-2">
              <AppText textRole="caption" className="text-center text-foreground-muted">
                {props.groupNotice}
              </AppText>
            </View>
          )}
          {composer}
        </View>
      </KeyboardStickyView>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
      {workingOpen && workingLabel !== null ? (
        <KinWorkingSheet
          items={workingItems}
          canInterrupt={props.canInterrupt}
          stop={workingStop}
          onOpen={openWorkingItem}
          onClose={() => setWorkingOpen(false)}
        />
      ) : null}
      {waitingOpen ? (
        <KinWaitingSheet
          waiting={waiting}
          onEdit={(body) => {
            setWaitingOpen(false);
            composerRef.current?.fill(body);
          }}
          onClose={() => setWaitingOpen(false)}
        />
      ) : null}
      {actionsMessage === null ? null : (
        <KinFeedMessageActions
          key={actions.open}
          message={actionsMessage}
          widget={
            actionsMessage.widgetId === null ? undefined : widgets.get(actionsMessage.widgetId)
          }
          reactions={streamed.reactions}
          viewerMemberId={viewerMemberId}
          reactorName={reactorName}
          canReact={canReact}
          environmentId={props.environmentId}
          markdownStyle={markdownStyle}
          onClose={() => setActions((current) => ({ ...current, messageId: "" }))}
        />
      )}
      {receiptMessage === null ? null : (
        <KinTurnReceiptSheet
          message={receiptMessage}
          environmentId={props.environmentId}
          connected={props.connected}
          onClose={() => setReceiptFor(null)}
        />
      )}
    </View>
  );
}

/** The long-press sheet for one message, reacting through the same path as its chips. */
function KinFeedMessageActions(props: {
  readonly message: KinMessage;
  readonly widget: KinWidget | undefined;
  readonly reactions: ReadonlyArray<KinReaction>;
  readonly viewerMemberId: string | null;
  readonly reactorName: (memberId: string) => string | null;
  readonly canReact: boolean;
  readonly environmentId: EnvironmentId;
  readonly markdownStyle: NativeMarkdownTextStyle;
  readonly onClose: () => void;
}) {
  const react = useAtomCommand(kinClient.react, "react");
  const { message, widget } = props;
  const openTarget = useKinOpenTarget(props.environmentId, message.orgId);
  const chips = kinReactionChips(
    props.reactions,
    message.messageId,
    props.viewerMemberId,
    props.reactorName,
  );
  // The host refuses reactions on approval and deferral cards.
  const reactable =
    props.canReact &&
    message.status === "posted" &&
    (message.widgetId === null || (widget !== undefined && REACTABLE_WIDGETS.has(widget.type)));
  return (
    <KinMessageSheet
      body={message.status === "deleted" ? "" : kinMessageCopyText(message)}
      markdownStyle={props.markdownStyle}
      mine={new Set(chips.flatMap((chip) => (chip.mine ? [chip.emoji] : [])))}
      onReact={
        reactable
          ? (emoji) =>
              void react({
                environmentId: props.environmentId,
                input: kinReactionToggle(chips, message.messageId, emoji),
              })
          : null
      }
      opens={kinReplyButtons(message)}
      onOpen={openTarget}
      onClose={props.onClose}
    />
  );
}

/** The feed's markdown colours for text on T3's user bubble. */
function useMarkdownStyleIn(
  base: NativeMarkdownTextStyle,
  colorClassName: string,
): NativeMarkdownTextStyle {
  const text = String(
    StyleSheet.flatten(useResolveClassNames(colorClassName))?.color ?? base.color,
  );
  return { ...base, color: text, strongColor: text };
}

// Messages fade under the floating bar instead of meeting it at a hard edge.
const KIN_FEED_EDGE_EFFECTS = {
  top: "soft",
  bottom: "hidden",
  left: "hidden",
  right: "hidden",
} as const;

function KinFeedScrollView(props: ComponentPropsWithRef<typeof Animated.ScrollView>) {
  return (
    <NativeScrollViewMarker style={{ flex: 1 }} scrollEdgeEffects={KIN_FEED_EDGE_EFFECTS}>
      <Animated.ScrollView {...props} />
    </NativeScrollViewMarker>
  );
}
