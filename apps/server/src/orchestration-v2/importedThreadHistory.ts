import {
  EventId,
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const AGENT_SESSION_IMPORT_EVENT_PREFIX = "agent-session-import:v2";
const AGENT_SESSION_IMPORT_THREAD_PREFIX = "import:";

export const REIMPORTED_HISTORY_ROLLBACK_MESSAGE =
  "Cannot rewind this reimported chat because its earlier history cannot be separated safely. Your files and conversation were left unchanged. Start a new chat to continue from the current files.";

export function isAgentSessionImportThreadId(threadId: ThreadId): boolean {
  return threadId.startsWith(AGENT_SESSION_IMPORT_THREAD_PREFIX);
}

export function originalImportCreationEventId(threadId: ThreadId): EventId {
  return EventId.make(`${AGENT_SESSION_IMPORT_EVENT_PREFIX}:thread:${threadId}:created`);
}

function verifiedReimportCreationEventPrefix(threadId: ThreadId): string {
  return `${AGENT_SESSION_IMPORT_EVENT_PREFIX}:thread:${threadId}:created:verified:`;
}

export function makeVerifiedReimportCreationEventId(
  threadId: ThreadId,
  allocatedEventId: EventId,
): EventId {
  return EventId.make(`${verifiedReimportCreationEventPrefix(threadId)}${allocatedEventId}`);
}

export function isVerifiedReimportCreationEventId(threadId: ThreadId, eventId: string): boolean {
  const prefix = verifiedReimportCreationEventPrefix(threadId);
  return eventId.startsWith(prefix) && eventId.length > prefix.length;
}

const CreatedThreadOwnershipSchema = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  providerInstanceId: Schema.String,
  historyOrigin: Schema.optional(Schema.String),
});

const decodeCreatedThreadOwnership = Schema.decodeUnknownOption(
  Schema.fromJsonString(CreatedThreadOwnershipSchema),
);

export interface ImportedCreationEventRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly payload_json: string;
}

export interface VerifiedImportedCreation {
  readonly creationSequence: number;
  readonly creationEventId: EventId;
}

function decodeOwnedCreationPayload(input: {
  readonly threadId: ThreadId;
  readonly expectedProjectId?: ProjectId;
  readonly expectedProviderInstanceId?: ProviderInstanceId;
  readonly payloadJson: string;
}): { readonly projectId: string; readonly providerInstanceId: string } | null {
  const decoded = decodeCreatedThreadOwnership(input.payloadJson);
  if (Option.isNone(decoded)) return null;
  const payload = decoded.value;
  if (
    payload.id !== input.threadId ||
    payload.projectId.length === 0 ||
    payload.historyOrigin !== "v1_import" ||
    payload.providerInstanceId.length === 0 ||
    !input.threadId.startsWith(
      `${AGENT_SESSION_IMPORT_THREAD_PREFIX}${payload.providerInstanceId}:`,
    )
  ) {
    return null;
  }
  if (input.expectedProjectId !== undefined && payload.projectId !== input.expectedProjectId) {
    return null;
  }
  if (
    input.expectedProviderInstanceId !== undefined &&
    payload.providerInstanceId !== input.expectedProviderInstanceId
  ) {
    return null;
  }
  return {
    projectId: payload.projectId,
    providerInstanceId: payload.providerInstanceId,
  };
}

/**
 * Validates the newest 1-2 `thread.created` rows (ordered `sequence DESC`) for an
 * agent-session-imported thread. Allows either the single exact original import event
 * or a verified clean return whose immediate predecessor also passed.
 */
export function validateImportedCreationChain(input: {
  readonly threadId: ThreadId;
  readonly expectedProjectId?: ProjectId;
  readonly expectedProviderInstanceId?: ProviderInstanceId;
  readonly rows: ReadonlyArray<ImportedCreationEventRow>;
}): VerifiedImportedCreation | null {
  if (!isAgentSessionImportThreadId(input.threadId)) return null;
  if (input.rows.length !== 1 && input.rows.length !== 2) return null;
  const latest = input.rows[0];
  if (latest === undefined) return null;
  const latestOwned = decodeOwnedCreationPayload({
    threadId: input.threadId,
    ...(input.expectedProjectId === undefined
      ? {}
      : { expectedProjectId: input.expectedProjectId }),
    ...(input.expectedProviderInstanceId === undefined
      ? {}
      : { expectedProviderInstanceId: input.expectedProviderInstanceId }),
    payloadJson: latest.payload_json,
  });
  if (latestOwned === null) {
    return null;
  }

  const originalId = originalImportCreationEventId(input.threadId);
  if (input.rows.length === 1) {
    if (latest.event_id !== originalId) return null;
    return {
      creationSequence: latest.sequence,
      creationEventId: EventId.make(latest.event_id),
    };
  }

  const previous = input.rows[1];
  if (previous === undefined) return null;
  if (!isVerifiedReimportCreationEventId(input.threadId, latest.event_id)) return null;
  if (
    previous.event_id !== originalId &&
    !isVerifiedReimportCreationEventId(input.threadId, previous.event_id)
  ) {
    return null;
  }
  const previousOwned = decodeOwnedCreationPayload({
    threadId: input.threadId,
    ...(input.expectedProjectId === undefined
      ? {}
      : { expectedProjectId: input.expectedProjectId }),
    ...(input.expectedProviderInstanceId === undefined
      ? {}
      : { expectedProviderInstanceId: input.expectedProviderInstanceId }),
    payloadJson: previous.payload_json,
  });
  if (
    previousOwned === null ||
    previousOwned.projectId !== latestOwned.projectId ||
    previousOwned.providerInstanceId !== latestOwned.providerInstanceId
  ) {
    return null;
  }

  return {
    creationSequence: latest.sequence,
    creationEventId: EventId.make(latest.event_id),
  };
}
