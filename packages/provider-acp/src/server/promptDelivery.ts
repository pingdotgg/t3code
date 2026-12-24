import {
  canonicalJsonDigest,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderThreadNativeMetadata,
} from "@t3tools/contracts";
import {
  t3AcpInstructions,
  type T3AcpInstructionState,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export type AcpAppContextEntry = NonNullable<
  ProviderAdapter.ProviderAdapterV2TurnInput["appContext"]
>[number];

type DeliveredPromptMap = Map<string, ReadonlyMap<string, string>>;
type NativeMetadataMap = Map<string, OrchestrationV2ProviderThreadNativeMetadata>;

const ACP_INSTRUCTIONS_KEY = "instructions";
const ACP_RUNTIME_INSTRUCTIONS_KEY = "runtime";
const ACP_APP_CONTEXT_PREFIX = "app:";

const acpAppContextKey = (key: string) => `${ACP_APP_CONTEXT_PREFIX}${key}`;

export function formatAcpAppContextEntry(entry: AcpAppContextEntry): string {
  const updatedAt = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
  return `<external_${entry.key}${updatedAt}>${entry.text}</external_${entry.key}>`;
}

export function toAcpAppContextBlocks(
  entries: ReadonlyArray<AcpAppContextEntry>,
): Array<{ readonly type: "text"; readonly text: string }> {
  return entries.map((entry) => ({
    type: "text" as const,
    text: formatAcpAppContextEntry(entry),
  }));
}

export function unsentAcpAppContext(
  appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
  seen: ReadonlyMap<string, string> | undefined,
  isNativeSlashCommand: boolean,
): ReadonlyArray<AcpAppContextEntry> {
  if (isNativeSlashCommand || appContext === undefined || appContext.length === 0) return [];
  return appContext.filter(
    (entry) => seen?.get(acpAppContextKey(entry.key)) !== canonicalJsonDigest(entry.text),
  );
}

export function mergeAcpAppContext(
  base: ReadonlyMap<string, string> | undefined,
  entries: ReadonlyArray<AcpAppContextEntry>,
): ReadonlyMap<string, string> {
  const merged = new Map(base);
  for (const entry of entries) {
    merged.set(acpAppContextKey(entry.key), canonicalJsonDigest(entry.text));
  }
  return merged;
}

export function hasDeliveredAcpInstructions(
  delivered: ReadonlyMap<string, string> | undefined,
  state: T3AcpInstructionState,
): boolean {
  return delivered?.get(ACP_INSTRUCTIONS_KEY) === canonicalJsonDigest(t3AcpInstructions(state));
}

export function hasDeliveredAcpRuntimeInstructions(
  delivered: ReadonlyMap<string, string> | undefined,
  runtimeInstructions: string,
): boolean {
  return delivered?.get(ACP_RUNTIME_INSTRUCTIONS_KEY) === canonicalJsonDigest(runtimeInstructions);
}

export function hydrateSessionPromptContext(
  current: DeliveredPromptMap,
  sessionId: string,
  metadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
  compacted: boolean,
): readonly [ReadonlyMap<string, string> | undefined, DeliveredPromptMap] {
  const existing = current.get(sessionId);
  if (existing !== undefined || compacted) return [existing, current] as const;
  const recorded = metadata?.acpDeliveredPromptContext;
  if (recorded === undefined) return [undefined, current] as const;
  const entries = Object.entries(recorded);
  if (entries.length === 0) return [undefined, current] as const;
  const hydrated = new Map(entries);
  return [hydrated, new Map(current).set(sessionId, hydrated)] as const;
}

export function commitSessionPromptState(
  current: DeliveredPromptMap,
  sessionId: string,
  updates: {
    readonly instructionState?: T3AcpInstructionState | undefined;
    readonly runtimeInstructions?: string | undefined;
  },
): readonly [ReadonlyMap<string, string> | undefined, DeliveredPromptMap] {
  const existing = current.get(sessionId);
  if (updates.instructionState === undefined && updates.runtimeInstructions === undefined) {
    return [existing, current] as const;
  }
  const merged = new Map(existing);
  if (updates.instructionState !== undefined) {
    merged.set(
      ACP_INSTRUCTIONS_KEY,
      canonicalJsonDigest(t3AcpInstructions(updates.instructionState)),
    );
  }
  if (updates.runtimeInstructions !== undefined) {
    merged.set(ACP_RUNTIME_INSTRUCTIONS_KEY, canonicalJsonDigest(updates.runtimeInstructions));
  }
  return [merged, new Map(current).set(sessionId, merged)] as const;
}

export function withdrawSentPromptContext(
  current: DeliveredPromptMap,
  sessionId: string,
  sent: {
    readonly instructionState?: T3AcpInstructionState | undefined;
    readonly runtimeInstructions?: string | undefined;
    readonly appContextEntries: ReadonlyArray<AcpAppContextEntry>;
  },
): readonly [ReadonlyMap<string, string> | undefined, DeliveredPromptMap] {
  const existing = current.get(sessionId);
  if (existing === undefined) return [undefined, current] as const;
  const remaining = new Map(existing);
  if (sent.instructionState !== undefined) remaining.delete(ACP_INSTRUCTIONS_KEY);
  if (sent.runtimeInstructions !== undefined) remaining.delete(ACP_RUNTIME_INSTRUCTIONS_KEY);
  for (const entry of sent.appContextEntries) remaining.delete(acpAppContextKey(entry.key));
  return [remaining, new Map(current).set(sessionId, remaining)] as const;
}

export function withAcpDeliveredPromptContext(
  metadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
  delivered: ReadonlyMap<string, string> | undefined,
): OrchestrationV2ProviderThreadNativeMetadata | null {
  const { acpDeliveredPromptContext: _previous, ...rest } = metadata ?? {};
  if (delivered === undefined || delivered.size === 0) {
    return Object.keys(rest).length === 0 ? null : rest;
  }
  return { ...rest, acpDeliveredPromptContext: Object.fromEntries(delivered) };
}

export function clearAcpDeliveredPromptContext(
  metadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
): OrchestrationV2ProviderThreadNativeMetadata | null {
  return withAcpDeliveredPromptContext(metadata, undefined);
}

export function clearSessionMetadataPromptContext(
  current: NativeMetadataMap,
  sessionId: string,
): readonly [OrchestrationV2ProviderThreadNativeMetadata | null | undefined, NativeMetadataMap] {
  const existing = current.get(sessionId);
  if (existing?.acpDeliveredPromptContext === undefined) return [undefined, current] as const;
  const cleared = clearAcpDeliveredPromptContext(existing);
  const updated = new Map(current);
  if (cleared === null) updated.delete(sessionId);
  else updated.set(sessionId, cleared);
  return [cleared, updated] as const;
}

export function setSessionMetadataPromptContext(
  current: NativeMetadataMap,
  sessionId: string,
  fallback: OrchestrationV2ProviderThreadNativeMetadata | null,
  delivered: ReadonlyMap<string, string>,
): readonly [OrchestrationV2ProviderThreadNativeMetadata | null, NativeMetadataMap] {
  const next = withAcpDeliveredPromptContext(current.get(sessionId) ?? fallback, delivered);
  const updated = new Map(current);
  if (next !== null) updated.set(sessionId, next);
  return [next, updated] as const;
}

export function deleteSessionEntry<V>(current: Map<string, V>, sessionId: string): Map<string, V> {
  if (!current.has(sessionId)) return current;
  const updated = new Map(current);
  updated.delete(sessionId);
  return updated;
}

export function clearMatchingCompactionMarker(
  current: Map<string, symbol>,
  sessionId: string,
  promptParts: {
    readonly instructionState?: T3AcpInstructionState | undefined;
    readonly compactionMarker?: symbol | undefined;
  } | null,
): Map<string, symbol> {
  if (
    promptParts?.instructionState === undefined ||
    promptParts.compactionMarker === undefined ||
    current.get(sessionId) !== promptParts.compactionMarker
  ) {
    return current;
  }
  return deleteSessionEntry(current, sessionId);
}

export function commitSessionAppContext(
  current: DeliveredPromptMap,
  sessionId: string,
  entries: ReadonlyArray<AcpAppContextEntry>,
): readonly [ReadonlyMap<string, string>, DeliveredPromptMap] {
  const merged = mergeAcpAppContext(current.get(sessionId), entries);
  return [merged, new Map(current).set(sessionId, merged)] as const;
}

export function resolveInitialNativeMetadata(
  remembered: OrchestrationV2ProviderThreadNativeMetadata | undefined,
  persisted: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
  compacted: boolean,
): OrchestrationV2ProviderThreadNativeMetadata | null {
  const merged =
    remembered === undefined
      ? (persisted ?? null)
      : {
          ...persisted,
          ...remembered,
        };
  return compacted ? clearAcpDeliveredPromptContext(merged) : merged;
}

export function clearProviderThreadPromptContext(
  current: Map<string, OrchestrationV2ProviderThread>,
  sessionId: string,
): readonly [boolean, Map<string, OrchestrationV2ProviderThread>] {
  const known = current.get(sessionId);
  if (known?.nativeMetadata?.acpDeliveredPromptContext === undefined) {
    return [false, current] as const;
  }
  return [
    true,
    new Map(current).set(sessionId, {
      ...known,
      nativeMetadata: clearAcpDeliveredPromptContext(known.nativeMetadata),
    }),
  ] as const;
}
