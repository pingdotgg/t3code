import { hasRelayRoute } from "@t3tools/client-runtime/connection";
import {
  type AgentAlertReply,
  createAgentAlertCommands,
  startAgentAlertSync,
} from "@t3tools/client-runtime/state/agent-alerts";
import {
  createBackgroundTaskRunner,
  startUnsentMessageJobs,
  waitForAtom,
} from "@t3tools/client-runtime/state/background-tasks";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appendUnsentAnswers } from "@t3tools/client-runtime/state/thread-requests";
import { DEFAULT_PROVIDER_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m } from "../../i18n/messages.ts";
import { currentAppState } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { startCloudAccount } from "../../state/cloud.ts";
import {
  flushComposerDrafts,
  readComposerDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { environmentCatalog, environmentShell } from "../../state/environments.ts";
import { loadPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { restoreRelaySession } from "../../state/relaySessionRestore.ts";
import { startThreadOutbox, unsentChatIdsAtom } from "../../state/threadOutbox.ts";
import { composerDraftKey } from "../../state/threadRun.ts";
import { sendsInFlightAtom, threadEnvironment } from "../../state/threads.ts";

// Ends before the native limit, so a run always says how it went.
const SEND_LIMIT = "45 seconds";

const unsentIdsAtom = Atom.make((get) => [...get(unsentChatIdsAtom), ...get(sendsInFlightAtom)]);

/** A reply that could not go out waits in the thread's composer. */
async function sendReply({ environmentId, threadId, ...reply }: AgentAlertReply) {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        threadId,
        commandId: reply.commandId,
        creationSource: "mobile",
        message: { messageId: reply.messageId, role: "user", text: reply.text, attachments: [] },
        // Only a turn that creates its thread uses these; this one keeps the thread's own.
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Success") return null;
  const key = composerDraftKey({ environmentId, threadId });
  await waitForComposerDraftsLoaded();
  setComposerDraftText(key, appendUnsentAnswers(readComposerDraft(key).text, [reply.text]));
  await flushComposerDrafts();
  return m(msg("Not sent. Open the thread to try again."));
}

/** App-lifetime: answers Android's background requests and keeps its alerts and send job current. */
export function installBackgroundTasks(): () => void {
  if (Platform.OS !== "android") return () => {};
  const run = createBackgroundTaskRunner({
    registry: appAtomRegistry,
    alerts: createAgentAlertCommands(connectionAtomRuntime),
    isOnScreen: () => currentAppState() === "active",
    messages: async () => m,
    sendReply,
    drainSends: async () => {
      await startThreadOutbox();
      const sent = waitForAtom(
        appAtomRegistry,
        unsentIdsAtom,
        (ids) => ids.length === 0,
        SEND_LIMIT,
      );
      return !(await Effect.runPromise(sent));
    },
  });
  t3Platform().setBackgroundTaskListener((runId, request) => {
    void run(request).then((result) => t3Platform().finishBackgroundTask(runId, result));
  });
  let stopJobs: (() => void) | undefined;
  let active = true;
  // An outbox that has not loaded looks empty, which would drop the job of a saved chat.
  void startThreadOutbox().then((loaded) => {
    if (!active || !loaded) return;
    stopJobs = startUnsentMessageJobs({
      registry: appAtomRegistry,
      idsAtom: unsentIdsAtom,
      setUnsent: (unsent) => t3Platform().setUnsentMessages(unsent),
    });
  });
  const stopSync = startAgentAlertSync({
    registry: appAtomRegistry,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    shellStateAtom: environmentShell.stateValueAtom,
    sync: (environmentId, waits) => t3Platform().syncAgentAlerts(environmentId, waits),
  });
  return () => {
    active = false;
    t3Platform().setBackgroundTaskListener(undefined);
    stopJobs?.();
    stopSync();
  };
}

/** What index.tsx starts instead of the app when Android runs this JavaScript with no screen. */
export function startBackgroundRuntime(): void {
  loadPreferences();
  appAtomRegistry.subscribe(
    environmentCatalog.catalogValueAtom,
    (catalog) => {
      const entries = [...catalog.entries.values()];
      restoreRelaySession(entries);
      if (entries.some((entry) => entry.enabled && hasRelayRoute(entry))) {
        void startCloudAccount().catch(() => undefined);
      }
    },
    { immediate: true },
  );
  installBackgroundTasks();
}
