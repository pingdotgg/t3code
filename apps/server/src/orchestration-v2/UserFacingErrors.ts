import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import type { OrchestratorCommandPreviouslyRejectedError } from "./Orchestrator.ts";

const GENERIC_ERROR_PREFIXES = [
  "Failed to dispatch orchestration V2 command",
  "Failed to dispatch orchestration command ",
  "Provider adapter failed while dispatching orchestration command ",
];

export const BACKGROUND_WORK_REFUSALS = {
  sessionChange:
    "The current session is still running background agents or commands, and this change would end them. Wait for them to finish, or press Stop, then try again.",
  freshSession:
    "The current session is still running background agents or commands, and a fresh session would end them. Wait for them to finish, or press Stop, then send the message again.",
  providerSwitch:
    "The previous provider is still running background agents or commands, and switching would end them. Wait for them to finish, or press Stop, then send the message again.",
} as const;

const backgroundWorkRefusals: ReadonlySet<string> = new Set(
  Object.values(BACKGROUND_WORK_REFUSALS),
);

/** Read from the text because command receipts replay a rejection as text alone. */
export function dispatchErrorCode(detail: string | undefined): string | undefined {
  return detail !== undefined && backgroundWorkRefusals.has(detail)
    ? ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE
    : undefined;
}

const SQLITE_RECOVERY_MESSAGES: Readonly<Record<number, string>> = {
  5: "The T3 Code server database is busy (SQLITE_BUSY). Wait a moment, then retry. If this keeps happening, check for another T3 Code process using the same data directory on the server.",
  6: "The T3 Code server database is locked (SQLITE_LOCKED). Wait a moment, then retry. If this keeps happening, check the server logs for the process holding the database lock.",
  8: "The T3 Code server database is read-only (SQLITE_READONLY). On the machine running the server, check that its data directory is writable and its disk is mounted read-write, then retry.",
  10: "The T3 Code server could not read or write its database (SQLITE_IOERR). On the machine running the server, check free disk space and disk health, then retry. If it still fails, check the server logs.",
  11: "The T3 Code server database appears damaged (SQLITE_CORRUPT). Preserve the server data directory and check the server logs before restoring a database backup.",
  13: "The T3 Code server could not save this change because its database or disk is full (SQLITE_FULL). Free space on the machine running the server, then retry. If space is available, check the server logs for a database size limit.",
  14: "The T3 Code server could not open a database file (SQLITE_CANTOPEN). On the machine running the server, check free disk space and that its data and temporary directories exist and are writable, then retry. If it still fails, check the server logs.",
  26: "The T3 Code server could not read its database file (SQLITE_NOTADB). Preserve the server data directory and check the configured database path and server logs before restoring a database backup.",
};

function databaseErrorMessage(value: unknown): string | undefined {
  if (!SqlError.isSqlError(value)) return undefined;

  let cause: unknown = value.cause;
  const seen = new Set<unknown>();
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    // node:sqlite uses extended result codes; their low byte is the primary code.
    if (typeof cause.errcode === "number" && Number.isInteger(cause.errcode) && cause.errcode > 0) {
      const message = SQLITE_RECOVERY_MESSAGES[cause.errcode & 0xff];
      if (message !== undefined) return message;
    }
    cause = cause.cause;
  }

  return "The T3 Code server could not complete this database request. Retry once; if it still fails, check the server logs for the database error.";
}

export function userFacingDatabaseErrorMessage(cause: unknown): string | undefined {
  const seen = new Set<unknown>();
  let value = cause;
  while (Predicate.isObject(value) && !seen.has(value)) {
    seen.add(value);
    const message = databaseErrorMessage(value);
    if (message !== undefined) return message;
    value = value.cause;
  }
  return undefined;
}

const CAPABILITY_REJECTION_MESSAGES: Record<string, (provider: string) => string> = {
  queued_messages: (p) => `${p} cannot queue messages behind an active run.`,
  active_steering: (p) =>
    `${p} cannot redirect an active run. Stop it first, then send the message.`,
  interrupt_restart_steering: (p) =>
    `${p} cannot redirect an active run. Stop it first, then send the message.`,
  interrupt: (p) => `${p} cannot stop a run once it has started.`,
  native_fork: (p) => `${p} cannot fork this thread natively.`,
  fork_from_turn: (p) => `${p} cannot fork from an earlier point in this thread.`,
  rollback: (p) =>
    `${p} cannot rewind its conversation, so this checkpoint cannot be restored on this thread.`,
  rollback_snapshot: (p) =>
    `${p} did not report its rewound conversation state, so the checkpoint was not restored.`,
  context_handoff: (p) => `${p} cannot receive the context handoff needed for this switch.`,
  strong_terminal_status: (p) =>
    `${p} cannot confirm when its runs finish reliably enough for this.`,
};

function providerDisplayName(instanceId: string): string {
  const known = PROVIDER_DISPLAY_NAMES[instanceId as ProviderDriverKind];
  if (known !== undefined) return known;
  const trimmed = instanceId.replace(/Agent$/i, "").trim();
  if (trimmed.length === 0) return instanceId;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function policyRejectionMessage(value: unknown): string | undefined {
  if (!Predicate.isObject(value) || typeof value.providerInstanceId !== "string") return undefined;
  const provider = providerDisplayName(value.providerInstanceId);
  if (value._tag === "CommandPolicyCapabilityUnsupportedError") {
    const capability = typeof value.capability === "string" ? value.capability : "";
    return CAPABILITY_REJECTION_MESSAGES[capability]?.(provider);
  }
  return undefined;
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function messageFrom(value: unknown): string | undefined {
  if (typeof value === "string") {
    return textValue(value);
  }
  const friendly = policyRejectionMessage(value);
  if (friendly !== undefined) {
    return friendly;
  }
  if (value instanceof Error) {
    return textValue(value.message);
  }
  if (!Predicate.isObject(value)) {
    return undefined;
  }
  return textValue(value.detail) ?? textValue(value.message);
}

function isGenericErrorMessage(message: string): boolean {
  return GENERIC_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix));
}

function collectErrorMessages(value: unknown, seen: Set<unknown>): ReadonlyArray<string> {
  if (value === undefined || value === null || seen.has(value)) {
    return [];
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectErrorMessages(item, seen));
  }

  const databaseMessage = databaseErrorMessage(value);
  if (databaseMessage !== undefined) return [databaseMessage];

  const message = messageFrom(value);
  if (!Predicate.isObject(value)) {
    return message === undefined ? [] : [message];
  }

  const nested = [
    ...collectErrorMessages(value.cause, seen),
    ...collectErrorMessages(value.error, seen),
    ...collectErrorMessages(value.errors, seen),
  ];

  return message === undefined ? nested : [message, ...nested];
}

export function userFacingDispatchErrorMessage(cause: unknown): string | undefined {
  const messages = collectErrorMessages(cause, new Set()).filter(
    (message, index, allMessages) =>
      !isGenericErrorMessage(message) && allMessages.indexOf(message) === index,
  );
  return messages.at(-1);
}

// A uuid, an id with a prefix such as `thread:`, a drive letter, or a folder between slashes.
const ID_OR_PATH = /[0-9a-f]{8}-[0-9a-f]{4}-|\w:[\w\\]|[/\\][\w.-]+[/\\]/i;

const TOKEN_CHARACTER = /[\p{L}\p{N}\p{M}_]/u;

/** Whole tokens only, so a short id does not match inside an ordinary word. */
function containsId(message: string, id: string): boolean {
  if (id.length === 0) return false;
  // Ids have no length limit, and a pattern built from a very long one does not compile.
  for (let start = message.indexOf(id); start !== -1; start = message.indexOf(id, start + 1)) {
    const end = start + id.length;
    // Two code units hold any one character.
    const before = Array.from(message.slice(Math.max(0, start - 2), start)).at(-1) ?? "";
    const after = Array.from(message.slice(end, end + 2))[0] ?? "";
    if (!TOKEN_CHARACTER.test(before) && !TOKEN_CHARACTER.test(after)) return true;
  }
  return false;
}

const isPreviousRejection = (
  cause: unknown,
): cause is Pick<OrchestratorCommandPreviouslyRejectedError, "detail" | "rejectedThreadId"> =>
  Predicate.isTagged(cause, "OrchestratorCommandPreviouslyRejectedError");

const SAFE_LAUNCH_ERROR_TAGS: ReadonlySet<string> = new Set([
  "OrchestrationDispatchCommandError",
  "OrchestratorRuntimeModeAboveCeilingError",
  "OrchestratorSubagentThreadReadOnlyError",
  "OrchestratorThreadMovedError",
  "ProjectInvalidError",
  "ScratchFolderError",
  "ScratchProjectError",
  "ScratchUnavailableError",
]);

function collectLaunchErrorMessages(value: unknown, seen: Set<unknown>): ReadonlyArray<string> {
  if (value === undefined || value === null || seen.has(value)) {
    return [];
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectLaunchErrorMessages(item, seen));
  }

  if (Cause.isCause(value)) {
    const error = Cause.findErrorOption(value);
    return Option.isSome(error) ? collectLaunchErrorMessages(error.value, seen) : [];
  }

  if (typeof value === "string") {
    const message = textValue(value);
    return message === undefined || isGenericErrorMessage(message) ? [] : [message];
  }

  const databaseMessage = databaseErrorMessage(value);
  if (databaseMessage !== undefined) return [databaseMessage];

  const friendly = policyRejectionMessage(value);
  if (friendly !== undefined) return [friendly];

  // Stop at untyped defects and low-level Effect errors so internal text falls back to generic.
  if (
    !Predicate.isObject(value) ||
    Schema.isSchemaError(value) ||
    PlatformError.isPlatformError(value) ||
    typeof value._tag !== "string"
  ) {
    return [];
  }

  const message = SAFE_LAUNCH_ERROR_TAGS.has(value._tag) ? messageFrom(value) : undefined;
  const own = message === undefined || isGenericErrorMessage(message) ? undefined : message;
  const nested = [
    ...collectLaunchErrorMessages(value.cause, seen),
    ...collectLaunchErrorMessages(value.error, seen),
    ...collectLaunchErrorMessages(value.errors, seen),
  ];

  return own === undefined ? nested : [own, ...nested];
}

/**
 * The deepest safe reason a launch failed that names no id and no server path. Accepts only known
 * user-facing errors, string causes, and database recovery messages; stops at untyped defects.
 */
export function userFacingLaunchErrorMessage(error: {
  readonly cause: unknown;
  readonly commandId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly threadId?: string | undefined;
}): string | undefined {
  // A repeated command puts its id in front of the reason it was first refused for, and that reason
  // can name the first attempt's thread.
  const previous = isPreviousRejection(error.cause) ? error.cause : undefined;
  // Callers choose these ids, so they can have any shape.
  const ids = [error.commandId, error.projectId, error.threadId, previous?.rejectedThreadId].filter(
    Predicate.isNotUndefined,
  );
  return collectLaunchErrorMessages(previous?.detail ?? error.cause, new Set()).findLast(
    (message) => !ID_OR_PATH.test(message) && !ids.some((id) => containsId(message, id)),
  );
}
