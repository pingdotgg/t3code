import type {
  EnvironmentId,
  OrchestrationV2ConversationMessage,
  ThreadContextRecord,
  ThreadId,
  UnknownContextRecord,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentThreadStateAtom } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import {
  buildSharedThreadContextRecord,
  needsSharedThreadBridge,
  sharedSessionThreadFilename,
} from "./sharedThreadContextBridge.logic";

const SHARED_THREAD_FETCH_TIMEOUT_MS = 4_000;
const EMPTY_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

async function loadEnvironmentThreadMessages(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Promise<ReadonlyArray<OrchestrationV2ConversationMessage> | null> {
  const atom = environmentThreadStateAtom(environmentId, threadId);
  const unmount = appAtomRegistry.mount(atom);
  try {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom,
      predicate: (result) =>
        AsyncResult.isSuccess(result) &&
        (result.value.status === "live" ||
          result.value.status === "deleted" ||
          Option.isSome(result.value.error)),
      timeoutMs: SHARED_THREAD_FETCH_TIMEOUT_MS,
    });
    const latest = appAtomRegistry.get(atom);
    const data = AsyncResult.isSuccess(latest)
      ? Option.getOrUndefined(latest.value.data)
      : undefined;
    return data?.messages ?? null;
  } catch {
    return null;
  } finally {
    unmount();
  }
}

function isSafeSingleSegment(segment: string): boolean {
  return segment.length > 0 && segment !== "." && segment !== ".." && !/[\\/]/.test(segment);
}

export async function resolveSharedThreadContextsForEnvironment(input: {
  readonly targetEnvironmentId: EnvironmentId;
  readonly explicitLinkedEnvironments?: ReadonlyMap<EnvironmentId, string>;
  readonly text: string;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
}): Promise<ReadonlyArray<ThreadContextRecord | UnknownContextRecord>> {
  if (input.threadContexts.length === 0) {
    return input.threadContexts;
  }
  const referencedIds = new Set(
    collectComposerContextReferences(input.text).map((occurrence) => occurrence.contextId),
  );
  if (referencedIds.size === 0) {
    return input.threadContexts;
  }

  const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const targetServerConfig = serverConfigs.get(input.targetEnvironmentId) ?? null;
  const explicitLinked = input.explicitLinkedEnvironments ?? EMPTY_LINKED_ENVIRONMENTS;

  const recordsToBridge = input.threadContexts.filter(
    (record) =>
      referencedIds.has(record.contextId) &&
      needsSharedThreadBridge({
        targetEnvironmentId: input.targetEnvironmentId,
        targetServerConfig,
        explicitLinkedEnvironments: explicitLinked,
        record,
      }),
  );
  if (recordsToBridge.length === 0) {
    return input.threadContexts;
  }

  const sharedSessionLabelsByEnvId = new Map<EnvironmentId, string>();
  for (const config of serverConfigs.values()) {
    if (config.sharedSessions?.enabled !== true) continue;
    for (const entry of config.sharedSessions.environments) {
      if (!sharedSessionLabelsByEnvId.has(entry.environmentId)) {
        sharedSessionLabelsByEnvId.set(entry.environmentId, entry.label);
      }
    }
  }
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);

  const bridgedByContextId = new Map<string, UnknownContextRecord>(
    await Promise.all(
      recordsToBridge.map(async (record) => {
        const messages = await loadEnvironmentThreadMessages(record.environmentId, record.threadId);
        const environmentLabel =
          presentations.get(record.environmentId)?.entry.target.label ??
          explicitLinked.get(record.environmentId) ??
          sharedSessionLabelsByEnvId.get(record.environmentId) ??
          null;
        const sharedSessionFile =
          sharedSessionLabelsByEnvId.has(record.environmentId) &&
          isSafeSingleSegment(record.environmentId)
            ? `/mnt/t3-sessions/${record.environmentId}/threads/${sharedSessionThreadFilename(record.threadId)}`
            : null;
        return [
          record.contextId,
          buildSharedThreadContextRecord({
            record,
            environmentLabel,
            sharedSessionFile,
            messages,
          }),
        ] as const;
      }),
    ),
  );

  return input.threadContexts.map((record) => bridgedByContextId.get(record.contextId) ?? record);
}
