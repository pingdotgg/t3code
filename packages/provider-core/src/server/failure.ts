import { graphemePrefix } from "@t3tools/shared/graphemes";

import type {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  GoogleAccountVerificationUrl,
  ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderFailureClass,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";

import * as IdAllocator from "./IdAllocator.ts";
import type { ProviderAdapterFailureReason } from "./ProviderAdapter.ts";
import * as Schema from "effect/Schema";

export class ContextHandoffBudgetError extends Schema.TaggedError<ContextHandoffBudgetError>()(
  "ContextHandoffBudgetError",
  {},
) {
  override get message() {
    return "Your message and attachments leave too little room for this model, even in a fresh conversation. Shorten the message or pick a model with a larger context window.";
  }
}

export class ContextHandoffBackgroundWorkError extends Schema.TaggedError<ContextHandoffBackgroundWorkError>()(
  "ContextHandoffBackgroundWorkError",
  {},
) {
  override get message() {
    return "The agent is still finishing background work from earlier. Wait for it to finish, or stop it, then send the message again.";
  }
}

export const MAX_PROVIDER_FAILURE_MESSAGE_LENGTH = 4_096;
const MAX_PROVIDER_FAILURE_CODE_LENGTH = 128;
const MAX_PROVIDER_FAILURE_REASON_LENGTH = 240;

/**
 * Codes the presenter assigns when the cause carries none. Clients pick a title
 * and an action from them.
 */
const ProviderFailureCode = {
  sessionOpen: "session_open_failed",
  turnStart: "turn_start_failed",
  connectionLost: "connection_lost",
  resume: "resume_failed",
  compactUnsupported: "compact_unsupported",
  attachmentUnsupported: "attachment_unsupported",
  contextTooLong: "context_too_long",
  handoffUncertain: "handoff_uncertain",
  crashed: "provider_crashed",
  workspaceMissing: "workspace_missing",
  instanceMissing: "provider_instance_missing",
} as const;

const AGENT = "The agent";

/** A provider name inside a sentence: the generic "The agent" reads "the agent" there. */
function midSentence(provider: string): string {
  return provider === AGENT ? "the agent" : provider;
}

export function providerFailureName(
  driver: ProviderDriverKind | string | undefined,
  fallback: string = AGENT,
): string {
  if (driver === undefined) return fallback;
  const name = PROVIDER_DISPLAY_NAMES[driver as ProviderDriverKind];
  // Registry agents share one driver, so its label would name the registry, not the agent.
  return name === undefined || driver === "acpRegistry" ? fallback : name;
}

type CauseWrapper = "turn_start" | "event_stream" | "open_session" | "resume";

interface DescribedCause {
  readonly message: string;
  readonly code: string | undefined;
  readonly retryable: boolean | undefined;
  readonly detail: string | undefined;
  /** Set when the message comes from a domain error Cue raised itself. */
  readonly known?: true;
}

function firstLine(value: string): string {
  return (
    value
      .split(/\r?\n/u)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? ""
  );
}

/** A reason short enough to read inside a sentence, without a trailing period. */
function plainReason(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let line = firstLine(value)
    .replace(/^(?:Error|[A-Z][A-Za-z]*Error):\s*/u, "")
    .replace(/[.\s]+$/u, "");
  if (line.length === 0) return undefined;
  if (line.length > MAX_PROVIDER_FAILURE_REASON_LENGTH) {
    line = `${line.slice(0, MAX_PROVIDER_FAILURE_REASON_LENGTH - 1)}…`;
  }
  const firstWord = /^[A-Z][a-z]+\b/u.exec(line)?.[0];
  return firstWord === undefined || PROPER_NOUNS.has(firstWord)
    ? line
    : line.charAt(0).toLowerCase() + line.slice(1);
}

const PROPER_NOUNS = new Set([
  ...Object.values(PROVIDER_DISPLAY_NAMES),
  "Anthropic",
  "ChatGPT",
  "Gemini",
  "Git",
  "Google",
  "Mistral",
  "Qwen",
]);

// Gateways answer an oversized body with a 413 page; resending the same history fails identically.
const REQUEST_TOO_LARGE_STATUS = /^\s*(?:(?:API Error|Error|HTTP|status)(?:\s*:)?\s*)?413\b/iu;
const REQUEST_TOO_LARGE_REASON = /\b(?:Request Entity|Payload|Content) Too Large\b/u;

function isRequestTooLarge(text: string | undefined): boolean {
  return (
    text !== undefined &&
    (REQUEST_TOO_LARGE_STATUS.test(text) || REQUEST_TOO_LARGE_REASON.test(text))
  );
}

// macOS privacy protection (TCC) refuses a CLI the project folder with EPERM.
const PERMISSION_DENIED_OUTPUT = /\bEPERM\b|Operation not permitted/u;

/**
 * What to do after a provider CLI exits on its own. Only recognises the
 * output; the output itself stays out of the message. `reason` is what the CLI
 * said through its protocol, if anything.
 */
export function providerProcessExitGuidance(output: unknown, reason?: string): string {
  return typeof output === "string" && PERMISSION_DENIED_OUTPUT.test(output)
    ? "It was denied access to a file or folder (EPERM). On macOS, allow Cue under System Settings > Privacy & Security > Files and Folders, or move the project out of Desktop, Documents, or Downloads, then retry the turn."
    : (reason ?? "Check the server logs for the provider's output, then retry the turn.");
}

// codex_protocol::protocol::validate_thread_goal_objective
const CODEX_GOAL_VALIDATION_MESSAGE =
  /^goal objective must (?:not be empty|be at most \d{1,6} characters)$/u;

// OpenCode's /goal command rejecting an objective longer than it accepts.
const OPENCODE_GOAL_LENGTH_REJECTION =
  /^A goal objective is limited to \d{1,6} characters \(got \d{1,9}\)\.$/u;

// codex_config::ConstraintError::InvalidValue for a managed requirements.toml or cloud policy.
const CODEX_ACCESS_REQUIREMENT_REJECTION =
  /invalid value for `(approval_policy|sandbox_mode)`: `([A-Za-z]{1,32})(?:\([^`]{0,512}\)| \{[^`]{0,512}\})?` is not in the allowed set /u;

// Codex 0.177+ checks access against managed `allowed_permission_profiles` instead.
const CODEX_PERMISSION_PROFILE_REJECTION =
  /managed requirements do not allow `(:?[A-Za-z][\w-]{0,63})`/u;

/**
 * Typed fields our own code writes for the user. Free-form `message` and defect
 * text are never promoted to the main message; they only go to the detail.
 */
const PROVIDER_FAILURE_REASONS: Record<ProviderAdapterFailureReason, string> = {
  previous_turn_active: "the previous turn is still running",
  attachment_unreadable: "an attachment could not be read",
};

/**
 * Failure codes of a provider process that ended by itself. The Claude SDK names the first two;
 * `makeProviderFailure` gives the last to an ACP or Codex process exit that has no code.
 */
export const PROVIDER_PROCESS_EXIT_CODES: ReadonlySet<string> = new Set([
  "process_killed_by_signal",
  "process_exited_nonzero",
  "process_exited",
]);

function safeReason(record: Record<string, unknown>): string | undefined {
  switch (record._tag) {
    case "ProviderAdapterProtocolError":
      if (
        typeof record.reason === "string" &&
        Object.hasOwn(PROVIDER_FAILURE_REASONS, record.reason)
      )
        return PROVIDER_FAILURE_REASONS[record.reason as ProviderAdapterFailureReason];
      return typeof record.detail === "string" ? record.detail : undefined;
    case "OpenCodeRuntimeError":
    case "AcpTransportError":
      return typeof record.detail === "string" ? record.detail : undefined;
    case "AcpRequestError": {
      const data = record.data;
      if (typeof data === "object" && data !== null) {
        for (const key of ["message", "details"] as const) {
          const value = (data as Record<string, unknown>)[key];
          if (typeof value === "string" && value.trim().length > 0) return value;
        }
      }
      return typeof record.errorMessage === "string" ? record.errorMessage : undefined;
    }
    case "AcpProcessExitedError":
    case "CodexAppServerProcessExitedError":
      // Only the structured status; stderr and the spawner cause can carry provider output.
      if (typeof record.signal === "string" && /^SIG[A-Z0-9]{1,16}$/u.test(record.signal)) {
        return `it quit after signal ${record.signal}`;
      }
      return typeof record.code === "number" && Number.isSafeInteger(record.code)
        ? `it quit with exit code ${record.code}`
        : "it quit unexpectedly";
    default:
      return undefined;
  }
}

function rawText(record: Record<string, unknown>): string | undefined {
  for (const key of ["detail", "errorMessage", "message", "stderr"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function describeCause(cause: unknown, provider: string): DescribedCause | undefined {
  const seen = new Set<unknown>();
  let wrapper: CauseWrapper | undefined;
  let reason: string | undefined;
  const raw: Array<string> = [];
  for (let depth = 0; depth < 16 && cause != null && !seen.has(cause); depth++) {
    seen.add(cause);
    try {
      if (Cause.isCause(cause)) {
        cause = Cause.squash(cause);
        continue;
      }
      if (typeof cause === "string") {
        raw.push(cause);
        break;
      }
      if (typeof cause !== "object") break;
      const record = cause as Record<string, unknown>;
      switch (record._tag) {
        case "ContextHandoffBudgetError":
          return {
            message: new ContextHandoffBudgetError().message,
            code: ProviderFailureCode.contextTooLong,
            retryable: false,
            detail: undefined,
            known: true,
          };
        case "ContextHandoffBackgroundWorkError":
          return {
            message: new ContextHandoffBackgroundWorkError().message,
            code: ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE,
            retryable: true,
            detail: undefined,
            known: true,
          };
        case "ClaudeBackgroundWorkBlocksQueryReplacementError":
          return {
            message: stringField(cause, "message") ?? "",
            code: ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE,
            retryable: undefined,
            detail: undefined,
            known: true,
          };
        case "AcpModelSelectionError":
        case "ClaudeAppendSystemPromptFileError":
        case "ClaudeAppendSystemPromptMissingValueError":
        case "ClaudeSettingsLaunchArgError":
        case "ClaudeMcpRegistrationTimeoutError":
        case "ClaudeCodeRootRefusalError":
        case "ClaudeCodeStartupExitError":
        case "ClaudeConversationNotFoundError":
        case "CursorModelUnavailableError":
        case "CursorSandboxUnavailableError":
        case "CopilotSdkError":
        case "CodexGoalObjectiveTooLongError":
        case "CodexAppServerUnresponsiveError":
        case "CodexAppServerRetiredError":
        case "ProviderSetupError":
        case "ProviderAdapterThreadInUseError":
        case "ProviderCompactionUnsupportedError":
        case "ProviderResumeUnsupportedError":
          return {
            message: stringField(cause, "message") ?? "",
            // The message is shown as written; a session-open wrapper still names the stage.
            code: wrapper === "open_session" ? ProviderFailureCode.sessionOpen : undefined,
            retryable: undefined,
            detail: undefined,
            known: true,
          };
        case "CodexAppServerRequestError": {
          // Only Codex's fixed-shape goal validation and managed-requirements
          // text is actionable and safe to show; other request error text stays hidden.
          const rejection = stringField(cause, "message");
          if (
            record.method === "thread/goal/set" &&
            rejection !== undefined &&
            CODEX_GOAL_VALIDATION_MESSAGE.test(rejection)
          ) {
            return {
              message: `Codex rejected the goal: ${rejection}.`,
              code: undefined,
              retryable: undefined,
              detail: undefined,
              known: true,
            };
          }
          const access =
            rejection === undefined ? null : CODEX_ACCESS_REQUIREMENT_REJECTION.exec(rejection);
          if (access !== null) {
            return {
              message: `Codex's managed requirements do not allow \`${access[1]}\` \`${access[2]}\`, which this thread's access mode uses. Switch the thread to an access mode the policy allows.`,
              code: undefined,
              retryable: undefined,
              detail: undefined,
              known: true,
            };
          }
          const profile =
            rejection === undefined ? null : CODEX_PERMISSION_PROFILE_REJECTION.exec(rejection);
          if (profile !== null) {
            return {
              message: `Codex's managed requirements do not allow the \`${profile[1]}\` permission profile, which this thread's access mode uses. Switch the thread to an access mode the policy allows.`,
              code: undefined,
              retryable: undefined,
              detail: undefined,
              known: true,
            };
          }
          const text = rawText(record);
          if (text !== undefined) raw.push(text);
          break;
        }
        case "CommandExecutionError": {
          // Only OpenCode's fixed-shape goal text is shown; other command output stays hidden.
          const rejection = stringField(cause, "message");
          if ((cause as Record<string, unknown>).command !== "goal" || rejection === undefined) {
            break;
          }
          if (OPENCODE_GOAL_LENGTH_REJECTION.test(rejection)) {
            return {
              message: `OpenCode rejected the goal: ${rejection} Shorten it and send /goal again.`,
              code: undefined,
              retryable: undefined,
              detail: undefined,
              known: true,
            };
          }
          if (rejection === "No paused goal to resume.") {
            return {
              message: "OpenCode has no paused goal to resume.",
              code: undefined,
              retryable: undefined,
              detail: undefined,
              known: true,
            };
          }
          break;
        }
        case "AcpProcessExitedError":
        case "CodexAppServerProcessExitedError": {
          // Only the EPERM refusal is recognized in the output; the output stays in the detail.
          if (PERMISSION_DENIED_OUTPUT.test(stringField(record, "stderr") ?? "")) {
            return {
              message: `${provider} stopped. ${providerProcessExitGuidance(record.stderr)}`,
              code: wrapper === "open_session" ? ProviderFailureCode.sessionOpen : "process_exited",
              retryable: undefined,
              detail: rawText(record),
              known: true,
            };
          }
          const text = rawText(record);
          if (text !== undefined) raw.push(text);
          break;
        }
        // ACP reserves -32000 for auth_required; the agent's own text is not shown.
        case "AcpRequestError": {
          if (
            record.code === -32603 &&
            (record.method === "session/new" ||
              record.method === "session/load" ||
              record.method === "session/resume" ||
              record.method === "session/fork")
          ) {
            // The server name and diagnostic can contain private configuration.
            // Recognize the failure without echoing either into the thread.
            const details = stringField(record.data, "details");
            if (details && /^MCP .+ initialize failed:/u.test(details)) {
              return {
                message:
                  "The agent could not initialize an MCP server. Check the agent's MCP server settings and reconnect.",
                code: wrapper === "open_session" ? ProviderFailureCode.sessionOpen : undefined,
                retryable: undefined,
                detail: undefined,
                known: true,
              };
            }
          }
          if (record.code === -32000) {
            return {
              message: `${provider} needs you to sign in. Sign in from Settings or with ${midSentence(provider)}'s own app or CLI, then send the message again.`,
              code: wrapper === "open_session" ? ProviderFailureCode.sessionOpen : undefined,
              retryable: undefined,
              detail: undefined,
              known: true,
            };
          }
          const text = rawText(record);
          if (text !== undefined) raw.push(text);
          break;
        }
        case "ContextHandoffDeliveryUncertainError":
          return {
            message: `Cue couldn't confirm that ${midSentence(provider)} received the earlier conversation. Send the message again to resend it.`,
            code: ProviderFailureCode.handoffUncertain,
            retryable: true,
            detail: undefined,
            known: true,
          };
        case "ProviderAdapterTurnStartError":
          wrapper = "turn_start";
          // The innermost wrapper names the failure; an outer reason does not carry into it.
          reason = undefined;
          break;
        case "ProviderAdapterEventStreamError":
          wrapper = "event_stream";
          // The innermost wrapper names the failure; an outer reason does not carry into it.
          reason = undefined;
          break;
        case "ProviderAdapterOpenSessionError":
        case "ProviderSessionOpenError":
          wrapper = "open_session";
          // The innermost wrapper names the failure; an outer reason does not carry into it.
          reason = undefined;
          break;
        case "ProviderWorkspaceMissingError":
          return {
            message: `The folder ${stringField(record, "cwd") ?? "for this thread"} is missing. Move it back, or update the project's location in Settings.`,
            code: ProviderFailureCode.workspaceMissing,
            retryable: false,
            detail: undefined,
            known: true,
          };
        case "ProviderInstanceNotFoundError":
          return {
            message:
              "The agent this thread used was removed. Pick another agent for this thread, or add it again in Settings.",
            code: ProviderFailureCode.instanceMissing,
            retryable: false,
            detail: stringField(record, "instanceId"),
            known: true,
          };
        case "ProviderAdapterResumeThreadError":
        case "ProviderAdapterEnsureThreadError":
          wrapper = "resume";
          // The innermost wrapper names the failure; an outer reason does not carry into it.
          reason = undefined;
          break;
        default: {
          const text = rawText(record);
          if (text !== undefined) raw.push(text);
        }
      }
      reason = safeReason(record) ?? reason;
      cause = record.cause;
    } catch {
      break;
    }
  }
  const detail = raw.length === 0 ? undefined : [...new Set(raw)].join("\n");
  const plain = plainReason(reason);
  if (plain !== undefined && /compaction/iu.test(plain) && /not support/iu.test(plain)) {
    return {
      message: `${provider} doesn't support /compact. Start a new thread to continue with a shorter context.`,
      code: ProviderFailureCode.compactUnsupported,
      retryable: false,
      detail,
    };
  }
  if (plain !== undefined && /\b(?:image|attachment)\b/iu.test(plain)) {
    return {
      message: `${provider} can't read this attachment (${plain}). Remove it or send a different file.`,
      code: ProviderFailureCode.attachmentUnsupported,
      retryable: false,
      detail,
    };
  }
  const because = plain === undefined ? "" : ` (${plain})`;
  switch (wrapper) {
    case "turn_start":
      return {
        message: `${provider} couldn't start this reply${plain === undefined ? "" : `: ${plain}`}. Send the message again.`,
        code: ProviderFailureCode.turnStart,
        retryable: true,
        detail,
      };
    case "event_stream":
      return {
        message: `The connection to ${midSentence(provider)} dropped while it was working${because}. Send the message again to continue.`,
        code: ProviderFailureCode.connectionLost,
        retryable: true,
        detail,
      };
    case "open_session":
      return {
        message: `${provider} couldn't start${plain === undefined ? "" : `: ${plain}`}. Check ${midSentence(provider)} in Settings, then send the message again.`,
        code: ProviderFailureCode.sessionOpen,
        retryable: true,
        detail,
      };
    case "resume":
      return {
        message: `${provider} couldn't reopen this conversation${because}. Send the message again, or start a new thread.`,
        code: ProviderFailureCode.resume,
        retryable: true,
        detail,
      };
    case undefined:
      if (plain === undefined)
        return detail === undefined ? undefined : unexplained(provider, detail);
      return {
        message: `${provider} stopped before finishing: ${plain}. Send the message again; if it keeps happening, check ${midSentence(provider)} in Settings.`,
        code: undefined,
        retryable: undefined,
        detail,
      };
  }
}

function unexplained(provider: string, detail: string | undefined): DescribedCause {
  return {
    message: `${provider} stopped with an error it didn't explain. Send the message again; if it repeats, check ${midSentence(provider)} in Settings.`,
    code: undefined,
    retryable: undefined,
    detail,
  };
}

/**
 * The message of a domain error Cue raised itself in a failure's cause
 * chain, if any. Callers that pass their own `message` to `makeProviderFailure`
 * check it first, so a known reason is not hidden behind a wrapper's text.
 */
export function knownProviderFailureMessage(
  cause: unknown,
  driver?: ProviderDriverKind | string,
): string | undefined {
  const described = describeCauseSafely(cause, providerFailureName(driver));
  return described?.known === true ? described.message : undefined;
}

function stringField(
  value: unknown,
  key: "message" | "code" | "cwd" | "instanceId" | "stderr" | "details",
): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const candidate = (value as Record<string, unknown>)[key];
    return typeof candidate === "string" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function redactUrl(match: string): string {
  const trailing = /[),.;!?]+$/u.exec(match)?.[0] ?? "";
  const candidate = trailing.length === 0 ? match : match.slice(0, -trailing.length);
  try {
    const url = new URL(candidate);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return `${url.toString()}${trailing}`;
  } catch {
    return "[REDACTED_URL]";
  }
}

function replaceUnsafeControlCharacters(value: string): string {
  const sanitized: Array<string> = [];
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    sanitized.push(
      codePoint <= 0x08 ||
        (codePoint >= 0x0b && codePoint <= 0x0c) ||
        (codePoint >= 0x0e && codePoint <= 0x1f) ||
        codePoint === 0x7f
        ? " "
        : character,
    );
  }
  return sanitized.join("");
}

function redactProviderFailureText(value: string): string {
  return replaceUnsafeControlCharacters(value)
    .replace(/\bhttps?:\/\/[^\s<>"']+/giu, redactUrl)
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/giu, "$1 [REDACTED]")
    .replace(
      /(["'][\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)["']\s*:\s*["'])[^"']*(["'])/giu,
      "$1[REDACTED]$2",
    )
    .replace(
      // A sentence's closing period stays outside the redacted value.
      /((?<![\w-])[\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+?(?=\.?(?:[\s,;]|$)))/giu,
      "$1[REDACTED]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/gu, "[REDACTED]")
    .trim();
}

function boundedText(value: string, maxLength: number): string {
  const redacted = redactProviderFailureText(value);
  if (redacted.length <= maxLength) return redacted;
  return `${graphemePrefix(redacted, maxLength - 1)}…`;
}

const decodeVerificationUrl = Schema.decodeUnknownOption(GoogleAccountVerificationUrl);

export function makeProviderFailure(input: {
  readonly cause?: unknown;
  readonly message?: string | undefined;
  /** Names the CLI that wrote `message`, so its words don't read as T3's. */
  readonly quotedFrom?: string | undefined;
  readonly code?: string | null | undefined;
  readonly class?: OrchestrationV2ProviderFailureClass;
  readonly retryable?: boolean | null;
  readonly resetAt?: string | null;
  /** Names the provider in the presenter's sentences. */
  readonly driver?: ProviderDriverKind | string | undefined;
  /** Overrides the driver's display name, e.g. with a registry agent's own name. */
  readonly provider?: string | undefined;
  /** Technical text for the client's Details disclosure; never the main message. */
  readonly detail?: string | undefined;
  readonly verificationUrl?: unknown;
}): OrchestrationV2ProviderFailure {
  const provider = input.provider ?? providerFailureName(input.driver);
  const described =
    input.cause === undefined ? undefined : describeCauseSafely(input.cause, provider);
  const fallback = unexplained(provider, undefined).message;
  // A provider's own text arrives as the message or, wrapped in a sentence, as the detail.
  const requestTooLarge = isRequestTooLarge(input.message) || isRequestTooLarge(input.detail);
  const quoted =
    input.quotedFrom !== undefined && input.message?.trim()
      ? `${input.quotedFrom}: ${input.message.trim()}`
      : input.message;
  const rawMessage = requestTooLarge
    ? `This thread's request is too large for ${midSentence(provider)} (HTTP 413), so sending it again fails the same way. Start a fresh session with /clear, or continue in a new thread.`
    : (quoted ?? described?.message ?? fallback);
  const message = boundedText(rawMessage, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
  const rawCode = input.code ?? stringField(input.cause, "code") ?? described?.code ?? null;
  const code =
    rawCode === null ? null : boundedText(rawCode, MAX_PROVIDER_FAILURE_CODE_LENGTH) || null;
  const rawDetail = input.detail ?? described?.detail;
  const detail =
    rawDetail === undefined ? "" : boundedText(rawDetail, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
  const verificationUrl = Option.getOrUndefined(decodeVerificationUrl(input.verificationUrl));

  return {
    class: input.class ?? "unknown",
    message: message || boundedText(fallback, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH),
    code,
    retryable: requestTooLarge ? false : (input.retryable ?? described?.retryable ?? null),
    ...(input.class === "usage_limit" &&
    input.resetAt != null &&
    Number.isFinite(Date.parse(input.resetAt))
      ? { resetAt: DateTime.formatIso(DateTime.makeUnsafe(input.resetAt)) }
      : {}),
    ...(detail.length > 0 && detail !== message ? { detail } : {}),
    ...(verificationUrl === undefined ? {} : { verificationUrl }),
  };
}

function describeCauseSafely(cause: unknown, provider: string): DescribedCause | undefined {
  try {
    return describeCause(cause, provider);
  } catch {
    return undefined;
  }
}

/** The agent's process or connection died mid-turn. */
export function makeProviderCrashFailure(input: {
  readonly driver: ProviderDriverKind | string;
  readonly reason?: string | undefined;
  readonly detail?: string | undefined;
  readonly cause?: unknown;
}): OrchestrationV2ProviderFailure {
  const provider = providerFailureName(input.driver);
  const reason = plainReason(input.reason);
  return makeProviderFailure({
    cause: input.cause,
    driver: input.driver,
    class: "transport_error",
    code: ProviderFailureCode.crashed,
    retryable: true,
    message: `${provider} quit while working${reason === undefined ? "" : ` (${reason})`}. Send the message again to restart it.`,
    detail: input.detail,
  });
}

/**
 * A provider's own error text, read as a reason. HTTP bodies such as
 * `429 {"error":{"message":"..."}}` keep only their message; the full text
 * goes to the detail.
 */
export function readProviderErrorText(text: string): {
  readonly reason: string | undefined;
  readonly status: number | undefined;
} {
  const trimmed = text.trim();
  const statusMatch = /^(\d{3})\b\s*/u.exec(trimmed) ?? /API Error:\s*(\d{3})\b\s*/u.exec(trimmed);
  const status = statusMatch === null ? undefined : Number(statusMatch[1]);
  const body =
    statusMatch === null ? trimmed : trimmed.slice(statusMatch.index + statusMatch[0].length);
  const jsonStart = body.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed: unknown = JSON.parse(body.slice(jsonStart));
      const fromJson = jsonErrorMessage(parsed);
      if (fromJson !== undefined) return { reason: plainReason(fromJson), status };
    } catch {
      // Not JSON after all; read it as text.
    }
  }
  return { reason: plainReason(body.length > 0 ? body : trimmed), status };
}

function jsonErrorMessage(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["detail", "message"] as const) {
    if (typeof record[key] === "string" && record[key].trim().length > 0) return record[key];
  }
  return jsonErrorMessage(record.error);
}

/**
 * Wraps a provider's own error text in a plain sentence. A 429 reads as a usage
 * limit, since that is what every provider means by it.
 */
export function makeNativeProviderFailure(input: {
  readonly driver: ProviderDriverKind | string;
  readonly text: string | null | undefined;
  readonly class?: OrchestrationV2ProviderFailureClass;
  readonly code?: string | null | undefined;
  readonly retryable?: boolean | null;
  readonly provider?: string | undefined;
}): OrchestrationV2ProviderFailure {
  const provider = input.provider ?? providerFailureName(input.driver);
  const text = input.text?.trim();
  if (text === undefined || text.length === 0) {
    return makeProviderFailure({
      driver: input.driver,
      provider,
      class: input.class ?? "provider_error",
      code: input.code,
      retryable: input.retryable ?? null,
    });
  }
  const { reason, status } = readProviderErrorText(text);
  if (status === 429) {
    return makeProviderFailure({
      driver: input.driver,
      provider,
      class: "usage_limit",
      code: input.code ?? "http_429",
      retryable: true,
      message: usageLimitMessage(provider, text),
      detail: text,
    });
  }
  return makeProviderFailure({
    driver: input.driver,
    provider,
    class: input.class ?? "provider_error",
    code: input.code,
    retryable: input.retryable ?? null,
    message:
      reason === undefined
        ? undefined
        : `${provider} reported an error: ${reason}. Send the message again.`,
    detail: text,
  });
}

/** Usage limits keep the provider's own words, which often name the reset time. */
export function usageLimitMessage(provider: string, nativeText?: string | null): string {
  const read = nativeText == null ? undefined : readProviderErrorText(nativeText).reason;
  // Drop a leading "usage limit reached" the provider already said.
  const reason = plainReason(read?.replace(/^.*?\busage limit (?:was )?reached\b[.,:;]?\s*/iu, ""));
  return `${provider} usage limit reached${reason === undefined ? "" : ` (${reason})`}. Switch to another model or provider to keep working now.`;
}

/** The short heading clients show above a failed turn's message. */
export function providerFailureTitle(
  failure: OrchestrationV2ProviderFailure,
  driver: ProviderDriverKind | string | undefined,
): string {
  const provider = providerFailureName(driver, "Agent");
  if (failure.class === "usage_limit") return `${provider} usage limit reached`;
  switch (failure.code) {
    case ProviderFailureCode.sessionOpen:
      return `Couldn't start ${provider}`;
    case ProviderFailureCode.turnStart:
      return `${provider} couldn't start`;
    case ProviderFailureCode.connectionLost:
      return `Lost connection to ${provider}`;
    case ProviderFailureCode.resume:
      return "Couldn't reopen this conversation";
    case ProviderFailureCode.compactUnsupported:
      return "Compaction not supported";
    case ProviderFailureCode.attachmentUnsupported:
      return "Can't send this attachment";
    case ProviderFailureCode.contextTooLong:
      return "Conversation too long for this model";
    case ProviderFailureCode.handoffUncertain:
      return `History may not have reached ${provider}`;
    case ProviderFailureCode.crashed:
      return `${provider} stopped unexpectedly`;
    case ProviderFailureCode.workspaceMissing:
      return "Project folder not found";
    case ProviderFailureCode.instanceMissing:
      return "Agent no longer available";
    case "worktree_not_recreated":
      return "Couldn't restore this thread's worktree";
    case "oom_kill":
      return "Agent ran out of memory";
    case "queued_start_failed":
    case "context_handoff_unsupported":
      return "Queued message couldn't start";
    case "run_preparation_failed":
      return "Couldn't start the agent";
    default:
      return `${provider} stopped with an error`;
  }
}

export function makeProviderFailureTurnItem(input: {
  // Defaults to the turn's single failure row.
  readonly id?: TurnItemId;
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry?: OrchestrationV2ProviderRetry;
  readonly retryStartedAt?: DateTime.Utc;
  readonly occurredAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  return {
    id:
      input.id ??
      IdAllocator.derive.turnItemFromProviderItem({
        driver: input.driver,
        nativeItemId: `terminal-failure:${input.providerTurnId}`,
      }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: "failed",
    title: providerFailureTitle(input.failure, input.driver),
    startedAt: input.retryStartedAt ?? input.occurredAt,
    completedAt: input.occurredAt,
    updatedAt: input.occurredAt,
    type: "error",
    failure: input.failure,
    ...(input.retry === undefined ? {} : { retry: input.retry }),
  };
}

/**
 * Longest a provider retry may run before the adapter fails the turn. Codex and
 * OpenCode 2 count the whole retry window; Claude counts silence since the latest
 * attempt, since a hung request can take minutes per attempt and its CLI bounds
 * quick failures.
 */
export const PROVIDER_RETRY_BUDGET_MS = 10 * 60 * 1000;

export function makeProviderRetryTurnItem(input: {
  readonly id?: TurnItemId;
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly status: Extract<
    OrchestrationV2TurnItem["status"],
    "running" | "completed" | "failed" | "interrupted" | "cancelled"
  >;
  readonly startedAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  const completed = input.status !== "running";
  let title = "Provider retry";
  if (input.status === "completed") {
    title = "Provider recovered";
  } else if (input.status === "failed") {
    title = providerFailureTitle(input.failure, input.driver);
  } else if (input.status === "interrupted" || input.status === "cancelled") {
    title = "Provider retry stopped";
  }
  return {
    id:
      input.id ??
      IdAllocator.derive.turnItemFromProviderItem({
        driver: input.driver,
        nativeItemId: `terminal-failure:${input.providerTurnId}`,
      }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: input.status,
    title,
    startedAt: input.startedAt,
    completedAt: completed ? input.updatedAt : null,
    updatedAt: input.updatedAt,
    type: "error",
    failure: input.failure,
    retry: input.retry,
  };
}
