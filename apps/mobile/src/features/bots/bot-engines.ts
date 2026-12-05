import { msg } from "gt-react-native";

export type BotEngine = "default" | "claude" | "antigravity" | "pi";

/** Bots run on Claude Code, Antigravity, or Pi; the platform owns their memory and services. */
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
  { value: "pi", label: "Pi", translated: false },
];
