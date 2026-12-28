import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export type CodexSteerUpdate = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { readonly type: "steer.updated" }
>;

export interface CodexSteerState {
  // Stop can drop a steer after acknowledgement. Only its recorded user message proves delivery.
  pendingSteers?: Map<
    string,
    {
      readonly update: CodexSteerUpdate;
      readonly message: ProviderAdapter.ProviderAdapterTurnMessage;
      readonly reference?: true;
    }
  >;
  lastRecordedSteer?: ProviderAdapter.ProviderAdapterTurnMessage;
  carriedSteersRecorded?: true;
}

type Turn = Pick<ProviderAdapter.ProviderAdapterTurnInput, "threadId" | "runId" | "message">;

export function recordCodexSteers(
  context: CodexSteerState & { readonly input: Turn; readonly subagent: unknown },
  clientId: string | null | undefined,
): ReadonlyArray<CodexSteerUpdate> {
  if (clientId == null) return [];
  const steer = context.pendingSteers?.get(clientId);
  if (steer !== undefined) {
    context.pendingSteers?.delete(clientId);
    // Codex reads a finished task's notice mid-turn, but the user's prompt still drives Tab suggestions.
    if (steer.message.delegatedCompletion === undefined) context.lastRecordedSteer = steer.message;
    return [
      {
        ...steer.update,
        status: steer.reference === true ? "pending" : "completed",
        atPromptStart: true,
      },
    ];
  }
  // Both item/started and item/completed can report this prompt. A subagent shares its parent's input.
  const { message, threadId, runId } = context.input;
  if (
    context.subagent !== null ||
    context.carriedSteersRecorded ||
    message.carriedSteerMessageIds === undefined ||
    clientId !== message.messageId
  )
    return [];
  context.carriedSteersRecorded = true;
  return message.carriedSteerMessageIds.map((messageId) => ({
    type: "steer.updated",
    driver: ProviderDriverKind.make("codex"),
    threadId,
    runId,
    messageId,
    status: "completed",
  }));
}
