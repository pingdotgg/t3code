import type { Bot, BotUpsertInput } from "@t3tools/contracts/bots";
import type { BotId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

/** Key tying an in-flight model pick to the bot and persisted selection it replaces. */
export function botModelSelectionKey(botId: BotId, selection: ModelSelection): string {
  return `${botId}:${selection.instanceId}:${selection.model}`;
}

/** Brain bots use machine-level provider settings; project bots apply project overrides. */
export function botProviderSettingsProjectId(
  bot: Pick<Bot, "brainPath" | "projectId">,
): ProjectId | null {
  return bot.brainPath !== undefined ? null : bot.projectId;
}

export function isSameBotModelSelection(
  current: ModelSelection,
  instanceId: ProviderInstanceId,
  model: string,
): boolean {
  return current.instanceId === instanceId && current.model === model;
}

/**
 * Updates only a bot's model selection while preserving every unrelated field.
 * Optional fields (`avatarColor`, `avatarCharacter`, `fallbackModelSelections`, `gateway`,
 * `access`) are omitted so `BotService.upsert` keeps their stored values untouched.
 */
export function botModelUpsertInput(bot: Bot, modelSelection: ModelSelection): BotUpsertInput {
  return {
    id: bot.id,
    name: bot.name,
    kind: bot.kind,
    ...(bot.avatar !== undefined ? { avatar: bot.avatar } : {}),
    instructions: bot.instructions,
    modelSelection,
    runtimeMode: bot.runtimeMode,
    projectId: bot.projectId,
    workspaceStrategy: bot.workspaceStrategy,
    toolPolicy: bot.toolPolicy,
    wake: bot.wake,
    enabled: bot.enabled,
  };
}

/**
 * Matches `useApplyThreadModelPick`: only persist a thread-level model update immediately when
 * staying on the same provider instance; cross-instance switches wait in the composer draft so a
 * live session isn't detached mid-conversation.
 */
export function activeThreadModelSyncAction(
  activeThreadModelSelection: ModelSelection | null | undefined,
  nextSelection: ModelSelection,
): "set" | "release" | "keep-draft" {
  if (
    activeThreadModelSelection == null ||
    activeThreadModelSelection.instanceId !== nextSelection.instanceId
  ) {
    return "keep-draft";
  }
  return activeThreadModelSelection.model === nextSelection.model ? "release" : "set";
}
