import type { LanGroupId, LanGroupMessage, LanGroupSnapshot } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { getClientSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { hasNotificationSound, playNotificationSound } from "../../threadNotifications";
import { type MyTurn, myTurns } from "../board/lanGroupBoard.logic";
import { mentionsMember } from "../client/reduce";
import { watchLanGroup } from "./groupStreams";
import { LanGroupToastViewport, lanGroupToastManager } from "./LanGroupMessageToasts";
import {
  addToBurst,
  type AlertBurst,
  isCatchingUp,
  isViewingGroup,
  messageSnippet,
  newMessageFromOther,
  nextLiveSince,
  planMessageAlert,
  requestMessageFocus,
} from "./mentionAlerts";
import { isMentionsOnly } from "./mentionsOnly";
import { actorName } from "./names";

const ALERTED_KEPT = 200;
// Shared by every mounted watcher, so one message alerts once; the oldest are forgotten.
const alerted = new Set<string>();
// Each group's messages that are being shown as one alert.
const bursts = new Map<LanGroupId, AlertBurst>();

function firstAlert(key: string): boolean {
  if (alerted.has(key)) return false;
  alerted.add(key);
  if (alerted.size > ALERTED_KEPT) alerted.delete(alerted.values().next().value!);
  return true;
}

function showDesktop(title: string, body: string, tag: string, onClick: () => void) {
  try {
    const notification = new Notification(title, { body, tag, silent: true });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      onClick();
    });
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
  }
}

function alertMessage(
  groupId: LanGroupId,
  snapshot: LanGroupSnapshot,
  message: LanGroupMessage,
  open: (groupId: LanGroupId) => void,
) {
  if (!firstAlert(`${groupId}:${message.id}`)) return;
  const mention = mentionsMember(message, snapshot.me);
  // A progress card's first post is the task moving on, like its later updates.
  if (!mention && (message.card?.type === "task-progress" || isMentionsOnly(groupId))) return;
  const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
  const plan = planMessageAlert({
    mode,
    inAppEnabled: inAppNotificationsEnabled,
    focused: document.visibilityState === "visible" && document.hasFocus(),
    viewingThisGroup: isViewingGroup(groupId),
    desktopPermitted: typeof Notification !== "undefined" && Notification.permission === "granted",
  });
  if (!plan.sound && plan.show === null) return;

  const burst = mention ? null : addToBurst(bursts.get(groupId), message.id, Date.now());
  if (burst !== null) bursts.set(groupId, burst);
  const merged = burst !== null && burst.count > 1;
  if (plan.sound && !merged) {
    void playNotificationSound("input", () =>
      hasNotificationSound(getClientSettings().notificationMode),
    );
  }
  const sender = actorName(snapshot.members, message.author);
  const group = snapshot.group.name;
  const snippet = messageSnippet(message, m);
  const body = merged ? `${sender}: ${snippet}` : snippet;
  const focusId = burst?.firstMessageId ?? message.id;
  const show = () => {
    requestMessageFocus(groupId, focusId);
    open(groupId);
  };

  if (plan.show === "toast") {
    lanGroupToastManager.add({
      id:
        burst === null ? `mention:${groupId}:${message.id}` : `${groupId}:${burst.firstMessageId}`,
      title: mention
        ? m(msg("{name} mentioned you", { name: sender }))
        : merged
          ? m(
              msg("{count, plural, one {{count} new message} other {{count} new messages}}", {
                count: burst.count,
              }),
            )
          : sender,
      description: body,
      data: { mention, groupName: group, onOpen: show },
      ...(burst === null
        ? {}
        : {
            // A closed toast ends the burst; the next message pops a new one.
            onClose: () => {
              if (bursts.get(groupId)?.firstMessageId === burst.firstMessageId) {
                bursts.delete(groupId);
              }
            },
          }),
    });
    return;
  }
  if (plan.show !== "desktop") return;
  showDesktop(
    mention
      ? m(msg("{name} mentioned you in {group}", { name: sender, group }))
      : merged
        ? m(
            msg(
              "{count, plural, one {{count} new message in {group}} other {{count} new messages in {group}}}",
              { count: burst.count, group },
            ),
          )
        : m(msg("{name} in {group}", { name: sender, group })),
    body,
    mention ? `lan-group-mention:${groupId}` : `lan-group:${groupId}`,
    show,
  );
}

/** It became my turn on a task (my AI waits for my yes, or my review is ready): one alert. */
function alertTurn(
  groupId: LanGroupId,
  snapshot: LanGroupSnapshot,
  turn: MyTurn,
  open: (groupId: LanGroupId) => void,
) {
  if (!firstAlert(`${groupId}:${turn.key}`)) return;
  const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
  const plan = planMessageAlert({
    mode,
    inAppEnabled: inAppNotificationsEnabled,
    focused: document.visibilityState === "visible" && document.hasFocus(),
    viewingThisGroup: isViewingGroup(groupId),
    desktopPermitted: typeof Notification !== "undefined" && Notification.permission === "granted",
  });
  if (!plan.sound && plan.show === null) return;
  if (plan.sound) {
    void playNotificationSound("input", () =>
      hasNotificationSound(getClientSettings().notificationMode),
    );
  }
  const title = turn.task.title;
  const body =
    turn.kind === "approve"
      ? m(msg("Accept “{title}” for your AI", { title }))
      : m(msg("Review “{title}”", { title }));
  const card = snapshot.messages.find(
    (message) => message.card?.type === "task-progress" && message.card.taskId === turn.task.id,
  );
  const show = () => {
    if (card !== undefined) requestMessageFocus(groupId, card.id);
    open(groupId);
  };
  if (plan.show === "toast") {
    lanGroupToastManager.add({
      id: `turn:${groupId}:${turn.key}`,
      title: snapshot.group.name,
      description: body,
      data: { mention: true, groupName: snapshot.group.name, onOpen: show },
    });
  } else if (plan.show === "desktop") {
    showDesktop(snapshot.group.name, body, `lan-group-turn:${turn.key}`, show);
  }
}

function GroupMessageWatcher({
  groupId,
  onOpen,
}: {
  readonly groupId: LanGroupId;
  readonly onOpen: (groupId: LanGroupId) => void;
}) {
  const open = useEffectEvent((id: LanGroupId) => onOpen(id));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the group's shared stream open to raise message alerts while the app runs
  useEffect(() => {
    let liveSince: number | null = null;
    // My turns as last seen; null until the first view, whose turns are not news.
    let turns: ReadonlySet<string> | null = null;
    return watchLanGroup(groupId, {
      onView: (view, item, previous) => {
        const now = Date.now();
        liveSince = nextLiveSince(liveSince, view, item, now);
        const catchingUp = isCatchingUp(liveSince, now);
        const message = item === null ? null : newMessageFromOther(previous, item);
        if (message !== null && view.snapshot !== null && !catchingUp) {
          alertMessage(groupId, view.snapshot, message, open);
        }
        if (view.snapshot === null) return;
        const current = myTurns(view.snapshot);
        if (turns !== null && !catchingUp) {
          for (const turn of current) {
            if (!turns.has(turn.key)) alertTurn(groupId, view.snapshot, turn, open);
          }
        }
        turns = new Set(current.map((turn) => turn.key));
      },
    });
  }, [groupId]);
  return null;
}

/**
 * New messages from others: nothing for the group on screen, else a bottom-right toast or a
 * desktop notification as the notification settings allow; one per @ of me, one per run of other
 * messages, one when a task becomes mine to accept or review. Caught-up messages after a
 * reconnect only count as unread.
 */
export function LanGroupMentionNotifier({
  groupIds,
  onOpen,
}: {
  readonly groupIds: ReadonlyArray<LanGroupId>;
  readonly onOpen: (groupId: LanGroupId) => void;
}) {
  return (
    <>
      {groupIds.map((groupId) => (
        <GroupMessageWatcher key={groupId} groupId={groupId} onOpen={onOpen} />
      ))}
      <LanGroupToastViewport />
    </>
  );
}
