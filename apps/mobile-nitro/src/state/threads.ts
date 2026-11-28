import { resolveComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { createEnvironmentProjectAtoms } from "@t3tools/client-runtime/state/projects";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
} from "@t3tools/client-runtime/state/threads";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentCatalog, environmentShell } from "./environments.ts";
import { readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";

export const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);

const threadFamilies = createThreadFamilyAtoms(connectionAtomRuntime, environmentShell.stateAtom);
const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
  environmentShell.statusAtom,
);

// The trial has no thread-tag filter setting, so no tag hides a thread.
const NO_HIDDEN_TAGS = Atom.make<ReadonlyArray<string> | null>(null);

/** Threads across every connected environment, with run and request state for list rows. */
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  hiddenThreadTagsAtom: () => NO_HIDDEN_TAGS,
});

export const environmentProjects = createEnvironmentProjectAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
});

const BUSY_THREAD_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/** Sends `text` into an existing thread with its own modes; a busy thread gets the follow-up setting. */
export function sendMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
}) {
  const thread = appAtomRegistry.get(
    environmentThreadDetails.threadAtom({
      environmentId: input.environmentId,
      threadId: input.threadId,
    }),
  );
  if (thread === null) return Promise.resolve(null);
  const dispatchMode = resolveComposerDispatchMode({
    running: thread.projection.runs.some((run) => BUSY_THREAD_STATUSES.has(run.status)),
    alternateModifier: false,
    activeTurnDefault: readPreferences().followUpBehavior,
  });
  return runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, {
    environmentId: input.environmentId,
    input: {
      threadId: input.threadId,
      message: {
        messageId: MessageId.make(randomUUID()),
        role: "user",
        text: input.text,
        attachments: [],
      },
      runtimeMode: thread.projection.thread.runtimeMode,
      interactionMode: thread.projection.thread.interactionMode,
      dispatchMode,
    },
  });
}

/** Marks the thread seen so its row stops showing an unseen completion. */
export function visitThread(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  return runAtomCommand(
    appAtomRegistry,
    threadEnvironment.visit,
    {
      environmentId: input.environmentId,
      input: { threadId: input.threadId, visitedAt: new Date().toISOString(), opened: true },
    },
    { reportFailure: false },
  );
}

/**
 * Starts a thread's subscription before its screen mounts, so the first page is on its way while
 * the push animates. Returns the release; the screen's own readers keep it alive once mounted.
 */
export function warmThread(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): () => void {
  return appAtomRegistry.mount(environmentThreads.stateAtom(input.environmentId, input.threadId));
}
