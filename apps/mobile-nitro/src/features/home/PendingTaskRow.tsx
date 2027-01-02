import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import { clearDraftAttachments } from "../../state/composerAttachments.ts";
import { clearComposerDraft, forgetNewChatTarget } from "../../state/composerDrafts.ts";
import { editQueuedChat, newChatDraftAtom, type PendingTask } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { clearReviewComments } from "../../state/reviewComments.ts";
import {
  holdQueuedChat,
  queuedChatDelivery,
  removeQueuedChat,
  retryQueuedChat,
} from "../../state/threadOutbox.ts";
import { environmentProjects } from "../../state/threads.ts";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert, showAlert } from "../../ui/uikit.ts";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import { ThreadJumpHintBadge } from "../keyboard/ThreadJumpHintBadge.tsx";
import { themeRowStyles } from "./ThreadListRow.tsx";

const TITLE_LINE_HEIGHT = 23;
const PROJECT_ICON_SIZE = 20;

/** apps/mobile's confirmation before a pending task leaves the outbox; delivery waits meanwhile. */
async function confirmDelete(task: PendingTask): Promise<boolean> {
  if ("draft" in task) {
    const confirmed = await confirmAlert({
      title: mNow(msg("Discard draft?")),
      message: mNow(msg`“${{ title: task.title }}” will be removed.`),
      confirmTitle: mNow(msg({ context: "verb, discards a draft" })`Discard`),
      destructive: true,
    });
    if (!confirmed) return false;
    globalVoiceSession.cancel(task.draftKey);
    clearComposerDraft(task.draftKey);
    forgetNewChatTarget(task.draftKey);
    clearDraftAttachments(task.draftKey, task.environmentId);
    clearReviewComments({ environmentId: task.environmentId, threadId: task.draft.threadId });
    return true;
  }
  const release = holdQueuedChat(task.messageId);
  if (release === null) return false;
  try {
    const delivery = queuedChatDelivery(task);
    if (delivery === "unsent") {
      const confirmed = await confirmAlert({
        title: mNow(msg("Delete pending task?")),
        message: mNow(
          msg`“${{ title: task.title }}” has not been sent yet and will be removed from the outbox.`,
        ),
        confirmTitle: mNow(msg({ context: "verb, deletes a pending task" })`Delete`),
        destructive: true,
      });
      if (!confirmed) return false;
    }
    const removed = delivery === "sending" ? delivery : await removeQueuedChat(task);
    if (removed === "sending") {
      alert(mNow(msg("Could not delete pending task")), mNow(msg("The task is being sent.")));
      return false;
    }
    if (delivery === "sent" || removed === "sent")
      alert(task.title, mNow(msg("The task had already been sent.")));
    return true;
  } catch (error) {
    alert(
      mNow(msg("Could not delete pending task")),
      error instanceof Error
        ? (errorDisplayMessage(error, mNow) ?? error.message)
        : mNow(msg("An error occurred.")),
    );
    return false;
  } finally {
    release();
  }
}

type QueuedTask = Exclude<PendingTask, { readonly draft: unknown }>;

async function editTask(task: QueuedTask): Promise<void> {
  try {
    const delivery = await editQueuedChat(task);
    if (delivery === "unsent") openNewChatWithDraft();
    else if (delivery === "sent") alert(task.title, mNow(msg("The task had already been sent.")));
    else if (delivery === "sending") alert(task.title, mNow(msg("The task is being sent.")));
  } catch (error) {
    alert(
      mNow(msg("Could not save task")),
      error instanceof Error
        ? (errorDisplayMessage(error, mNow) ?? error.message)
        : mNow(msg("An error occurred.")),
    );
  }
}

export async function openPendingTask(task: PendingTask, environmentLabel: string | null) {
  if ("draft" in task) {
    appAtomRegistry.set(newChatDraftAtom, task.draft);
    openNewChatWithDraft();
    return;
  }
  if (task.failure !== undefined) {
    const index = await showAlert(mNow(msg("Could not start thread")), task.failure, [
      { title: mNow(msg("Cancel")), style: "cancel" },
      {
        title: mNow(msg({ context: "verb, deletes a pending task" })`Delete`),
        style: "destructive",
      },
      { title: mNow(msg({ context: "verb, edits a pending task" })`Edit`) },
      { title: mNow(msg("Retry")) },
    ]);
    if (index === 1) await confirmDelete(task);
    if (index === 2) await editTask(task);
    if (index === 3) await retryQueuedChat(task.messageId);
    return;
  }
  const index = await showAlert(
    task.title,
    environmentLabel === null
      ? mNow(msg("Sends when its environment reconnects."))
      : mNow(msg`Sends when ${{ environment: environmentLabel }} reconnects.`),
    [
      { title: mNow(msg("OK")), style: "cancel" },
      {
        title: mNow(msg({ context: "verb, deletes a pending task" })`Delete`),
        style: "destructive",
      },
      // After a send that may have arrived, an edited copy could start a second thread.
      ...(task.attempted
        ? []
        : [{ title: mNow(msg({ context: "verb, edits a pending task" })`Edit`) }]),
    ],
  );
  if (index === 1) await confirmDelete(task);
  if (index === 2) await editTask(task);
}

/** apps/mobile's "Unsent" divider above the first pending task. */
function UnsentDivider(props: { readonly sidebarPane: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        marginTop: 8,
        marginBottom: 2,
        paddingLeft: 20,
        paddingRight: 20,
      }}
    >
      <Text
        fontSize={13}
        fontWeight="medium"
        color={props.sidebarPane ? theme.drawerForegroundMuted : theme.tertiary}
      >
        {m(msg({ context: "section of tasks not yet sent" })`Unsent`)}
      </Text>
      <View
        layout={{ flex: 1, height: 1 }}
        style={{ background: props.sidebarPane ? theme.drawerBorder : theme.border }}
      />
    </View>
  );
}

/**
 * apps/mobile's ThreadListPendingRow: a new thread still in the outbox, which sends when its
 * environment reconnects, or one the server refused, which waits for Retry, Edit or Delete.
 */
export function PendingTaskRow(props: {
  readonly task: PendingTask;
  readonly showDivider: boolean;
  readonly environmentLabel: string | null;
  readonly machine: EnvironmentMachineKind | undefined;
  /** Projects whose icons the row tries, in order, when its own checkout has none. */
  readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
  /** On the split view's drawer surface: an inset rounded card, like the thread rows. */
  readonly sidebarPane?: boolean;
  /** The thread jump shortcut, while its modifier is held. */
  readonly jumpHint?: string | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { task } = props;
  const sidebarPane = props.sidebarPane === true;
  const rowStyles = themeRowStyles(theme);
  const tone = sidebarPane ? rowStyles.sidebarTone : rowStyles.screenTone;
  const project = useAtomValue(
    environmentProjects.projectAtom({
      environmentId: task.environmentId,
      projectId: task.projectId,
    }),
  );
  const isDraft = "draft" in task;
  const failed = !isDraft && task.failure !== undefined;
  const deleteLabel = isDraft
    ? m(msg({ context: "verb, thread action" })`Discard`)
    : m(msg({ context: "verb, thread action" })`Delete`);
  const menu: MenuEntry[] = [
    ...(failed ? [{ id: "retry", title: m(msg("Retry")), systemImage: "arrow.clockwise" }] : []),
    ...(isDraft || task.attempted
      ? []
      : [
          {
            id: "edit",
            title: m(msg({ context: "verb, edits a pending task" })`Edit`),
            systemImage: "square.and.pencil",
          },
        ]),
    {
      id: "delete",
      title: deleteLabel,
      systemImage: "trash",
      destructive: true,
    },
  ];
  const handleAction = async (id: string): Promise<boolean> => {
    if (id === "edit" && !isDraft) {
      await editTask(task);
      return true;
    }
    return id === "retry" && failed ? retryQueuedChat(task.messageId) : confirmDelete(task);
  };

  const titleInset = project === null ? 0 : PROJECT_ICON_SIZE + 8;
  const row = (
    <Pressable
      onPress={() => void openPendingTask(task, props.environmentLabel)}
      style={sidebarPane ? rowStyles.sidebarBg : rowStyles.screenBg}
    >
      <View
        layout={{
          paddingLeft: sidebarPane ? 12 : 20,
          paddingRight: sidebarPane ? 12 : 20,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
          {project === null ? null : (
            <View layout={{ height: TITLE_LINE_HEIGHT, justifyContent: "center" }}>
              <ProjectFavicon
                environmentId={task.environmentId}
                projectTitle={project.title}
                workspaceRoot={project.workspaceRoot}
                faviconPath={project.faviconPath}
                projectIcon={project.projectIcon}
                size={PROJECT_ICON_SIZE}
                {...(props.projectIconFallbacks === undefined
                  ? {}
                  : { fallbackProjects: props.projectIconFallbacks })}
              />
            </View>
          )}
          <Text
            fontSize={16}
            lineHeight={TITLE_LINE_HEIGHT}
            fontWeight="medium"
            color={tone.foreground}
            numberOfLines={2}
            layout={{ flex: 1 }}
          >
            {task.title}
          </Text>
          {failed ? (
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                minHeight: TITLE_LINE_HEIGHT,
              }}
            >
              <Icon name="exclamationmark.circle.fill" size={13} color={theme.danger} />
              <Text fontSize={13} fontWeight="bold" color={theme.danger}>
                {m(msg({ context: "thread status" })`Failed`)}
              </Text>
            </View>
          ) : null}
        </View>
        <Text
          fontSize={13}
          color={failed ? theme.danger : tone.tertiary}
          numberOfLines={failed ? 2 : 1}
          layout={{ marginTop: 4, marginLeft: titleInset }}
        >
          {isDraft ? m(msg("Draft")) : (task.failure ?? m(msg("Sends on reconnect")))}
        </Text>
        {task.branch !== null || props.environmentLabel !== null ? (
          <View
            layout={{
              marginTop: 4,
              marginLeft: titleInset,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
            }}
          >
            {props.environmentLabel !== null && props.machine !== undefined ? (
              <Icon name={MACHINE_SYMBOLS[props.machine]} size={13} color={tone.tertiary} />
            ) : null}
            <Text
              fontSize={13}
              color={tone.muted}
              numberOfLines={1}
              iosRenderer="label"
              layout={{ flexShrink: 1 }}
            >
              {[task.branch, props.environmentLabel].filter((part) => part !== null).join("  ·  ")}
            </Text>
          </View>
        ) : null}
      </View>
      {props.jumpHint ? <ThreadJumpHintBadge label={props.jumpHint} /> : null}
    </Pressable>
  );

  return (
    <View>
      {props.showDivider ? <UnsentDivider sidebarPane={sidebarPane} /> : null}
      <SwipeActions
        actions={[
          {
            id: "delete",
            title: deleteLabel,
            accessibilityLabel: isDraft
              ? m(msg`Discard ${{ title: task.title }}`)
              : m(msg`Delete ${{ title: task.title }}`),
            systemImage: "trash",
            tone: "danger",
          },
        ]}
        resetKey={`${task.key}:${failed ? task.failure : ""}`}
        background={sidebarPane ? theme.drawer : theme.screen}
        {...(sidebarPane
          ? { layout: { marginLeft: 8, marginRight: 8 }, style: rowStyles.sidebarSwipe }
          : {})}
        onAction={handleAction}
      >
        <ContextMenu items={menu} onSelect={(id) => void handleAction(id)}>
          {row}
        </ContextMenu>
      </SwipeActions>
    </View>
  );
}
