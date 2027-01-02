import type {
  AgentMessage,
  RunResult,
  SDKUserMessage,
  SteerAckOutcome,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from "@cursor/sdk";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderSession } from "@t3tools/contracts/orchestrationV2";

import type {
  CursorAgentSdkOpenInput,
  CursorAgentSdkSendInput,
  CursorAgentSdkProtocolLogEvent,
  CursorAgentSdkTextGenerateInput,
  CursorAgentSdkUpdate,
  CursorContextUsage,
} from "./CursorAgentSdk.ts";
import type { CursorClearedGoal, CursorNativeGoal } from "./nativeGoal.ts";
import type { CursorQuestionReply, CursorQuestionRequest } from "./questions.ts";
import { type CursorSdkErrorKind, getCursorSdkErrorKind, tagCursorSdkError } from "./sdk.ts";

export type SerializedBackgroundShellEvent =
  | {
      readonly type: "started";
      readonly id: string;
      readonly pid: number | undefined;
      readonly command: string;
      readonly toolCallId?: string | undefined;
    }
  | {
      readonly type: "ended";
      readonly id: string;
      readonly pid: number | undefined;
      readonly command: string;
      readonly stopped: boolean;
      readonly exitCode: number | undefined;
      readonly outputPath: string | undefined;
    };

export interface SerializedWorkerError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly code?: string;
  readonly status?: number;
  readonly sdkErrorKind?: CursorSdkErrorKind;
  /** Names from the SDK's InlineMcpServersBlockedError, which lists the servers a team MCP policy rejected. */
  readonly servers?: ReadonlyArray<string>;
  readonly cause?: SerializedWorkerError;
}

function serializeBlockedMcpServers(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const names = value.flatMap((server: unknown) => {
    const name =
      typeof server === "object" && server !== null ? safeGetProperty(server, "name") : undefined;
    return typeof name === "string" ? [name] : [];
  });
  return names.length === 0 ? undefined : names;
}

export interface SerializedRunnerFailure {
  readonly method: string;
  readonly cause: SerializedWorkerError;
}

export type SerializedRunResult = Omit<RunResult, "error"> & {
  readonly error?: SerializedWorkerError | undefined;
};

/** What a run asks the user, over the channel approvals opened. */
export type CursorRunRequest = ToolApprovalRequest | CursorQuestionRequest;
export type CursorRunReply = ToolApprovalDecision | CursorQuestionReply;

export type CursorWorkerRequest =
  | {
      readonly id: number;
      readonly type: "open";
      readonly operation: CursorAgentSdkOpenInput["operation"];
      readonly agentId?: string;
      readonly storeCwd?: string;
      readonly forkFrom?: CursorAgentSdkOpenInput["forkFrom"];
      readonly options: CursorAgentSdkOpenInput["options"];
      readonly threadId: ThreadId;
      readonly providerSessionId: OrchestrationV2ProviderSession["id"];
    }
  | {
      readonly id: number;
      readonly type: "send";
      readonly sessionId: number;
      readonly message: string | SDKUserMessage;
      readonly options?: CursorAgentSdkSendInput<never>["options"];
      readonly summarize?: boolean;
      readonly resume?: boolean;
      readonly requestContext?: CursorAgentSdkSendInput<never>["requestContext"];
      readonly listenBackgroundShells?: boolean;
      /** Hold the prepared prompt until `confirmPrompt` answers `promptReady`. */
      readonly confirmPrompt?: boolean;
      readonly controlGoal?: boolean;
      readonly toolApproval?: boolean;
      readonly questions?: boolean;
    }
  | {
      readonly id: number;
      readonly type: "answerToolApproval";
      readonly sendId: number;
      readonly approvalId: number;
      readonly decision: CursorRunReply;
    }
  | {
      readonly id: number;
      readonly type: "answerGoal";
      readonly sendId: number;
      readonly proceed: boolean;
    }
  | {
      readonly id: number;
      readonly type: "readGoal" | "clearGoal";
      readonly sessionId: number;
    }
  | {
      readonly id: number;
      readonly type: "confirmPrompt";
      readonly sendId: number;
    }
  | {
      readonly id: number;
      readonly type: "stopBackgroundShell";
      readonly sessionId: number;
      readonly shellId: string;
    }
  | {
      readonly id: number;
      readonly type: "steer";
      readonly sendId: number;
      readonly text: string;
      readonly images?: SDKUserMessage["images"] | undefined;
    }
  | {
      readonly id: number;
      readonly type: "cancel";
      readonly sendId: number;
    }
  | {
      readonly id: number;
      readonly type: "listMessages";
      readonly sessionId: number;
    }
  | {
      readonly id: number;
      readonly type: "readContextUsage";
      readonly sessionId: number;
    }
  | {
      readonly id: number;
      readonly type: "runCheckpointed";
      readonly sessionId: number;
      readonly runId?: string;
    }
  | {
      readonly id: number;
      readonly type: "rewindAfterRun";
      readonly sessionId: number;
      readonly runId: string | null;
    }
  | {
      readonly id: number;
      readonly type: "closeSession";
      readonly sessionId: number;
      /** Also deletes the copy a fork made, when the caller gave up before taking it. */
      readonly discard?: boolean;
    }
  | {
      readonly id: number;
      readonly type: "cancelTextGenerate";
      readonly textGenerateId: number;
    }
  | {
      /** Closes every session and exits the worker. */
      readonly id: number;
      readonly type: "close";
    }
  | ({
      readonly id: number;
      readonly type: "textGenerate";
    } & CursorAgentSdkTextGenerateInput);

export type CursorWorkerResponsePayload =
  | { readonly agentId: string; readonly editsRequestContext?: boolean }
  | { readonly runId: string; readonly agentId: string }
  | SteerAckOutcome
  | ReadonlyArray<AgentMessage>
  | CursorContextUsage
  | CursorNativeGoal
  | CursorClearedGoal
  | SerializedRunResult
  | boolean
  | null;

export type CursorWorkerMessage =
  | {
      readonly type: "response";
      readonly id: number;
      readonly ok: true;
      readonly result: CursorWorkerResponsePayload;
    }
  | {
      readonly type: "response";
      readonly id: number;
      readonly ok: false;
      readonly error: SerializedRunnerFailure;
    }
  | {
      readonly type: "delta";
      readonly sendId: number;
      readonly update: CursorAgentSdkUpdate;
    }
  | {
      readonly type: "toolApproval";
      readonly sendId: number;
      readonly approvalId: number;
      readonly request: CursorRunRequest;
    }
  | {
      /** The run no longer waits for this request. */
      readonly type: "withdrawToolApproval";
      readonly sendId: number;
      readonly approvalId: number;
    }
  | {
      readonly type: "goal";
      readonly sendId: number;
      readonly goal: CursorNativeGoal | null;
      /** Waits for `answerGoal`. */
      readonly continuing: boolean;
    }
  | {
      readonly type: "promptReady";
      readonly sendId: number;
    }
  | {
      readonly type: "startupPhase";
      readonly sendId: number;
      readonly phase: string;
    }
  | {
      readonly type: "runDone";
      readonly sendId: number;
      readonly ok: true;
      readonly result: SerializedRunResult;
    }
  | {
      readonly type: "runDone";
      readonly sendId: number;
      readonly ok: false;
      readonly error: SerializedRunnerFailure;
    }
  | {
      readonly type: "protocolLog";
      readonly providerSessionId: OrchestrationV2ProviderSession["id"];
      readonly sessionId?: number;
      readonly event: CursorAgentSdkProtocolLogEvent;
    }
  | {
      readonly type: "backgroundShell";
      readonly sessionId: number;
      readonly event: SerializedBackgroundShellEvent;
    };

const MAX_ERROR_CAUSE_DEPTH = 8;

function safeGetProperty(target: object, key: string): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    return undefined;
  }
}

function safeErrorString(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return "[Unserializable error]";
  }
}

export function serializeWorkerError(
  cause: unknown,
  depth = 0,
  seen = new Set<object>(),
): SerializedWorkerError {
  if (typeof cause === "object" && cause !== null) {
    if (seen.has(cause)) {
      return { name: "Error", message: "[Circular error cause]" };
    }
    seen.add(cause);
    const rawName = safeGetProperty(cause, "name");
    const rawMessage = safeGetProperty(cause, "message");
    const rawStack = safeGetProperty(cause, "stack");
    const rawCode = safeGetProperty(cause, "code");
    const rawStatus = safeGetProperty(cause, "status");
    const servers = serializeBlockedMcpServers(safeGetProperty(cause, "servers"));
    const rawCause = depth < MAX_ERROR_CAUSE_DEPTH ? safeGetProperty(cause, "cause") : undefined;
    let sdkErrorKind: CursorSdkErrorKind | undefined;
    try {
      sdkErrorKind = getCursorSdkErrorKind(cause);
    } catch {
      sdkErrorKind = undefined;
    }
    return {
      name: typeof rawName === "string" && rawName.length > 0 ? rawName : "Error",
      message: typeof rawMessage === "string" ? rawMessage : safeErrorString(cause),
      ...(typeof rawStack === "string" ? { stack: rawStack } : {}),
      ...(typeof rawCode === "string" ? { code: rawCode } : {}),
      ...(typeof rawStatus === "number" ? { status: rawStatus } : {}),
      ...(sdkErrorKind === undefined ? {} : { sdkErrorKind }),
      ...(servers === undefined ? {} : { servers }),
      ...(rawCause === undefined ? {} : { cause: serializeWorkerError(rawCause, depth + 1, seen) }),
    };
  }
  return {
    name: "Error",
    message: safeErrorString(cause),
  };
}

export function deserializeWorkerError(serialized: SerializedWorkerError): Error {
  const error = new Error(
    serialized.message,
    serialized.cause === undefined
      ? undefined
      : { cause: deserializeWorkerError(serialized.cause) },
  );
  error.name = serialized.name;
  if (serialized.stack !== undefined) {
    error.stack = serialized.stack;
  }
  if (serialized.code !== undefined) {
    Reflect.set(error, "code", serialized.code);
  }
  if (serialized.status !== undefined) {
    Reflect.set(error, "status", serialized.status);
  }
  if (serialized.sdkErrorKind !== undefined) {
    tagCursorSdkError(error, serialized.sdkErrorKind);
  }
  if (serialized.servers !== undefined) {
    Reflect.set(
      error,
      "servers",
      serialized.servers.map((name) => ({ name })),
    );
  }
  return error;
}

export function serializeRunResult(result: RunResult): SerializedRunResult {
  if (result.error === undefined) {
    return result as SerializedRunResult;
  }
  return {
    ...result,
    error: serializeWorkerError(result.error),
  };
}

export function deserializeRunResult(result: SerializedRunResult): RunResult {
  if (result.error === undefined) {
    return result as RunResult;
  }
  return {
    ...result,
    error: deserializeWorkerError(result.error),
  } as RunResult;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
  }
  return value;
}

export function encodeWorkerFrame(frame: CursorWorkerRequest | CursorWorkerMessage): string {
  return `${JSON.stringify(frame, jsonReplacer)}\n`;
}

export function decodeWorkerFrame(line: string): unknown {
  return JSON.parse(line);
}
