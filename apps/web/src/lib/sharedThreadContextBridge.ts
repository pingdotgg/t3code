import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { ThreadContextRecord, UnknownContextRecord } from "@t3tools/contracts/composerContext";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { readSandboxHostEnvironmentId, sandboxEnvironment } from "../state/sandbox";
import { configuredControlPlaneUrl } from "../state/sandboxControlPlane";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentThreadStateAtom } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import {
  buildSharedThreadContextRecord,
  isSbxSessionEnvironmentId,
  needsSharedThreadBridge,
  SBX_SESSION_ENVIRONMENT_PREFIX,
  sharedSessionThreadFilename,
} from "./sharedThreadContextBridge.logic";

const SHARED_THREAD_FETCH_TIMEOUT_MS = 4_000;
const CACHED_THREAD_FETCH_TIMEOUT_MS = 300;
const EMPTY_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

async function loadEnvironmentThreadMessages(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Promise<ReadonlyArray<OrchestrationV2ConversationMessage> | null> {
  const atom = environmentThreadStateAtom(environmentId, threadId);
  const unmount = appAtomRegistry.mount(atom);
  try {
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
    } catch {
      // Fall back to any cached messages already hydrated in the atom.
    }
    const latest = appAtomRegistry.get(atom);
    const data = AsyncResult.isSuccess(latest)
      ? Option.getOrUndefined(latest.value.data)
      : undefined;
    return data?.messages ?? null;
  } finally {
    unmount();
  }
}

async function loadCachedEnvironmentThreadMessages(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Promise<ReadonlyArray<OrchestrationV2ConversationMessage> | null> {
  const atom = environmentThreadStateAtom(environmentId, threadId);
  const unmount = appAtomRegistry.mount(atom);
  try {
    try {
      await waitForAtomValue({
        registry: appAtomRegistry,
        atom,
        predicate: (result) =>
          AsyncResult.isSuccess(result) &&
          (Option.isSome(result.value.data) ||
            result.value.status === "deleted" ||
            Option.isSome(result.value.error)),
        timeoutMs: CACHED_THREAD_FETCH_TIMEOUT_MS,
      });
    } catch {
      // Fall back to any cached messages already present in the atom.
    }
    const latest = appAtomRegistry.get(atom);
    const data = AsyncResult.isSuccess(latest)
      ? Option.getOrUndefined(latest.value.data)
      : undefined;
    return data?.messages ?? null;
  } finally {
    unmount();
  }
}

async function loadStoredSbxSessionTranscript(
  queryEnvironmentIds: ReadonlyArray<EnvironmentId>,
  sessionId: string,
): Promise<{
  readonly transcript: string;
  readonly truncated: boolean;
  readonly label: string | null;
} | null> {
  for (const envId of queryEnvironmentIds) {
    const atom = sandboxEnvironment.showSession({
      environmentId: envId,
      input: { id: sessionId, maxChars: 60_000 },
    });
    const unmount = appAtomRegistry.mount(atom);
    try {
      await waitForAtomValue({
        registry: appAtomRegistry,
        atom,
        predicate: (result) => !AsyncResult.isInitial(result) && !AsyncResult.isWaiting(result),
        timeoutMs: SHARED_THREAD_FETCH_TIMEOUT_MS,
      });
      const latest = appAtomRegistry.get(atom);
      if (AsyncResult.isSuccess(latest) && latest.value.found && latest.value.transcript) {
        const session = latest.value.session;
        const label = session
          ? [session.sandbox, session.harness].filter(Boolean).join(" · ") || null
          : null;
        return {
          transcript: latest.value.transcript,
          truncated: latest.value.truncated,
          label,
        };
      }
    } catch {
      // Try next environment
    } finally {
      unmount();
    }
  }
  return null;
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
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const targetServerConfig = serverConfigs.get(input.targetEnvironmentId) ?? null;
  const explicitLinked = input.explicitLinkedEnvironments ?? EMPTY_LINKED_ENVIRONMENTS;
  const isConnected = (envId: EnvironmentId) =>
    presentations.get(envId)?.connection.phase === "connected";

  const recordsToBridge = input.threadContexts.filter(
    (record) =>
      referencedIds.has(record.contextId) &&
      needsSharedThreadBridge({
        targetEnvironmentId: input.targetEnvironmentId,
        targetServerConfig,
        explicitLinkedEnvironments: explicitLinked,
        sourceEnvironmentConnected: isConnected(record.environmentId),
        record,
      }),
  );
  if (recordsToBridge.length === 0) {
    return input.threadContexts;
  }

  const sharedSessionLabelsByEnvId = new Map<EnvironmentId, string>();
  const sharedVolumeEnvIds = new Set<EnvironmentId>();
  const sbxSessionsQueryEnvIds: Array<EnvironmentId> = [];
  const pushSbxQueryEnv = (envId: EnvironmentId | null | undefined) => {
    if (!envId || !isConnected(envId) || sbxSessionsQueryEnvIds.includes(envId)) return;
    sbxSessionsQueryEnvIds.push(envId);
  };
  if (targetServerConfig?.sharedSessions?.enabled === true) {
    pushSbxQueryEnv(input.targetEnvironmentId);
  }
  for (const [envId, config] of serverConfigs.entries()) {
    if (config.sharedSessions?.enabled !== true) continue;
    if (envId !== input.targetEnvironmentId) {
      pushSbxQueryEnv(envId);
    }
    const isSharedVolume = config.sharedSessions.backend !== "sbx-sessions";
    for (const entry of config.sharedSessions.environments) {
      if (!sharedSessionLabelsByEnvId.has(entry.environmentId)) {
        sharedSessionLabelsByEnvId.set(entry.environmentId, entry.label);
      }
      if (isSharedVolume) {
        sharedVolumeEnvIds.add(entry.environmentId);
      }
    }
  }
  if (configuredControlPlaneUrl() !== null) {
    pushSbxQueryEnv(readSandboxHostEnvironmentId());
    pushSbxQueryEnv(input.targetEnvironmentId);
  }

  const bridgedByContextId = new Map<string, ThreadContextRecord | UnknownContextRecord>(
    await Promise.all(
      recordsToBridge.map(async (record) => {
        if (isSbxSessionEnvironmentId(record.environmentId)) {
          const loaded = await loadStoredSbxSessionTranscript(
            sbxSessionsQueryEnvIds,
            record.threadId,
          );
          const fallbackLabel =
            record.environmentId.slice(SBX_SESSION_ENVIRONMENT_PREFIX.length) || null;
          return [
            record.contextId,
            buildSharedThreadContextRecord({
              record,
              environmentLabel: loaded?.label ?? fallbackLabel,
              rawTranscript: loaded?.transcript ?? null,
              rawTranscriptTruncated: loaded?.truncated,
            }),
          ] as const;
        }
        const environmentLabel =
          presentations.get(record.environmentId)?.entry.target.label ??
          explicitLinked.get(record.environmentId) ??
          sharedSessionLabelsByEnvId.get(record.environmentId) ??
          null;
        const sharedSessionFile =
          sharedVolumeEnvIds.has(record.environmentId) && isSafeSingleSegment(record.environmentId)
            ? `/mnt/t3-sessions/${record.environmentId}/threads/${sharedSessionThreadFilename(record.threadId)}`
            : null;
        const sourceConnected = isConnected(record.environmentId);
        if (!sourceConnected) {
          const loaded =
            sbxSessionsQueryEnvIds.length > 0
              ? await loadStoredSbxSessionTranscript(sbxSessionsQueryEnvIds, record.threadId)
              : null;
          if (loaded) {
            return [
              record.contextId,
              buildSharedThreadContextRecord({
                record,
                environmentLabel: environmentLabel ?? loaded.label,
                sharedSessionFile,
                rawTranscript: loaded.transcript,
                rawTranscriptTruncated: loaded.truncated,
              }),
            ] as const;
          }
          const cachedMessages = await loadCachedEnvironmentThreadMessages(
            record.environmentId,
            record.threadId,
          );
          if (cachedMessages === null && explicitLinked.has(record.environmentId)) {
            return [record.contextId, record] as const;
          }
          return [
            record.contextId,
            buildSharedThreadContextRecord({
              record,
              environmentLabel,
              sharedSessionFile,
              messages: cachedMessages,
            }),
          ] as const;
        }
        const messages = await loadEnvironmentThreadMessages(record.environmentId, record.threadId);
        if (messages === null && sbxSessionsQueryEnvIds.length > 0) {
          const loaded = await loadStoredSbxSessionTranscript(
            sbxSessionsQueryEnvIds,
            record.threadId,
          );
          if (loaded) {
            return [
              record.contextId,
              buildSharedThreadContextRecord({
                record,
                environmentLabel: environmentLabel ?? loaded.label,
                sharedSessionFile,
                rawTranscript: loaded.transcript,
                rawTranscriptTruncated: loaded.truncated,
              }),
            ] as const;
          }
        }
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
