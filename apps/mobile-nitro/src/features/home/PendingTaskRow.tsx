import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { Text, View } from "react-nitro-renderer";

import {
  holdQueuedChat,
  type PendingTask,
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
import { ENVIRONMENT_MACHINE_SYMBOLS } from "./ThreadListRow.tsx";

const TITLE_LINE_HEIGHT = 23;
const PROJECT_ICON_SIZE = 20;

/** apps/mobile's confirmation before a pending task leaves the outbox; delivery waits meanwhile. */
async function confirmDelete(task: PendingTask): Promise<boolean> {
  const release = holdQueuedChat(task.messageId);
  try {
    const confirmed = await confirmAlert({
      title: "Delete pending task?",
      message: `“${task.title}” has not been sent yet and will be removed from the outbox.`,
      confirmTitle: "Delete",
      destructive: true,
    });
    if (!confirmed) return false;
    if (await removeQueuedChat(task.messageId)) return true;
    alert("Could not delete pending task", "The task is being sent.");
    return false;
  } finally {
    release();
  }
}

async function openTask(task: PendingTask, environmentLabel: string | null) {
  if (task.failure !== undefined) {
    const index = await showAlert("Could not start thread", task.failure, [
      { title: "Cancel", style: "cancel" },
      { title: "Delete", style: "destructive" },
      { title: "Retry" },
    ]);
    if (index === 1) await confirmDelete(task);
    if (index === 2) await retryQueuedChat(task.messageId);
    return;
  }
  const index = await showAlert(
    task.title,
    environmentLabel === null
      ? "Sends when its environment reconnects."
      : `Sends when ${environmentLabel} reconnects.`,
    [
      { title: "OK", style: "cancel" },
      { title: "Delete", style: "destructive" },
    ],
  );
  if (index === 1) await confirmDelete(task);
}

/** apps/mobile's "Unsent" divider above the first pending task. */
function UnsentDivider() {
  const theme = useTheme();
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
      <Text fontSize={13} fontWeight="medium" color={theme.tertiary}>
        Unsent
      </Text>
      <View layout={{ flex: 1, height: 1 }} style={{ background: theme.border }} />
    </View>
  );
}

/**
 * apps/mobile's ThreadListV2PendingRow: a new thread still in the outbox, which sends when its
 * environment reconnects, or one the server refused, which waits for Retry or Delete.
 */
export function PendingTaskRow(props: {
  readonly task: PendingTask;
  readonly showDivider: boolean;
  readonly environmentLabel: string | null;
  readonly machine: EnvironmentMachineKind | undefined;
}) {
  const theme = useTheme();
  const { task } = props;
  const project = useAtomValue(
    environmentProjects.projectAtom({
      environmentId: task.environmentId,
      projectId: task.projectId,
    }),
  );
  const failed = task.failure !== undefined;
  const menu: MenuEntry[] = [
    ...(failed ? [{ id: "retry", title: "Retry", systemImage: "arrow.clockwise" }] : []),
    { id: "delete", title: "Delete", systemImage: "trash", destructive: true },
  ];
  const handleAction = (id: string): Promise<boolean> =>
    id === "retry" ? retryQueuedChat(task.messageId).then(() => true) : confirmDelete(task);

  const titleInset = project === null ? 0 : PROJECT_ICON_SIZE + 8;
  const row = (
    <Pressable
      onPress={() => void openTask(task, props.environmentLabel)}
      style={{ background: theme.screen }}
    >
      <View layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 10, paddingBottom: 10 }}>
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
              />
            </View>
          )}
          <Text
            fontSize={16}
            lineHeight={TITLE_LINE_HEIGHT}
            fontWeight="medium"
            color={theme.foreground}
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
              <Icon name="exclamationmark.circle" size={13} color={theme.danger} />
              <Text fontSize={13} fontWeight="bold" color={theme.danger}>
                Failed
              </Text>
            </View>
          ) : null}
        </View>
        <Text
          fontSize={13}
          color={failed ? theme.danger : theme.tertiary}
          numberOfLines={failed ? 2 : 1}
          layout={{ marginTop: 4, marginLeft: titleInset }}
        >
          {task.failure ?? "Sends on reconnect"}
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
                color={theme.tertiary}
              />
            ) : null}
            <Text fontSize={13} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
              {[task.branch, props.environmentLabel].filter((part) => part !== null).join("  ·  ")}
            </Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );

  return (
    <View>
      {props.showDivider ? <UnsentDivider /> : null}
      <SwipeActions
        actions={[
          {
            id: "delete",
            title: "Delete",
            accessibilityLabel: `Delete ${task.title}`,
            systemImage: "trash",
            tone: "danger",
          },
        ]}
        resetKey={`${task.key}:${task.failure ?? ""}`}
        background={theme.screen}
        onAction={handleAction}
      >
        <ContextMenu items={menu} onSelect={(id) => void handleAction(id)}>
          {row}
        </ContextMenu>
      </SwipeActions>
    </View>
  );
}
