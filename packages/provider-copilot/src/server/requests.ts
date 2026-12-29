import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";

import type {
  CopilotPermissionInvocation,
  CopilotPermissionMode,
  CopilotPermissionRequest,
  CopilotPermissionResult,
  CopilotUserInputRequest,
} from "./sdk.ts";

export const T3_MCP_SERVER = "t3-code";

type PromptRequest = NonNullable<CopilotPermissionInvocation["promptRequest"]>;
type SessionGrant = Extract<
  CopilotPermissionResult,
  { readonly kind: "approve-for-session" | "approve-read-only-for-session" }
>;

export interface CopilotApproval {
  readonly requestKind: ProviderRequestKind;
  readonly prompt: string;
  readonly reason?: string | undefined;
  readonly appName?: string | undefined;
  /** What "for this session" would allow; absent when Copilot cannot remember the answer. */
  readonly forSession?: SessionGrant | undefined;
}

// Without a reason Copilot treats a refusal as Stop and abandons the turn.
const DECLINED = "The user declined this action.";

/** Marks an answer as the user's own, which Copilot's review otherwise does not count as consent. */
export const USER_ANSWER = {
  source: "human_response",
  responseCapability: "interactive",
  surface: "sdk",
  outcome: "prompted_user",
} as const;

/** Edits-only adds a native write rule to manual mode. */
export function copilotPermissionMode(mode: RuntimeMode): CopilotPermissionMode {
  switch (mode) {
    case "full-access":
      return "allow-all";
    case "auto":
      return "assisted";
    case "auto-accept-edits":
    case "approval-required":
      return "manual";
  }
}

export const copilotAgentMode = (mode: ProviderInteractionMode) =>
  mode === "plan" ? ("plan" as const) : ("interactive" as const);

const sessionGrant = (
  approval: NonNullable<
    Extract<SessionGrant, { readonly kind: "approve-for-session" }>["approval"]
  >,
): SessionGrant => ({
  kind: "approve-for-session",
  approval,
});

function describeRequest(request: PromptRequest | undefined): CopilotApproval {
  switch (request?.kind) {
    case "commands":
      return {
        requestKind: "command",
        prompt: request.fullCommandText,
        reason: request.warning ?? request.intention,
        ...(request.canOfferSessionApproval && request.commandIdentifiers.length > 0
          ? {
              forSession: sessionGrant({
                kind: "commands",
                commandIdentifiers: request.commandIdentifiers,
              }),
            }
          : {}),
      };
    case "write":
      return {
        requestKind: "file-change",
        prompt: request.fileName,
        reason: request.intention,
        ...(request.canOfferSessionApproval ? { forSession: sessionGrant({ kind: "write" }) } : {}),
      };
    case "read":
      return {
        requestKind: "file-read",
        prompt: request.path,
        reason: request.intention,
        forSession: sessionGrant({ kind: "read" }),
      };
    case "path": {
      const [first, ...others] = request.readOnlyDirectories ?? [];
      return {
        requestKind:
          request.accessKind === "shell"
            ? "command"
            : request.accessKind === "write"
              ? "file-change"
              : "file-read",
        prompt: [request.fullCommandText, ...request.paths]
          .filter((line) => line !== undefined)
          .join("\n"),
        reason: request.intention ?? "Outside this workspace",
        forSession:
          first === undefined
            ? { kind: "approve-for-session" }
            : { kind: "approve-read-only-for-session", directories: [first, ...others] },
      };
    }
    case "mcp":
      return {
        requestKind: "permission",
        prompt: request.toolTitle || request.toolName,
        appName: request.serverDisplayName ?? request.serverName,
        forSession: sessionGrant({
          kind: "mcp",
          serverName: request.serverName,
          toolName: request.toolName,
        }),
      };
    case "url": {
      const domain = URL.parse(request.url)?.hostname;
      return {
        requestKind: "permission",
        prompt: request.url,
        reason:
          request.redirectedFrom === undefined
            ? request.intention
            : `Redirected from ${request.redirectedFrom}`,
        ...(domain ? { forSession: { kind: "approve-for-session", domain } } : {}),
      };
    }
    case "memory":
      return {
        requestKind: "permission",
        prompt: request.fact,
        reason: request.reason,
        forSession: sessionGrant({ kind: "memory" }),
      };
    case "custom-tool":
      return {
        requestKind: "permission",
        prompt: request.toolName,
        reason: request.toolDescription,
        forSession: sessionGrant({ kind: "custom-tool", toolName: request.toolName }),
      };
    case "hook":
      return { requestKind: "permission", prompt: request.toolName, reason: request.hookMessage };
    case "workflow":
      return {
        requestKind: "permission",
        prompt: `${request.operation === "run" ? "Run" : "Save"} workflow: ${request.name}`,
        reason: request.description,
      };
    case "extension-management":
      return {
        requestKind: "permission",
        prompt: ["Copilot extension", request.operation, request.extensionName]
          .filter((part) => part !== undefined)
          .join(" "),
      };
    case "extension-launch":
      return {
        requestKind: "permission",
        prompt: `Start Copilot extension: ${request.extensionName}`,
        reason: request.capabilities?.join(", "),
      };
    case "extension-env-access":
      return {
        requestKind: "permission",
        prompt: `Share environment variables with Copilot extension: ${request.extensionName}`,
        reason: request.environmentVariables.join(", "),
      };
    default:
      return { requestKind: "permission", prompt: "GitHub Copilot asks for permission" };
  }
}

function sandboxEscalation(request: CopilotPermissionRequest): string | undefined {
  if (!("requestSandboxBypass" in request) || request.requestSandboxBypass !== true) {
    return undefined;
  }
  const permissive =
    "requestSandboxPermissive" in request && request.requestSandboxPermissive === true;
  return [
    permissive ? "Lifts the sandbox's file and process limits." : "Runs outside the sandbox.",
    request.requestSandboxBypassReason,
  ]
    .filter(Boolean)
    .join(" ");
}

export function describeCopilotApproval(
  request: CopilotPermissionRequest,
  invocation: CopilotPermissionInvocation,
): CopilotApproval {
  const { forSession, reason, ...approval } = describeRequest(invocation.promptRequest);
  const { assistedApprovalAssessment: review } = invocation;
  return {
    ...approval,
    reason: [
      // Only the raw request says so for file reads and writes.
      sandboxEscalation(request),
      review?.status === "completed" ? review.rationale : undefined,
      reason,
    ]
      .flatMap((line) => line?.trim() || [])
      .join("\n"),
    // Company policy and leaving the sandbox are asked about every time.
    ...(invocation.requiresHumanApproval === true ? {} : { forSession }),
  };
}

export function copilotPermissionResult(
  approval: CopilotApproval,
  decision: ProviderApprovalDecision,
  feedback: string | undefined,
): Exclude<CopilotPermissionResult, { readonly kind: "attributed" }> {
  switch (decision) {
    case "accept":
      return { kind: "approve-once" };
    case "acceptForSession":
    case "acceptAlways":
      return approval.forSession ?? { kind: "approve-once" };
    case "decline":
      return { kind: "reject", feedback: feedback?.trim() || DECLINED };
    case "cancel":
      return { kind: "reject" };
  }
}

type UserInputQuestion = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_input_request" }
>["questions"][number];

const QUESTION_ID = "answer";

export function copilotQuestion(request: CopilotUserInputRequest): UserInputQuestion {
  const choices = request.choices?.filter((choice) => choice.trim().length > 0) ?? [];
  return {
    id: QUESTION_ID,
    header: "Question",
    question: request.question.trim() || "GitHub Copilot needs your input",
    options: choices.map((choice) => ({ label: choice, description: choice })),
    allowCustomAnswer: choices.length === 0 || request.allowFreeform !== false,
  };
}

export function copilotQuestionAnswer(
  request: CopilotUserInputRequest,
  answers: ProviderUserInputAnswers,
): { readonly answer: string; readonly wasFreeform: boolean } {
  const value = answers[QUESTION_ID];
  const answer = (Array.isArray(value) ? value : [value])
    .filter((part) => typeof part === "string")
    .join(", ")
    .trim();
  return answer.length === 0
    ? { answer: "The user skipped this question.", wasFreeform: true }
    : { answer, wasFreeform: request.choices?.includes(answer) !== true };
}
