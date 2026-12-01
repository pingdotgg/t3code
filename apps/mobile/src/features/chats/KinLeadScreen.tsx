import { KIN_AGENT_PAGE } from "@t3tools/client-runtime/kin/kinAgentPage";
import { KIN_RETRY, KIN_CHECK_CONNECTION } from "@t3tools/client-runtime/kin/kinAnswers";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  EnvironmentId,
  KinOrgId,
  type KinChatId,
  type KinChatSummary,
  type KinLeadContact,
  type KinLeadProfile,
} from "@t3tools/contracts";
import {
  kinAgentArea,
  kinAgentInHand,
  kinLeadContactAbout,
  kinLeadOwnerSeesLine,
  kinLeadTrackingDetail,
} from "@t3tools/client-runtime/kin/kinLeadPresentation";
import {
  KIN_RETIRE_ACTION,
  KIN_RETIRE_NEXT_TEAM_AGENT,
  kinAgentGroups,
  kinRestoreCopy,
  kinNextTeamAgentChoices,
  kinRetireOffer,
} from "@t3tools/client-runtime/kin/kinAgentRetire";
import { kinFeedViewer } from "@t3tools/client-runtime/kin/kinChatFeed";
import type { KinWorkNames } from "@t3tools/client-runtime/kin/kinWork";
import {
  KIN_CLEAR_CHAT_ACTION,
  KIN_CLEAR_CHAT_DONE,
  KIN_CLEAR_CHAT_TITLE,
  kinClearChatBody,
  kinClearChatKept,
  kinOwnsDirectChat,
} from "@t3tools/client-runtime/kin/kinClearChat";
import { KIN_CHATS_PIN } from "@t3tools/client-runtime/kin/kinChatListRows";
import {
  kinAgentAvatar,
  kinChatMuted,
  kinChatPinned,
} from "@t3tools/client-runtime/kin/kinScreenState";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomCommand } from "../../state/use-atom-command";
import { KinAvatar } from "./components/KinAvatar";
import { KinAgentSections } from "./KinAgentSections";
import { KinAgentReachSection } from "./KinReachSections";
import { kinClient } from "./state/kinClient";
import { kinWaiting } from "./state/kinWaiting";
import { useKinWorkingAgents } from "./state/useKinInbox";
import { useKinWorkDirectory } from "./state/useKinWork";
import { kinRetiredWhenNow, useKinAgentRetire } from "./state/useKinAgentRetire";
import { useKinHostAt } from "./state/useKinHost";
import { KinWorkToggleRow } from "./components/KinWorkPieces";

export type KinLeadParams = {
  readonly environmentId: string;
  readonly orgId: string;
  readonly agentId: string;
};

const kinSentenceParts = (parts: ReadonlyArray<string | null>) =>
  parts.filter((part) => part !== null).join(" · ") || null;

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);

/**
 * A lead as its owner sees it: who it is, what it is for, what it has in hand and who can message
 * it, with the rest folded. A person let message someone else's lead sees its name and what its
 * owner wrote for them.
 */
export function KinLeadScreen({ route }: StaticScreenProps<KinLeadParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  if (environmentId === null || orgId === null) {
    return (
      <View collapsable={false} className="flex-1 bg-screen">
        <AppBar title="Agent details" onClose={() => navigation.goBack()} />
        <ScreenContent surface="screen">
          <ScreenScrollView
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ padding: 16 }}
          >
            <EmptyState
              variant="plain"
              title="This link doesn't name an agent"
              detail="Open an agent from its chat."
            />
          </ScreenScrollView>
        </ScreenContent>
      </View>
    );
  }
  return <KinLeadBody environmentId={environmentId} orgId={orgId} agentId={route.params.agentId} />;
}

function KinLeadBody(props: {
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly agentId: string;
}) {
  const navigation = useNavigation();
  const { environmentId, orgId, agentId } = props;
  // The owner's list keeps their retired agents, so one still has details and a way back.
  const canRestore = useAtomValue(kinClient.leadRestore.permissionAtom(environmentId));
  const canRetire = useAtomValue(kinClient.leadRetire.permissionAtom(environmentId));
  const working = useKinWorkingAgents(environmentId, orgId);
  const names = useKinWorkDirectory({ environmentId, orgId }, true).names;
  const atom = canRestore
    ? kinClient.agents({ environmentId, orgId })
    : kinClient.leads({ environmentId, input: { orgId } });
  const result = useAtomValue(atom);
  const retire = useKinAgentRetire(environmentId);
  // What was last read stays up while a change is read again.
  const held = Option.getOrNull(AsyncResult.value(result));
  const lead = held?.leads.find((entry) => entry.agentId === agentId) ?? null;
  const isRetired = lead?.retired !== undefined;
  // A retired agent takes no changes; it is restored first.
  const canEdit = useAtomValue(kinClient.leadUpdate.permissionAtom(environmentId)) && !isRetired;
  const retireOffer =
    lead === null || held === null
      ? null
      : kinRetireOffer(lead, kinAgentGroups(held.leads).active.length);
  // Retiring the team agent first asks who teammates talk to instead.
  const nextChoices = held === null ? null : kinNextTeamAgentChoices(held, agentId);
  const contact =
    lead === null ? (held?.contacts?.find((entry) => entry.agentId === agentId) ?? null) : null;
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar
        title="Agent details"
        onClose={() => navigation.goBack()}
        actions={
          lead === null || !canEdit
            ? undefined
            : [
                {
                  accessibilityLabel: `Edit ${lead.name}`,
                  icon: "pencil",
                  onPress: () =>
                    navigation.navigate("KinLeadForm", { environmentId, orgId, agentId }),
                },
              ]
        }
      />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 20 }}
        >
          {lead !== null ? (
            <>
              <KinLeadProfileView
                lead={lead}
                working={working.has(lead.agentId)}
                names={names}
                access={
                  isRetired ? (
                    canRestore ? (
                      <ListSection footer={kinRestoreCopy(lead.name).detail}>
                        <ListActionRow
                          label="Restore agent"
                          icon="arrow.uturn.backward"
                          loading={retire.busy === lead.agentId}
                          onPress={() => retire.restore(lead)}
                        />
                      </ListSection>
                    ) : null
                  ) : (
                    <KinAgentReachSection environmentId={environmentId} lead={lead} />
                  )
                }
              />
              <KinAgentSections
                environmentId={environmentId}
                orgId={orgId}
                lead={lead}
                mute={
                  <KinLeadNotifications
                    environmentId={environmentId}
                    orgId={lead.orgId}
                    chatId={lead.ownerChatId}
                    pinnable={held?.teamAgentId !== agentId}
                  />
                }
              />
              <KinLeadClearChat
                environmentId={environmentId}
                orgId={lead.orgId}
                chatId={lead.ownerChatId}
                remembers={lead.name}
              />
              {!canRetire || isRetired || retireOffer === null ? null : retireOffer.offered ? (
                <ListSection>
                  {nextChoices === null ? (
                    <ListActionRow
                      label={KIN_RETIRE_ACTION}
                      icon="archivebox"
                      tone="danger"
                      loading={retire.busy === lead.agentId}
                      onPress={() => retire.retire(lead)}
                    />
                  ) : (
                    <Menu
                      title={KIN_RETIRE_NEXT_TEAM_AGENT}
                      accessibilityRole="button"
                      accessibilityLabel={KIN_RETIRE_ACTION}
                      actions={nextChoices.map((next) => ({ id: next.agentId, title: next.name }))}
                      onPressAction={({ nativeEvent }) => {
                        const next = nextChoices.find((one) => one.agentId === nativeEvent.event);
                        if (next !== undefined && retire.busy === null)
                          retire.retire(lead, undefined, next);
                      }}
                    >
                      <View pointerEvents="none" className="bg-grouped-card">
                        <ListRowLayout
                          label={KIN_RETIRE_ACTION}
                          icon="archivebox"
                          tone="danger"
                          disabled={retire.busy === lead.agentId || nextChoices.length === 0}
                        />
                      </View>
                    </Menu>
                  )}
                </ListSection>
              ) : (
                <Text textRole="footnote" className="px-4 text-foreground-muted">
                  {retireOffer.why}
                </Text>
              )}
              <Text textRole="footnote" className="px-4 text-foreground-muted">
                {KIN_AGENT_PAGE.setOnComputer}
              </Text>
            </>
          ) : contact !== null ? (
            <>
              <KinLeadContactView contact={contact} />
              <KinLeadNotifications
                environmentId={environmentId}
                orgId={contact.orgId}
                chatId={contact.chatId}
                pinnable={held?.teamAgentId !== agentId}
              />
              <KinLeadClearChat
                environmentId={environmentId}
                orgId={contact.orgId}
                chatId={contact.chatId}
                remembers={null}
              />
            </>
          ) : held === null && !AsyncResult.isFailure(result) ? (
            <View
              className="items-center py-12"
              accessible
              accessibilityRole="progressbar"
              accessibilityLabel="Loading agent"
            >
              <AppActivityIndicator />
            </View>
          ) : held === null ? (
            <EmptyState
              variant="plain"
              title={KIN_AGENT_PAGE.loadFailed}
              detail={KIN_CHECK_CONNECTION}
              action={
                <Button
                  tone="secondary"
                  label={KIN_RETRY}
                  onPress={() => appAtomRegistry.refresh(atom)}
                />
              }
            />
          ) : (
            <EmptyState
              variant="plain"
              title="Not one of your agents"
              detail="Only the person who set up an agent can see its details."
            />
          )}
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

/** Read at render: a mute only ends when its time passes, and a re-render reads it again. */
const mutedNow = (chat: KinChatSummary, personId: string) =>
  kinChatMuted(chat, new Set([personId]), Date.now());

/** The viewer's mute and pin for their chat with this lead; nothing until both are known. */
function KinLeadNotifications(props: {
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly chatId: KinChatId;
  /** The main agent's chat is always on top, so it offers no pin. */
  readonly pinnable: boolean;
}) {
  const { environmentId } = props;
  const host = useKinHostAt(environmentId);
  const inbox = useAtomValue(kinClient.inbox({ environmentId, input: {} }));
  const canMute = useAtomValue(kinClient.mute.permissionAtom(environmentId));
  const runMute = useAtomCommand(kinClient.mute, "Muting this chat");
  const canPin = useAtomValue(kinClient.pin.permissionAtom(environmentId)) && props.pinnable;
  const runPin = useAtomCommand(kinClient.pin, KIN_CHATS_PIN.failed);
  const { personId } = kinFeedViewer(
    host._tag === "host" && host.probe._tag === "ready" ? host.probe.orgs : null,
    props.orgId,
  );
  const chat =
    inbox._tag === "Success"
      ? inbox.value.value.chats.find((held) => held.chatId === props.chatId)
      : undefined;
  if (!canMute || chat === undefined || personId === null) return null;
  const muted = mutedNow(chat, personId);
  return (
    <ListSection title="Notifications">
      <KinWorkToggleRow
        label="Mute notifications"
        value={muted}
        onValueChange={(next) =>
          void runMute({ environmentId, input: { chatId: chat.chatId, muted: next } })
        }
      />
      {canPin ? (
        <KinWorkToggleRow
          label={KIN_CHATS_PIN.setting}
          description={KIN_CHATS_PIN.settingDetail}
          value={kinChatPinned(chat, new Set([personId]))}
          onValueChange={(next) =>
            void runPin({ environmentId, input: { chatId: chat.chatId, pinned: next } })
          }
        />
      ) : null}
    </ListSection>
  );
}

/** Empties the viewer's chat with this lead, once they confirm; the chat behind shows it. */
function KinLeadClearChat(props: {
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly chatId: KinChatId;
  /** The viewer's own lead, which keeps what it remembers; null for someone else's lead. */
  readonly remembers: string | null;
}) {
  const { environmentId } = props;
  const navigation = useNavigation();
  const host = useKinHostAt(environmentId);
  const inbox = useAtomValue(kinClient.inbox({ environmentId, input: {} }));
  const canClear = useAtomValue(kinClient.clear.permissionAtom(environmentId));
  const runClear = useAtomCommand(kinClient.clear, "Clearing this chat");
  const preview = useAtomCommand(kinClient.clearPreview, { reportFailure: false });
  const { personId } = kinFeedViewer(
    host._tag === "host" && host.probe._tag === "ready" ? host.probe.orgs : null,
    props.orgId,
  );
  const chat =
    inbox._tag === "Success"
      ? inbox.value.value.chats.find((held) => held.chatId === props.chatId)
      : undefined;
  // The host decides again on the call; this only hides what it would refuse.
  if (!canClear || chat === undefined || !kinOwnsDirectChat(chat.kind, chat.members, personId))
    return null;
  return (
    <ListSection>
      <ListActionRow
        label={KIN_CLEAR_CHAT_ACTION}
        icon="bubble.left"
        tone="danger"
        onPress={() =>
          // The confirm says what a doc keeps, so it opens once the host has said.
          void preview({ environmentId, input: { chatId: chat.chatId, preview: true } }).then(
            (asked) =>
              Dialog.confirm({
                title: KIN_CLEAR_CHAT_TITLE,
                message: kinClearChatBody(
                  props.remembers,
                  AsyncResult.isSuccess(asked) ? asked.value.keptFiles : undefined,
                  "unknown",
                ),
                confirmText: KIN_CLEAR_CHAT_ACTION,
                destructive: true,
                onConfirm: () =>
                  void runClear({ environmentId, input: { chatId: chat.chatId } }).then(
                    (result) => {
                      if (!AsyncResult.isSuccess(result)) return;
                      void kinWaiting.clearChat(environmentId, chat.chatId);
                      const kept = kinClearChatKept(result.value.keptFiles);
                      if (kept !== null) Dialog.alert(KIN_CLEAR_CHAT_DONE, kept);
                      navigation.goBack();
                    },
                  ),
              }),
          )
        }
      />
    </ListSection>
  );
}

/** A lead someone else set up, as a person let message it sees it. */
function KinLeadContactView({ contact }: { readonly contact: KinLeadContact }) {
  return (
    <>
      <View className="items-center gap-3 pt-2">
        <KinAvatar avatar={kinAgentAvatar(contact.agentId)} size="large" />
        <Text textRole="title" className="text-center font-t3-bold text-foreground">
          {contact.name}
        </Text>
      </View>
      <ListSection title="About" footer={kinLeadOwnerSeesLine(contact.ownerName)}>
        <View className="px-4 py-3">
          <Text textRole="body" selectable className="text-foreground">
            {kinLeadContactAbout(contact)}
          </Text>
        </View>
      </ListSection>
    </>
  );
}

/** Also drawn from fixtures in the component catalog. */
export function KinLeadProfileView({
  lead,
  working = false,
  names = null,
  access,
}: {
  readonly lead: KinLeadProfile;
  /** On a live run now, from the chat list (`kinWorkingAgents`). */
  readonly working?: boolean;
  /** Who a waiting task waits on is named from these, as Tasks names them. */
  readonly names?: KinWorkNames | null;
  /** The owner's "Who can message" section, placed under what it has in hand. */
  readonly access?: ReactNode;
}) {
  const charter = lead.charter.trim();
  const retired = lead.retired;
  const inHand = kinAgentInHand(lead.tracking);
  const detail = kinSentenceParts([
    kinAgentArea(lead),
    retired !== undefined
      ? kinRetiredWhenNow(retired.at)
      : lead.paused !== undefined
        ? "Paused"
        : working
          ? "Working now"
          : null,
  ]);
  return (
    <>
      <View className="items-center gap-3 pt-2">
        <KinAvatar avatar={kinAgentAvatar(lead.agentId)} size="large" />
        <View className="items-center gap-1">
          <Text textRole="title" className="text-center font-t3-bold text-foreground">
            {lead.name}
          </Text>
          {detail === null ? null : (
            <Text textRole="footnote" className="text-center text-foreground-muted">
              {detail}
            </Text>
          )}
        </View>
      </View>
      <ListSection title="Responsible for">
        <View className="px-4 py-3">
          <Text
            textRole="body"
            selectable
            className={charter === "" ? "text-foreground-muted" : "text-foreground"}
          >
            {charter === "" ? KIN_AGENT_PAGE.charterNone : charter}
          </Text>
        </View>
      </ListSection>
      <ListSection title={retired === undefined ? KIN_AGENT_PAGE.activity : "On hold"}>
        {inHand.length === 0 ? (
          <View className="px-4 py-3">
            <Text textRole="body" className="text-foreground-muted">
              {retired === undefined ? KIN_AGENT_PAGE.activityNone : KIN_AGENT_PAGE.nothingWaiting}
            </Text>
          </View>
        ) : (
          inHand.map((item, index) => (
            // Titles can repeat and items carry no id; the host's order is stable.
            // oxlint-disable-next-line react/no-array-index-key
            <View key={index} className={index === 0 ? undefined : "border-t border-border-subtle"}>
              <ListRowLayout
                label={item.title}
                description={kinLeadTrackingDetail(item, undefined, undefined, names) ?? undefined}
              />
            </View>
          ))
        )}
      </ListSection>
      {access}
    </>
  );
}
