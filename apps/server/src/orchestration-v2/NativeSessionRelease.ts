import type {
  CommandId,
  OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";

/** Tells the thread's providers to delete the native sessions behind it. */
export const planNativeSessionRelease = (input: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
}): ReadonlyArray<PendingOrchestrationEffectV2> => {
  const sessions = new Map<
    string,
    { readonly providerInstanceId: ProviderInstanceId; readonly nativeThreadId: string }
  >();
  for (const providerThread of input.providerThreads) {
    if (
      providerThread.appThreadId !== input.threadId ||
      providerThread.ownerNodeId !== null ||
      !providerThread.nativeThreadRef?.nativeId
    ) {
      continue;
    }
    const nativeThreadId = providerThread.nativeThreadRef.nativeId;
    sessions.set(`${providerThread.providerInstanceId}\u0000${nativeThreadId}`, {
      providerInstanceId: providerThread.providerInstanceId,
      nativeThreadId,
    });
  }
  if (sessions.size === 0) return [];
  return [
    {
      id: `effect:${input.commandId}:provider-native-sessions.release`,
      commandId: input.commandId,
      threadId: input.threadId,
      request: {
        type: "provider-native-sessions.release",
        projectId: input.projectId,
        sessions: [...sessions.values()],
      },
    },
  ];
};
