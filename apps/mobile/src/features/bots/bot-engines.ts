import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

export type BotEngine = "default" | "claude" | "antigravity";

const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const ANTIGRAVITY_INSTANCE = ProviderInstanceId.make("antigravity");

/** Bots run on Claude Code or Antigravity; the platform owns their memory and services. */
export const BOT_ENGINE_OPTIONS: ReadonlyArray<{
  readonly value: BotEngine;
  readonly label: string;
  /** Product names stay English. */
  readonly translated: boolean;
}> = [
  {
    value: "default",
    label: msg("Default", { $context: "bot engine, the server's choice" }),
    translated: true,
  },
  { value: "claude", label: "Claude", translated: false },
  { value: "antigravity", label: "Antigravity", translated: false },
];

export function botEngineSelection(engine: BotEngine): ModelSelection | null {
  if (engine === "claude") {
    return {
      instanceId: CLAUDE_INSTANCE,
      model:
        DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")] ?? "claude-sonnet-5-5",
    };
  }
  if (engine === "antigravity") {
    return { instanceId: ANTIGRAVITY_INSTANCE, model: ANTIGRAVITY_DEFAULT_MODEL };
  }
  return null;
}

export function botEngineOf(selection: ModelSelection | null): BotEngine {
  if (selection?.instanceId === CLAUDE_INSTANCE) return "claude";
  if (selection?.instanceId === ANTIGRAVITY_INSTANCE) return "antigravity";
  return "default";
}
