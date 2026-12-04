import type { LanGroupId, LanGroupMessage, LanGroupSnapshot } from "@t3tools/contracts";
import { AtSignIcon } from "lucide-react";
import { msg } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { toastManager } from "../../components/ui/toast";
import { getClientSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { hasNotificationSound, playNotificationSound } from "../../threadNotifications";
import { watchLanGroup } from "./groupStreams";
import {
  isViewingChat,
  newMentionOfMe,
  planMentionAlert,
  requestMessageFocus,
} from "./mentionAlerts";
import { actorName } from "./names";

const PREVIEW_LENGTH = 140;
const ALERTED_KEPT = 200;
// Shared by every mounted watcher, so one message alerts once; the oldest are forgotten.
const alerted = new Set<string>();

function firstAlert(key: string): boolean {
  if (alerted.has(key)) return false;
  alerted.add(key);
  if (alerted.size > ALERTED_KEPT) alerted.delete(alerted.values().next().value!);
  return true;
}

function alertMention(
  groupId: LanGroupId,
  snapshot: LanGroupSnapshot,
  message: LanGroupMessage,
  open: (groupId: LanGroupId) => void,
) {
  if (!firstAlert(`${groupId}:${message.id}`)) return;
  const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
  const show = () => {
    requestMessageFocus(groupId, message.id);
    open(groupId);
  };
  const plan = planMentionAlert({
    mode,
    inAppEnabled: inAppNotificationsEnabled,
    focused: document.visibilityState === "visible" && document.hasFocus(),
    viewingThisChat: isViewingChat(groupId),
    desktopPermitted: typeof Notification !== "undefined" && Notification.permission === "granted",
  });
  if (plan.sound) {
    void playNotificationSound("input", () =>
      hasNotificationSound(getClientSettings().notificationMode),
    );
  }
  const title = m(
    msg("{name} mentioned you in {group}", {
      name: actorName(snapshot.members, message.author),
      group: snapshot.group.name,
    }),
  );
  const body =
    message.text.length > PREVIEW_LENGTH
      ? `${message.text.slice(0, PREVIEW_LENGTH)}…`
      : message.text;
  if (plan.show === "toast") {
    const toastId = toastManager.add({
      type: "info",
      title,
      description: body,
      data: {
        hideCopyButton: true,
        leadingIcon: <AtSignIcon aria-hidden className="size-4 text-info-foreground" />,
      },
      actionProps: {
        children: m(msg("Open chat", { $context: "button, opens the LAN group's chat" })),
        onClick: () => {
          toastManager.close(toastId);
          show();
        },
      },
    });
    return;
  }
  if (plan.show !== "desktop") return;
  try {
    const notification = new Notification(title, {
      body,
      tag: `lan-group:${groupId}`,
      silent: true,
    });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      show();
    });
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
  }
}

function GroupMentionWatcher({
  groupId,
  onOpen,
}: {
  readonly groupId: LanGroupId;
  readonly onOpen: (groupId: LanGroupId) => void;
}) {
  const open = useEffectEvent((id: LanGroupId) => onOpen(id));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the group's shared stream open to raise @ alerts while the app runs
  useEffect(
    () =>
      watchLanGroup(groupId, {
        onView: (view, item, previous) => {
          const message = item === null ? null : newMentionOfMe(previous, item);
          if (message !== null && view.snapshot !== null) {
            alertMention(groupId, view.snapshot, message, open);
          }
        },
      }),
    [groupId],
  );
  return null;
}

/**
 * Raises an alert when someone @-mentions me in any of these groups: nothing on the chat I am
 * looking at, else a toast or a desktop notification as the notification settings allow.
 * Clicking either opens the group's chat at that message.
 */
export function LanGroupMentionNotifier({
  groupIds,
  onOpen,
}: {
  readonly groupIds: ReadonlyArray<LanGroupId>;
  readonly onOpen: (groupId: LanGroupId) => void;
}) {
  return groupIds.map((groupId) => (
    <GroupMentionWatcher key={groupId} groupId={groupId} onOpen={onOpen} />
  ));
}
