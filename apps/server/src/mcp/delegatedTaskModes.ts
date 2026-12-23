import {
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
  type OrchestratorMcpTaskRole,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type RuntimeMode,
} from "@t3tools/contracts";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import { SLASH_COMMAND_PATTERN } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than its parent's.
 * An inherited mode the target provider does not offer steps down to the
 * broadest one it does; an explicitly requested one is refused instead.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
  target?: {
    readonly modelSelection: ModelSelection;
    readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  },
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const resolved = inherited ? parentMode : requested;
  if (runtimeModeRank(resolved) > runtimeModeRank(parentMode)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "runtime_mode_escalation_denied",
        message: `Child runtime mode ${resolved} is broader than parent mode ${parentMode}.`,
      }),
    );
  }
  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return Effect.succeed(resolved);
  }
  if (!inherited) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Provider ${target?.modelSelection.instanceId} does not offer runtime mode ${resolved}, so it would run as approval-required. Use one of: ${supported.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed(
    supported
      .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
      .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0] ??
      "approval-required",
  );
}

/** The same, for interaction modes. */
export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        }),
      )
    : Effect.succeed(resolved);
}

/** True for the option that sets an agent's own session mode. */
const isAgentModePick = (
  selection: ProviderOptionSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) =>
  // The adapter applies the synthetic mode id whether or not the probe advertised it.
  selection.id === ACP_SESSION_MODE_OPTION_ID ||
  descriptors.some((descriptor) => descriptor.id === selection.id && descriptor.role === "mode");

/**
 * An agent's own session mode can skip the approvals a runtime mode asks for, and T3 cannot rank
 * it against one. So only a full-access caller may pick one. `held` is the selection the caller
 * already runs with or the thread already has; repeating it grants nothing new.
 */
export function refuseAgentModePick(input: {
  readonly callerRuntimeMode: RuntimeMode;
  readonly picked: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly held: ReadonlyArray<ProviderOptionSelection> | undefined;
}): Effect.Effect<void, OrchestratorMcpFailure> {
  if (input.callerRuntimeMode === "full-access") return Effect.void;
  const pick = input.picked?.find(
    (selection) =>
      isAgentModePick(selection, input.descriptors) &&
      !input.held?.some((held) => held.id === selection.id && held.value === selection.value),
  );
  return pick === undefined
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: `Option ${pick.id} sets the agent's own mode, which T3 cannot hold to ${input.callerRuntimeMode}. Only a full-access caller may set it; leave it out.`,
        }),
      );
}

/** `options` without the agent's own mode, for work that starts where only full access may pick one. */
export const withoutAgentModePicks = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionSelection> | undefined =>
  options?.filter((selection) => !isAgentModePick(selection, descriptors));

/** Every option a provider instance advertises, across its models. */
export const providerOptionDescriptors = (
  provider:
    | {
        readonly models: ReadonlyArray<{
          readonly capabilities?:
            | { readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined }
            | null
            | undefined;
        }>;
      }
    | undefined,
): ReadonlyArray<ProviderOptionDescriptor> =>
  provider?.models.flatMap((model) => model.capabilities?.optionDescriptors ?? []) ?? [];

const workerProtocol = [
  "只做分配给你的部分。拆解与用户原意冲突时以原意为准，有歧义先澄清。",
  "需用户拍板时用 ask_question 或 request_user_input，让选项卡回到 Coordinator。",
  "执行可能耗时的非 daemon 命令时显式设置合理唤醒超时（如 NotificationTimeoutSeconds），避免无超时静默等待。",
  "默认首行用一句中文纯文本概括用户能看到的结果，供看板展示。随后依次写「用户可见变化」（前后差异）、「偏差与未测盲区」、「技术附录」（文件、提交、验证结果）。",
].join("\n");

const roleInstructions = {
  implementation: "按项目惯例做最小完整改动，验证受影响的行为。",
  review: "只读审查。按严重度列出可复现的问题、位置和影响，无发现也明确说明。",
  test: "先复现再验证，记录步骤、预期和实际结果，默认不改产品代码。",
  research: "查证一手来源，区分事实与推断，标明依据和不确定性。",
  design: "围绕用户流程给出方案，覆盖关键状态、可访问性和取舍。",
  general: "按目标交付，核实关键结论，说明必要假设。",
} satisfies Record<OrchestratorMcpTaskRole, string>;

// Keep all task-specific text after the shared and per-role cache prefixes.
export function taskPrompt(input: OrchestratorMcpDelegateTaskInput, context = ""): string {
  // Providers run a native slash command only when the prompt starts with one.
  if (SLASH_COMMAND_PATTERN.test(input.task.trimStart())) {
    return input.task;
  }
  const role = input.role ?? "general";
  const brief =
    input.userRequest === undefined
      ? input.task
      : `## Verbatim User Request\n${input.userRequest}\n\n## Coordinator Brief\n${input.task}`;
  return [workerProtocol, `${role}: ${roleInstructions[role]}`, context, brief]
    .filter(Boolean)
    .join("\n\n");
}
