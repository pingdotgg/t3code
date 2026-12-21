import { hasRelayRoute } from "@t3tools/client-runtime/connection";
import {
  createAgentAlertCommands,
  startAgentAlertSync,
  type AgentAlertReply,
} from "@t3tools/client-runtime/state/agent-alerts";
import {
  createBackgroundTaskRunner,
  startUnsentMessageJobs,
  waitForAtom,
} from "@t3tools/client-runtime/state/background-tasks";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { getMessages, msg } from "gt-react-native";
import { AppState } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentShell } from "../../state/shell";
import { threadComposerErrorsAtom } from "../../state/thread-composer-error";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";
import { editingQueuedMessageIdsAtom } from "../../state/use-thread-outbox";
import { loadCloudAccountWithoutScreen } from "../cloud/cloudAccountService";
import {
  finishAndroidBackgroundTask,
  setAndroidUnsentMessages,
  supportsAndroidBackgroundTasks,
  syncAndroidAgentAlerts,
} from "./androidNotifications";

// Both end before the native limits, so a run always says how it went.
const SEND_LIMIT = "45 seconds";
const REPLY_LIMIT = "20 seconds";

/** Messages that go out by themselves once their environment answers. */
const unsentMessageIdsAtom = Atom.make((get) => {
  const editing = get(editingQueuedMessageIdsAtom);
  const { entries } = get(environmentCatalog.catalogValueAtom);
  return Object.values(get(threadOutboxManager.queuedMessagesByThreadKeyAtom))
    .flat()
    .filter(
      (message) =>
        editing[message.messageId] !== true &&
        // The user switched this environment off, so nothing connects to it.
        entries.get(message.environmentId)?.enabled !== false,
    )
    .map((message) => message.messageId);
});

/** The outbox delivers it, so a reply given offline still goes out and shows in the thread. */
async function sendReply(reply: AgentAlertReply): Promise<string | null> {
  await enqueueThreadOutboxMessage({
    ...reply,
    attachments: [],
    createdAt: new Date().toISOString(),
  });
  const left = await Effect.runPromise(
    waitForAtom(
      appAtomRegistry,
      threadOutboxManager.queuedMessagesByThreadKeyAtom,
      (queues) =>
        !Object.values(queues)
          .flat()
          .some((message) => message.messageId === reply.messageId),
      REPLY_LIMIT,
    ),
  );
  if (!left) {
    const m = await getMessages();
    return m(msg("Not sent yet. Your reply goes out when the host answers."));
  }
  const error =
    appAtomRegistry.get(threadComposerErrorsAtom)[
      scopedThreadKey(reply.environmentId, reply.threadId)
    ];
  return error?.messageId === reply.messageId ? error.message : null;
}

const runTask = createBackgroundTaskRunner({
  registry: appAtomRegistry,
  alerts: createAgentAlertCommands(connectionAtomRuntime),
  isOnScreen: () => AppState.currentState === "active",
  messages: () => getMessages(),
  sendReply,
  drainSends: async () => {
    await threadOutboxManager.load();
    const sent = waitForAtom(
      appAtomRegistry,
      unsentMessageIdsAtom,
      (ids) => ids.length === 0,
      SEND_LIMIT,
    );
    return !(await Effect.runPromise(sent));
  },
});

/** Environments reached through T3 Connect need the account, which otherwise loads with the UI. */
async function loadCloudAccount(): Promise<void> {
  const loaded = waitForAtom(
    appAtomRegistry,
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.isReady,
    "5 seconds",
  );
  if (!(await Effect.runPromise(loaded))) return;
  const { entries } = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  if ([...entries.values()].some((entry) => entry.enabled && hasRelayRoute(entry))) {
    await loadCloudAccountWithoutScreen();
  }
}

/** Android runs this through `AgentBackgroundService`, with or without a screen. */
export async function runAndroidBackgroundTask(task: {
  readonly runId: string;
  readonly request: string;
}): Promise<void> {
  if (AppState.currentState !== "active") void loadCloudAccount().catch(() => undefined);
  finishAndroidBackgroundTask(task.runId, await runTask(task.request));
}

/** App-lifetime: schedules delivery for unsent messages and clears alerts that were answered. */
export function installAndroidBackgroundTasks(): () => void {
  if (!supportsAndroidBackgroundTasks()) return () => {};
  let stopJobs: (() => void) | null = null;
  let active = true;
  // An outbox that has not loaded looks empty, which would drop the job of a saved message.
  void threadOutboxManager.load().then(() => {
    if (!active) return;
    stopJobs = startUnsentMessageJobs({
      registry: appAtomRegistry,
      idsAtom: unsentMessageIdsAtom,
      setUnsent: setAndroidUnsentMessages,
    });
  });
  const stopSync = startAgentAlertSync({
    registry: appAtomRegistry,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    shellStateAtom: environmentShell.stateValueAtom,
    sync: syncAndroidAgentAlerts,
  });
  return () => {
    active = false;
    stopJobs?.();
    stopSync();
  };
}
