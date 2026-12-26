import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Task } from "@t3tools/tasks-contracts/v1";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CircleAlertIcon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { InlineButton } from "../../../../apps/web/src/components/ui/button.tsx";
import { toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import { getClientSettings } from "../../../../apps/web/src/hooks/useSettings.ts";
import {
  NotificationButton,
  NotificationCard,
} from "../../../../apps/web/src/sidebarNotifications/NotificationCard.tsx";
import { usePrimaryEnvironmentId } from "../../../../apps/web/src/state/environments.ts";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "../../../../apps/web/src/threadNotifications.ts";
import {
  readTasksWebAccess,
  readTasksWebClient,
  useTasksWebAccessRevision,
} from "../environmentApi.ts";
import { openTaskInPanel } from "../ui/openTask.ts";
import { taskKey } from "../ui/shared.ts";

const WAITING_GRACE_MS = 60_000;
const DISMISSED_STORAGE_KEY = "cue:waiting-tasks-dismissed:v1";
const TOASTED_STORAGE_KEY = "cue:waiting-tasks-toasted:v1";
const MAX_STORED_KEYS = 200;

const WAITING_SEVERITY_BY_STATUS: Readonly<Record<string, "error" | "warning">> = {
  blocked: "error",
  failed: "error",
  "needs you": "warning",
  "to verify": "warning",
};

export interface WaitingTaskNotice {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly task: Task;
  readonly severity: "error" | "warning";
}

const dismissedListeners = new Set<() => void>();
let cachedDismissed: ReadonlySet<string> | null = null;
let cachedToasted: Set<string> | null = null;
const activeToastIds = new Map<string, string>();

function readKeySet(storageKey: string): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(storageKey);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((entry): entry is string => typeof entry === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function writeKeySet(storageKey: string, keys: ReadonlySet<string>) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify([...keys].slice(-MAX_STORED_KEYS)));
  } catch {
    // Ignore storage quota errors; in-memory state still tracks this session.
  }
}

function readDismissed(): ReadonlySet<string> {
  if (cachedDismissed !== null) return cachedDismissed;
  cachedDismissed = readKeySet(DISMISSED_STORAGE_KEY);
  return cachedDismissed;
}

function addDismissed(keys: ReadonlyArray<string>) {
  if (keys.length === 0) return;
  const next = new Set([...readDismissed(), ...keys].slice(-MAX_STORED_KEYS));
  cachedDismissed = next;
  writeKeySet(DISMISSED_STORAGE_KEY, next);
  for (const key of keys) {
    const toastId = activeToastIds.get(key);
    if (toastId !== undefined) {
      toastManager.close(toastId);
      activeToastIds.delete(key);
    }
  }
  for (const listener of dismissedListeners) listener();
}

function readToasted(): Set<string> {
  if (cachedToasted !== null) return cachedToasted;
  cachedToasted = readKeySet(TOASTED_STORAGE_KEY);
  return cachedToasted;
}

function markToasted(key: string) {
  const toasted = readToasted();
  if (toasted.has(key)) return;
  toasted.add(key);
  writeKeySet(TOASTED_STORAGE_KEY, toasted);
}

function subscribeDismissed(listener: () => void) {
  dismissedListeners.add(listener);
  return () => {
    dismissedListeners.delete(listener);
  };
}

function taskDismissalKey(task: Pick<Task, "id" | "updatedAt">): string {
  return `${task.id}@${task.updatedAt}`;
}

function codingThreadIdForTask(task: Task): ThreadId | null {
  if (task.sourceThreadId) {
    return ThreadId.make(task.sourceThreadId);
  }
  const rawMeta =
    task.metadata && typeof task.metadata === "object" && "threadId" in task.metadata
      ? (task.metadata as { readonly threadId?: unknown }).threadId
      : undefined;
  if (typeof rawMeta === "string" && rawMeta.trim().length > 0) {
    return ThreadId.make(rawMeta.trim());
  }
  return null;
}

function waitingDetail(task: Task): string {
  const firstLine = (task.output ?? "")
    .split("\n")
    .map((line) => line.replace(/[#*_`]/g, "").trim())
    .find((line) => line.length > 0);
  if (!firstLine) return task.status;
  const clipped = firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
  return `${task.status}: ${clipped}`;
}

function openWaitingTaskNotice(
  notice: WaitingTaskNotice,
  navigate: ReturnType<typeof useNavigate>,
) {
  addDismissed([notice.key]);
  const threadId = codingThreadIdForTask(notice.task);
  if (threadId !== null) {
    const ref = scopeThreadRef(notice.environmentId, threadId);
    openTaskInPanel(ref, notice.environmentId, notice.task.id);
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: notice.environmentId, threadId },
    } as never);
    return;
  }
  void navigate({
    to: "/tasks",
    search: { task: taskKey({ environmentId: notice.environmentId, id: notice.task.id }) },
  } as never);
}

/**
 * Agent tasks waiting for a human decision or check (Needs You, Blocked, Failed, To Verify)
 * for more than 1 minute, surfaced both as an in-app toast and in the sidebar bell.
 */
export function useWaitingTasksNotices(): {
  readonly tasks: ReadonlyArray<WaitingTaskNotice>;
  readonly dismiss: (keys: ReadonlyArray<string>) => void;
  readonly markDone: (notice: WaitingTaskNotice) => Promise<void>;
} {
  const gt = useGT();
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const accessRevision = useTasksWebAccessRevision();
  const dismissed = useSyncExternalStore(
    subscribeDismissed,
    readDismissed,
    () => new Set<string>(),
  );
  const [loaded, setLoaded] = useState<{
    readonly environmentId: EnvironmentId | null;
    readonly tasks: ReadonlyArray<Task>;
  }>({ environmentId: null, tasks: [] });
  const [now, setNow] = useState(() => Date.now());
  const canRead =
    accessRevision >= 0 && environmentId !== null && readTasksWebAccess(environmentId).canReadTasks;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to task updates from the primary environment's RPC stream
  useEffect(() => {
    if (!canRead || environmentId === null) return;
    const client = readTasksWebClient(environmentId);
    let cancelled = false;
    const refresh = () => {
      void client.tasks
        .search({ limit: 50, audience: "agent" })
        .then((result) => {
          if (cancelled) return;
          setLoaded({ environmentId, tasks: result.tasks });
          setNow(Date.now());
        })
        .catch(() => undefined);
    };
    refresh();
    const stop = client.tasks.subscribe(() => {
      refresh();
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [canRead, environmentId]);

  const rawTasks = canRead && loaded.environmentId === environmentId ? loaded.tasks : [];

  const candidates: Array<{
    readonly notice: WaitingTaskNotice;
    readonly readyAt: number;
  }> = [];
  if (environmentId !== null) {
    for (const task of rawTasks) {
      if (task.archivedAt !== null) continue;
      const severity = WAITING_SEVERITY_BY_STATUS[task.status.trim().toLowerCase()];
      if (!severity) continue;
      const key = taskDismissalKey(task);
      if (dismissed.has(key)) continue;
      const updatedMs = Date.parse(task.updatedAt);
      const readyAt = Number.isFinite(updatedMs) ? updatedMs + WAITING_GRACE_MS : 0;
      candidates.push({
        notice: { key, environmentId, task, severity },
        readyAt,
      });
    }
  }

  let nextWakeAt: number | null = null;
  const ready: Array<WaitingTaskNotice> = [];
  for (const candidate of candidates) {
    if (candidate.readyAt <= now) {
      ready.push(candidate.notice);
    } else {
      nextWakeAt =
        nextWakeAt === null ? candidate.readyAt : Math.min(nextWakeAt, candidate.readyAt);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a single timer for the earliest waiting task crossing the 1-minute grace window
  useEffect(() => {
    if (nextWakeAt === null) return;
    const delay = Math.max(250, nextWakeAt - Date.now());
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [nextWakeAt]);

  const presentToast = useEffectEvent((notice: WaitingTaskNotice) => {
    const detail = waitingDetail(notice.task);
    const mode = getClientSettings().notificationMode;
    if (hasNotificationSound(mode)) {
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    const toastId = toastManager.add({
      type: notice.severity,
      title: notice.task.title,
      description: detail,
      timeout: 0,
      data: {
        hideCopyButton: true,
        leadingIcon:
          notice.severity === "error" ? (
            <CircleAlertIcon aria-hidden className="size-4 text-destructive" />
          ) : (
            <TriangleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
          ),
      },
      actionProps: {
        children: gt`Open`,
        onClick: () => {
          toastManager.close(toastId);
          activeToastIds.delete(notice.key);
          openWaitingTaskNotice(notice, navigate);
        },
      },
    });
    activeToastIds.set(notice.key, toastId);
    if (
      hasDesktopNotifications(mode) &&
      !(document.visibilityState === "visible" && document.hasFocus()) &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      const systemNotice = new Notification(notice.task.title, {
        body: detail,
        tag: notice.key,
      });
      systemNotice.onclick = () => {
        window.focus();
        systemNotice.close();
        toastManager.close(toastId);
        activeToastIds.delete(notice.key);
        openWaitingTaskNotice(notice, navigate);
      };
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes imperative in-app toasts when waiting tasks cross the 1-minute mark
  useEffect(() => {
    const activeKeys = new Set(ready.map((item) => item.key));
    for (const [key, toastId] of activeToastIds) {
      if (!activeKeys.has(key)) {
        toastManager.close(toastId);
        activeToastIds.delete(key);
      }
    }
    const toasted = readToasted();
    for (const notice of ready) {
      if (toasted.has(notice.key)) continue;
      markToasted(notice.key);
      presentToast(notice);
    }
  }, [ready]);

  const dismiss = useCallback((keys: ReadonlyArray<string>) => {
    addDismissed(keys);
  }, []);

  const markDone = useCallback(async (notice: WaitingTaskNotice) => {
    addDismissed([notice.key]);
    try {
      await readTasksWebClient(notice.environmentId).tasks.update({
        id: notice.task.id,
        status: "Done",
      });
    } catch {
      // Leave dismissed locally even if the server rejected the status update.
    }
  }, []);

  return { tasks: ready, dismiss, markDone };
}

export function WaitingTaskNotificationCard(props: {
  readonly notice: WaitingTaskNotice;
  readonly onClose: () => void;
  readonly onDismiss: () => void;
  readonly onMarkDone: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { notice } = props;
  const { task } = notice;

  const openTask = () => {
    props.onClose();
    openWaitingTaskNotice(notice, navigate);
  };

  return (
    <NotificationCard
      tone={notice.severity}
      icon={notice.severity === "error" ? <CircleAlertIcon /> : <TriangleAlertIcon />}
      title={task.title}
      time={{
        label: new Date(task.updatedAt).toLocaleTimeString(undefined, { timeStyle: "short" }),
        dateTime: task.updatedAt,
      }}
      detail={waitingDetail(task)}
      action={
        <NotificationButton tone="primary" onClick={openTask}>
          {gt`Open`}
        </NotificationButton>
      }
      links={
        <InlineButton tone="muted" onClick={props.onMarkDone}>
          {gt`Mark done`}
        </InlineButton>
      }
      onDismiss={props.onDismiss}
    />
  );
}
