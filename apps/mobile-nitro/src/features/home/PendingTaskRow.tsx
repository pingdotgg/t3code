import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useMemo, useSyncExternalStore } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import { clearDraftAttachments, draftAttachmentsAtom } from "../../state/composerAttachments.ts";
import { clearComposerDraft, dictatedChatsAtom } from "../../state/composerDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { type NewChatDraft, newChatDraftAtom, resetNewChat } from "../../state/newChat.ts";
import { Waveform } from "../voice/Waveform.tsx";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import { resolveVoiceComposerPresentation } from "../voice/voiceInputPresentation.ts";
import {
  holdQueuedChat,
  type PendingTask,
  pendingTasksAtom,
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
import { ENVIRONMENT_MACHINE_SYMBOLS, themeRowStyles } from "./ThreadListRow.tsx";

const TITLE_LINE_HEIGHT = 23;
const PROJECT_ICON_SIZE = 20;

export type ListedTask =
  | PendingTask
  | (Pick<PendingTask, "key" | "title" | "environmentId" | "projectId" | "branch"> & {
      readonly draft: NewChatDraft;
      readonly recording: boolean;
      readonly failure?: never;
    });

const voiceDraftsAtom = Atom.make((get) =>
  get(dictatedChatsAtom).map((draft) => ({
    ...draft,
    hasRecording: get(draftAttachmentsAtom(draft.key)).some(
      (file) => voiceMessageDuration(file) !== null,
    ),
  })),
);

export function usePendingTasks(): ReadonlyArray<ListedTask> {
  const m = useMessages();
  const queued = useAtomValue(pendingTasksAtom);
  const chats = useAtomValue(voiceDraftsAtom);
  const { subscribe, getSnapshot } = globalVoiceSession;
  const ownerKey = useSyncExternalStore(subscribe, () => getSnapshot().ownerKey);
  const state = useSyncExternalStore(subscribe, () => getSnapshot().state);
  const rawAudio = useSyncExternalStore(subscribe, () => getSnapshot().rawAudio);
  const status =
    rawAudio && state.phase === "transcribing"
      ? m(msg("Saving…"))
      : state.phase === "recording" ||
          state.phase === "transcribing" ||
          state.phase === "post-processing"
        ? resolveVoiceComposerPresentation(state, m).statusLabel
        : null;
  return useMemo(() => {
    const rows: ListedTask[] = [];
    for (const { key, chat, text, hasRecording } of chats) {
      const title =
        (ownerKey === key ? status : null) ??
        (text.trim().split("\n", 1)[0] || (hasRecording ? m(msg("Audio")) : null));
      if (!chat.projectId || !chat.environmentId || !title) continue;
      rows.push({
        draft: chat,
        recording: ownerKey === key && state.phase === "recording",
        key: `draft-task:${key}`,
        title,
        environmentId: chat.environmentId,
        projectId: chat.projectId,
        branch: chat.workspaceMode === "local" ? null : chat.baseBranch,
      });
    }
    return rows.length ? [...rows, ...queued] : queued;
  }, [chats, ownerKey, queued, state.phase, status, m]);
}

const RECORDING_WIDTH = 63;
const RECORDING_HEIGHT = 14;

function RecordingDraftTitle({ label }: { label: string }) {
  const { subscribe, getSnapshot } = globalVoiceSession;
  const levels = useSyncExternalStore(subscribe, () => getSnapshot().levels);
  return (
    <View layout={{ flex: 1, height: TITLE_LINE_HEIGHT }}>
      {/* Keep the native label for screen readers while the bars replace its visible text. */}
      <Text color="transparent" lineHeight={TITLE_LINE_HEIGHT} numberOfLines={1}>
        {label}
      </Text>
      <View
        layout={{
          position: "absolute",
          top: 0,
          left: 0,
          width: RECORDING_WIDTH,
          height: TITLE_LINE_HEIGHT,
        }}
      >
        <Waveform
          levels={levels}
          width={RECORDING_WIDTH}
          height={RECORDING_HEIGHT}
          top={(TITLE_LINE_HEIGHT - RECORDING_HEIGHT) / 2}
        />
      </View>
    </View>
  );
}

/** apps/mobile's confirmation before a pending task leaves the outbox; delivery waits meanwhile. */
async function confirmDelete(task: ListedTask): Promise<boolean> {
  if ("draft" in task) {
    const key = scopedThreadKey({
      environmentId: task.environmentId,
      threadId: task.draft.threadId,
    });
    const release = globalVoiceSession.holdPendingSend(key);
    try {
      const confirmed = await confirmAlert({
        title: mNow(msg("Discard draft?")),
        message: mNow(msg`“${{ title: task.title }}” will be removed.`),
        confirmTitle: mNow(msg({ context: "verb, discards a draft" })`Discard`),
        destructive: true,
      });
      if (!confirmed) return false;
      globalVoiceSession.cancel(key);
      clearComposerDraft(key);
      clearDraftAttachments(key, task.environmentId);
      resetNewChat(task.draft);
      return true;
    } finally {
      release();
    }
  }
  const release = holdQueuedChat(task.messageId);
  try {
    const confirmed = await confirmAlert({
      title: mNow(msg("Delete pending task?")),
      message: mNow(
        msg`“${{ title: task.title }}” has not been sent yet and will be removed from the outbox.`,
      ),
      confirmTitle: mNow(msg({ context: "verb, deletes a pending task" })`Delete`),
      destructive: true,
    });
    if (!confirmed) return false;
    if (await removeQueuedChat(task.messageId)) return true;
    alert(mNow(msg("Could not delete pending task")), mNow(msg("The task is being sent.")));
    return false;
  } finally {
    release();
  }
}

async function openTask(task: PendingTask, environmentLabel: string | null) {
  if (task.failure !== undefined) {
    const index = await showAlert(mNow(msg("Could not start thread")), task.failure, [
      { title: mNow(msg("Cancel")), style: "cancel" },
      {
        title: mNow(msg({ context: "verb, deletes a pending task" })`Delete`),
        style: "destructive",
      },
      { title: mNow(msg("Retry")) },
    ]);
    if (index === 1) await confirmDelete(task);
    if (index === 2) await retryQueuedChat(task.messageId);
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
    ],
  );
  if (index === 1) await confirmDelete(task);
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
 * environment reconnects, or one the server refused, which waits for Retry or Delete.
 */
export function PendingTaskRow(props: {
  readonly task: ListedTask;
  readonly showDivider: boolean;
  readonly environmentLabel: string | null;
  readonly machine: EnvironmentMachineKind | undefined;
  /** Projects whose icons the row tries, in order, when its own checkout has none. */
  readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
  /** On the split view's drawer surface: an inset rounded card, like the thread rows. */
  readonly sidebarPane?: boolean;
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
  const failed = task.failure !== undefined;
  const menu: MenuEntry[] = [
    ...(failed ? [{ id: "retry", title: m(msg("Retry")), systemImage: "arrow.clockwise" }] : []),
    {
      id: "delete",
      title: m(msg({ context: "verb, thread action" })`Delete`),
      systemImage: "trash",
      destructive: true,
    },
  ];
  const handleAction = (id: string): Promise<boolean> => {
    return id === "retry" && !("draft" in task)
      ? retryQueuedChat(task.messageId).then(() => true)
      : confirmDelete(task);
  };

  const titleInset = project === null ? 0 : PROJECT_ICON_SIZE + 8;
  const row = (
    <Pressable
      onPress={() => {
        if ("draft" in task) {
          appAtomRegistry.set(newChatDraftAtom, task.draft);
          openNewChatWithDraft();
        } else void openTask(task, props.environmentLabel);
      }}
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
          {"draft" in task && task.recording ? (
            <RecordingDraftTitle label={task.title} />
          ) : (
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
          )}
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
          {"draft" in task ? project?.title : (task.failure ?? m(msg("Sends on reconnect")))}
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
              <Icon
                name={ENVIRONMENT_MACHINE_SYMBOLS[props.machine]}
                size={13}
                color={tone.tertiary}
              />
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
    </Pressable>
  );

  return (
    <View>
      {props.showDivider ? <UnsentDivider sidebarPane={sidebarPane} /> : null}
      <SwipeActions
        actions={[
          {
            id: "delete",
            title: m(msg({ context: "verb, thread action" })`Delete`),
            accessibilityLabel: m(msg`Delete ${{ title: task.title }}`),
            systemImage: "trash",
            tone: "danger",
          },
        ]}
        resetKey={`${task.key}:${task.failure ?? ""}`}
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
