import type * as EffectAcpSchema from "effect-acp/compat";
import type { ProviderApprovalOption, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { KiroSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import {
  acpPermissionDisposition,
  unknownRecord,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import type { AcpApprovalPresentation } from "@t3tools/provider-acp/server/adapter";
import {
  extractPermissionFilePaths,
  type AcpPermissionRequest,
} from "@t3tools/provider-acp/server/runtimeModel";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

/**
 * Kiro's default engine is a v2 server this driver does not speak, so V3 is
 * requested. `--auth-method=cli` keeps access tokens inside Kiro. V3 rejects the
 * v2 launch flags; mode and model are set per session with `session/set_config_option`.
 */
const KIRO_ACP_ARGS = ["acp", "--agent-engine=v3", "--auth-method=cli"] as const;

/**
 * Kiro's `autopilot` session option. Off (Supervised), Kiro also asks the user
 * to review a turn's file changes before it ends. Sessions start "on", so T3
 * sets it from the thread's runtime mode.
 */
export const KIRO_AUTOPILOT_CONFIG_ID = "autopilot";

/** Kiro's model session option (`configId: "model"` in the V3 migration guide). */
export const KIRO_MODEL_CONFIG_ID = "model";

/**
 * Kiro's reasoning effort session option (`configId: "effortLevel"` in the V3
 * migration guide). Kiro advertises it only while a model with effort runs.
 */
export const KIRO_EFFORT_CONFIG_ID = "effortLevel";

export { KIRO_AGENT_CONFIG_ID, KIRO_SUPPORTED_RUNTIME_MODES } from "./constants.ts";

/**
 * Autopilot is on only for an unrestricted Full access thread. An explicit
 * approval or sandbox override keeps Kiro Supervised, so its end-of-turn
 * review still reaches the user and every tool prompt reaches T3's policy
 * check (the same rule as Grok's `grokLaunchRuntimeMode`).
 */
export function kiroAutopilotValue(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}): "on" | "off" {
  return policy.runtimeMode === "full-access" &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined
    ? "on"
    : "off";
}

type KiroAcpRuntimeSettings = Pick<KiroSettings, "binaryPath">;

function buildKiroAcpSpawnInput(
  settings: KiroAcpRuntimeSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: settings?.binaryPath || "kiro-cli",
    args: [...KIRO_ACP_ARGS],
    cwd,
    ...(environment === undefined ? {} : { env: environment }),
  };
}

/**
 * Approval choices a Kiro permission request can honor; V3's options are
 * authoritative. Its `allow_always` saves a consent rule for the workspace or
 * wider, so it is offered, as "Always allow", only without a one-time choice.
 */
export function kiroApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.some((option) => option.kind === kind && option.optionId.trim().length > 0);
  return [
    ...(has("allow_once")
      ? [{ decision: "accept", label: "Allow once" } as const]
      : has("allow_always")
        ? [{ decision: "acceptForSession", label: "Always allow" } as const]
        : []),
    ...(has("reject_once") ? [{ decision: "decline", label: "Deny" } as const] : []),
    { decision: "cancel", label: "Cancel" },
  ];
}

/**
 * T3's answer to a Kiro permission request. A policy approval may only use
 * Kiro's `allow_once`: its `allow_always` saves a consent rule for the whole
 * workspace or wider, which would outlive the thread. When Kiro offers no
 * one-time choice, the request goes to the user instead of persisting a grant.
 */
export function kiroPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const disposition = acpPermissionDisposition(policy, request);
  const offersOnce = request.options.some(
    (option) => option.kind === "allow_once" && option.optionId.trim().length > 0,
  );
  return disposition === "allow" && !offersOnce ? "ask" : disposition;
}

const MCP_ARGUMENTS_LIMIT = 8_000;

// Kiro 3.14 names only `<server>/<tool>` in an MCP request; the arguments are the rawInput of its
// earlier tool_call, which the adapter merges in when the request carries none. A rawInput on the
// request itself is what Kiro runs, even `{}`, which the merge would replace with earlier input.
function kiroMcpApprovalPrompt(
  target: string,
  request: EffectAcpSchema.RequestPermissionRequest,
  nativeRequest: EffectAcpSchema.RequestPermissionRequest | undefined,
): string {
  const input = nativeRequest?.toolCall.rawInput ?? request.toolCall.rawInput;
  if (input === undefined || input === null) return `${target}\nArguments were not reported.`;
  if (typeof input === "object" && Object.keys(input).length === 0) {
    return `${target}\nNo arguments.`;
  }
  const text = JSON.stringify(input, null, 2);
  if (text.length <= MCP_ARGUMENTS_LIMIT) return `${target}\n${text}`;
  const end = /[\uD800-\uDBFF]/.test(text.charAt(MCP_ARGUMENTS_LIMIT - 1))
    ? MCP_ARGUMENTS_LIMIT - 1
    : MCP_ARGUMENTS_LIMIT;
  const hidden = (text.length - end).toLocaleString("en-US");
  return `${target}\n${text.slice(0, end)}\n[Arguments cut: the last ${hidden} characters are not shown]`;
}

/**
 * Surfaces Kiro's `_meta.kiro.files` on end-of-turn "Review changes" cards and falls back to
 * `_meta.kiro.consent.resource` when a consent request arrives without tracked tool paths.
 */
export function kiroApprovalPresentation(
  request: EffectAcpSchema.RequestPermissionRequest,
  parsed: AcpPermissionRequest,
  _tracked?: unknown,
  nativeRequest?: EffectAcpSchema.RequestPermissionRequest,
): AcpApprovalPresentation | undefined {
  const kiro = unknownRecord(unknownRecord(request._meta)?.kiro);
  if (kiro === undefined) return undefined;

  if (kiro.type === "turn_approval") {
    const files: Array<string> = [];
    const seen = new Set<string>();
    if (Array.isArray(kiro.files)) {
      for (const entry of kiro.files) {
        const path = typeof entry === "string" ? entry : unknownRecord(entry)?.path;
        if (typeof path !== "string" || path.trim().length === 0) continue;
        const key = path.startsWith("file://") ? path.slice("file://".length) : path;
        if (seen.has(key)) continue;
        seen.add(key);
        files.push(path);
      }
    }
    return {
      requestKind: "file-change",
      ...(files.length > 0 ? { prompt: files.join("\n") } : {}),
    };
  }

  const consent = unknownRecord(kiro.consent);
  const resource = consent?.resource;
  if (typeof resource !== "string" || resource.trim().length === 0) return undefined;
  if (consent?.capability === "mcp") {
    return { prompt: kiroMcpApprovalPrompt(resource, request, nativeRequest) };
  }
  const capability =
    typeof consent?.capability === "string"
      ? consent.capability
      : typeof kiro.toolId === "string"
        ? kiro.toolId
        : undefined;
  const requestKind =
    parsed.kind !== "unknown"
      ? undefined
      : capability === "fs_write"
        ? ("file-change" as const)
        : capability === "fs_read"
          ? ("file-read" as const)
          : undefined;
  const hasSubjectCommand =
    request.subject?.type === "command" &&
    typeof request.subject.command === "string" &&
    request.subject.command.trim().length > 0;
  const hasStructuredDetail =
    hasSubjectCommand ||
    parsed.toolCall?.command !== undefined ||
    ((parsed.kind === "read" ||
      parsed.kind === "edit" ||
      parsed.kind === "delete" ||
      parsed.kind === "move") &&
      extractPermissionFilePaths(request.toolCall).length > 0);
  const prompt = hasStructuredDetail
    ? undefined
    : requestKind === "file-read" || parsed.kind === "read"
      ? `Read ${resource}`
      : resource;
  if (requestKind === undefined && prompt === undefined) return undefined;
  return {
    ...(requestKind === undefined ? {} : { requestKind }),
    ...(prompt === undefined ? {} : { prompt }),
  };
}

export interface KiroAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: KiroAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeKiroAcpRuntime = Effect.fn("KiroAcpSupport.makeKiroAcpRuntime")(function* (
  input: KiroAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const { settings, environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: buildKiroAcpSpawnInput(settings, input.cwd, environment),
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
