/**
 * context-agent's ACP support: the engine's `context-agent acp` bridge runs on
 * stdio through the shared ACP runtime.
 *
 * @module provider-context-agent/server/acpSupport
 */
import {
  OrchestrationV2ProviderGoal,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderOptionDescriptor,
  ProviderDriverKind,
  type RuntimeMode,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import type { ContextAgentSettings } from "../settings.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

export const CONTEXT_AGENT_DRIVER_KIND = ProviderDriverKind.make("contextAgent");
/** T3's slug for the model the context-agent app itself has selected. */
export const CONTEXT_AGENT_DEFAULT_MODEL_SLUG = "default";
export const CONTEXT_AGENT_EFFORT_CONFIG_ID = "effort";
const CONTEXT_AGENT_EFFORT_LABELS: Readonly<Record<string, string>> = {
  default: "Default",
  auto: "Auto",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/** The effort choices of one model: the efforts the app lists for it, its own default marked. */
export const contextAgentEffortDescriptor = (
  efforts: ReadonlyArray<string>,
  defaultEffort: string | undefined,
): ProviderOptionDescriptor => ({
  id: CONTEXT_AGENT_EFFORT_CONFIG_ID,
  label: "Effort",
  type: "select",
  options: efforts.map((id) => ({
    id,
    label: CONTEXT_AGENT_EFFORT_LABELS[id] ?? id,
    ...(id === defaultEffort ? { isDefault: true } : {}),
  })),
});

/** The engine has a permission mode for each of T3's runtime modes. */
export const CONTEXT_AGENT_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

/** The engine's permission modes, which the bridge advertises as ACP session modes. */
export type ContextAgentPermissionMode = "supervised" | "ask" | "auto" | "full";

const CONTEXT_AGENT_MODE_FOR_RUNTIME_MODE = {
  "approval-required": "supervised",
  "auto-accept-edits": "ask",
  auto: "auto",
  "full-access": "full",
} as const satisfies Record<RuntimeMode, ContextAgentPermissionMode>;

/**
 * The engine mode a thread's policy runs on. An explicit approval or sandbox policy runs
 * `supervised`, so it never starts a mode that writes what the policy meant to confine.
 */
export function contextAgentModeForPolicy(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}): ContextAgentPermissionMode {
  return policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined
    ? "supervised"
    : CONTEXT_AGENT_MODE_FOR_RUNTIME_MODE[policy.runtimeMode];
}

/** T3's answer for each kind of choice the bridge offers; it offers no `reject_always`. */
const CONTEXT_AGENT_DECISIONS = [
  ["allow_once", "accept"],
  ["allow_always", "acceptForSession"],
  ["reject_once", "decline"],
] as const satisfies ReadonlyArray<
  readonly [EffectAcpSchema.PermissionOption["kind"], ProviderApprovalDecision]
>;

/**
 * The bridge's choices, by the names it gave them: "Make" for a paid image, "Always allow" for a
 * consent the engine keeps in its settings. T3's own "Always allow this session" would name a
 * grant the engine does not keep, so it is offered only when the bridge offers `allow_always`.
 */
export function contextAgentApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  return CONTEXT_AGENT_DECISIONS.flatMap(([kind, decision]) => {
    // T3 answers with the first option of the kind (`selectPermissionOptionId`), so it names it.
    const option = request.options.find((candidate) => candidate.kind === kind);
    const label = option?.name.trim() ?? "";
    return option === undefined || label.length === 0 || option.optionId.trim().length === 0
      ? []
      : [{ decision, label }];
  });
}

/**
 * The composer commands the engine's bridge acts on. `/goal` starts, pauses, resumes and clears
 * the conversation's Goal; `/execute` approves its Plan; `/chat` leaves Goal mode; `/compact`
 * shrinks what the model reads, and T3 offers it as its own compaction; `/board` shows and edits
 * the board without a model; `/image` makes an image, asking before the paid run.
 */
export const CONTEXT_AGENT_SLASH_COMMANDS = [
  {
    name: "goal",
    description: "Work toward a goal with a Plan and a board of cards",
    input: { hint: "Objective, or pause, resume, clear" },
  },
  { name: "execute", description: "Approve the Plan and start the board" },
  { name: "chat", description: "Leave Goal mode" },
  {
    name: "compact",
    description: "Shrink what the model reads of the conversation. Memory is kept",
  },
  {
    name: "board",
    description: "Show the Goal board and edit its cards and decisions. Calls no model",
    input: { hint: "show, add, edit, move, hold, approve, answer… (alone: every action)" },
  },
  {
    name: "image",
    description: "Make an image from a description. Paid; asks before it runs",
    input: { hint: "What the image shows" },
  },
] as const satisfies ReadonlyArray<ServerProviderSlashCommand>;

const ReportedGoal = Schema.Struct({
  "context-agent": Schema.Struct({
    goal: Schema.NullOr(
      Schema.Struct({
        objective: OrchestrationV2ProviderGoal.fields.objective,
        status: OrchestrationV2ProviderGoal.fields.status,
      }),
    ),
  }),
});
const decodeReportedGoal = Schema.decodeUnknownOption(ReportedGoal);

/**
 * The Goal the engine reports for a session. It rides on a session info update, under
 * `_meta["context-agent"].goal`: ACP has no update of its own for a goal.
 */
export function contextAgentReportedGoal(
  notification: EffectAcpSchema.SessionNotification,
): OrchestrationV2ProviderGoal | null | undefined {
  if (notification.update.sessionUpdate !== "session_info_update") return undefined;
  const reported = decodeReportedGoal(notification.update._meta);
  return Option.isSome(reported) ? reported.value["context-agent"].goal : undefined;
}

const BridgeSteering = Schema.Struct({
  "context-agent": Schema.Struct({ steersWithPrompt: Schema.Literal(true) }),
});
const decodeBridgeSteering = Schema.decodeUnknownOption(BridgeSteering);

/**
 * Whether the bridge steers a running turn with another `session/prompt`: the app puts the new
 * message into the running run. The bridge says so at initialize, under
 * `agentCapabilities._meta["context-agent"].steersWithPrompt`; an older bridge refuses such a
 * prompt instead.
 */
export const contextAgentSteersWithPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
): boolean => Option.isSome(decodeBridgeSteering(initializeResult.agentCapabilities?._meta));

const BridgeForksFromTurn = Schema.Struct({
  "context-agent": Schema.Struct({ forksFromTurn: Schema.Literal(true) }),
});
const decodeBridgeForksFromTurn = Schema.decodeUnknownOption(BridgeForksFromTurn);
const BridgeUserMessage = Schema.Struct({
  "context-agent": Schema.Struct({ userMessageId: Schema.String }),
});
const decodeBridgeUserMessage = Schema.decodeUnknownOption(BridgeUserMessage);

/**
 * The bridge names each prompt's stored message on a session info update
 * (`_meta["context-agent"].userMessageId`); `session/fork` through that id copies the conversation
 * through the run that answered it. Advertised under `sessionCapabilities.fork._meta`.
 */
export const contextAgentForkFromTurn = {
  supported: (initializeResult: EffectAcpSchema.InitializeResponse): boolean =>
    Option.isSome(
      decodeBridgeForksFromTurn(
        initializeResult.agentCapabilities?.sessionCapabilities?.fork?._meta,
      ),
    ),
  nativeTurnId: (notification: EffectAcpSchema.SessionNotification): string | undefined =>
    notification.update.sessionUpdate === "session_info_update"
      ? Option.getOrUndefined(
          Option.map(
            decodeBridgeUserMessage(notification.update._meta),
            (named) => named["context-agent"].userMessageId,
          ),
        )
      : undefined,
  forkMeta: (messageId: string) => ({ "context-agent": { throughMessageId: messageId } }),
};

/**
 * The bridge's report that a run the engine started by itself, which it relays outside a prompt,
 * began (`running`) or ended (`idle`). Such a run shows as a continuation turn that no prompt
 * answer ends; its `idle` does.
 */
export const CONTEXT_AGENT_WORK_NOTIFICATION = "_context-agent/work";
export const ContextAgentWork = Schema.Struct({
  sessionId: Schema.String,
  state: Schema.Literals(["running", "idle"]),
});

/**
 * The bridge's list of the agents at work in a conversation (card agents and the agents a chat
 * started), sent whole each time it changes; an empty list means none is left.
 */
export const CONTEXT_AGENT_AGENTS_NOTIFICATION = "_context-agent/agents";
export const ContextAgentAgents = Schema.Struct({
  sessionId: Schema.String,
  agents: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
});

/**
 * What T3 tells the bridge at initialize: it answers `session/request_permission` while no prompt
 * is open (Zed does not, so it is never asked then), and `t3-code` is its own MCP server, whose
 * tools the engine runs unasked outside `supervised`, as Claude does in Auto.
 */
export const CONTEXT_AGENT_CLIENT_CAPABILITIES_META = {
  "context-agent": { answersPermissionOutsidePrompt: true, ownMcpServers: ["t3-code"] },
} as const;

/** context-agent answers a cancelled prompt only when the next prompt arrives. */
export const CONTEXT_AGENT_ACP_CANCEL_BEHAVIOR = "wait-for-prompt" as const;

/** The engine's command: the configured one, or `context-agent` on PATH. */
export const contextAgentCommand = (settings: Pick<ContextAgentSettings, "command">): string =>
  settings.command.trim() || "context-agent";

/**
 * The bridge's arguments. `acp` talks to the app on 127.0.0.1 at its `--port`, 5173 without one,
 * so it gets the port of the App URL that the status and the session's preflight ask.
 */
export const contextAgentAcpArgs = (appUrl: string): ReadonlyArray<string> => {
  const trimmed = appUrl.trim();
  const url = URL.canParse(trimmed) ? new URL(trimmed) : undefined;
  if (url === undefined || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return ["acp"];
  }
  return ["acp", "--port", url.port || (url.protocol === "https:" ? "443" : "80")];
};

interface ContextAgentAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "authenticateOnAuthRequired" | "spawn" | "cancelBehavior"
> {
  readonly contextAgentSettings: Pick<ContextAgentSettings, "command" | "appUrl">;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeContextAgentAcpRuntime = Effect.fn("makeContextAgentAcpRuntime")(function* (
  input: ContextAgentAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { contextAgentSettings, environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: {
        command: contextAgentCommand(contextAgentSettings),
        args: contextAgentAcpArgs(contextAgentSettings.appUrl),
        cwd: input.cwd,
        env: { ...environment },
      },
      cancelBehavior: CONTEXT_AGENT_ACP_CANCEL_BEHAVIOR,
      // The bridge's sign-in opens a browser for the app and waits minutes for it; T3 signs in
      // from the provider's settings instead, so a thread start says sign-in is needed at once.
      authenticateOnAuthRequired: false,
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
