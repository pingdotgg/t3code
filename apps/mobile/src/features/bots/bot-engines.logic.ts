import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";

export type BotModelEngine = "claude" | "antigravity" | "pi";

/** Bots run on Claude Code, Antigravity, or Pi; other providers are not bot engines. */
const BOT_ENGINE_BY_DRIVER: Readonly<Record<string, BotModelEngine>> = {
  claudeAgent: "claude",
  antigravity: "antigravity",
  pi: "pi",
};

/** The cheapest Claude model, which the server also falls back to for a bot without one. */
export const BOT_DEFAULT_CLAUDE_MODEL = "claude-haiku-5-5";

export interface BotModelOption {
  readonly key: string;
  readonly engine: BotModelEngine;
  readonly selection: ModelSelection;
  readonly label: string;
}

export const botModelKey = (selection: ModelSelection) =>
  `${selection.instanceId}\u0000${selection.model}`;

function option(
  engine: BotModelEngine,
  instanceId: string,
  model: string,
  label: string,
): BotModelOption {
  const selection = { instanceId: ProviderInstanceId.make(instanceId), model };
  return { key: botModelKey(selection), engine, selection, label };
}

// Shown until the environment's config lists its own models.
const FALLBACK_MODEL_OPTIONS: ReadonlyArray<BotModelOption> = [
  option("claude", "claudeAgent", BOT_DEFAULT_CLAUDE_MODEL, "Claude Haiku 5.5"),
  option("claude", "claudeAgent", "claude-sonnet-5-5", "Claude Sonnet 5.5"),
  option("claude", "claudeAgent", "claude-opus-5-5", "Claude Opus 5.5"),
  option("antigravity", "antigravity", ANTIGRAVITY_DEFAULT_MODEL, "Antigravity"),
];

/** The Claude Code and Antigravity models an environment offers a bot. */
export function botModelOptions(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
): ReadonlyArray<BotModelOption> {
  const engineProviders = (providers ?? []).filter(
    (provider) => provider.enabled && BOT_ENGINE_BY_DRIVER[provider.driver] !== undefined,
  );
  const multipleInstances = (engine: BotModelEngine) =>
    engineProviders.filter((provider) => BOT_ENGINE_BY_DRIVER[provider.driver] === engine).length >
    1;
  const options = engineProviders.flatMap((provider) => {
    const engine = BOT_ENGINE_BY_DRIVER[provider.driver];
    if (engine === undefined) return [];
    return provider.models
      .filter((model) => model.isLegacy !== true)
      .map((model) =>
        option(
          engine,
          provider.instanceId,
          model.slug,
          multipleInstances(engine) && provider.displayName
            ? `${provider.displayName} · ${model.name}`
            : model.name,
        ),
      );
  });
  return options.length > 0 ? options : FALLBACK_MODEL_OPTIONS;
}

/** The model an engine starts on: Claude's Haiku, else the engine's first model. */
export function defaultBotModelOption(
  options: ReadonlyArray<BotModelOption>,
  engine: BotModelEngine,
): BotModelOption | undefined {
  const forEngine = options.filter((candidate) => candidate.engine === engine);
  return (
    (engine === "claude"
      ? forEngine.find((candidate) => candidate.selection.model.includes("haiku"))
      : undefined) ?? forEngine[0]
  );
}

/** A bot's model by name, or null when the bot uses the server's default. */
export function botModelLabel(
  selection: ModelSelection | null,
  options: ReadonlyArray<BotModelOption>,
): string | null {
  if (selection === null) return null;
  const key = botModelKey(selection);
  return (
    options.find((candidate) => candidate.key === key)?.label ??
    FALLBACK_MODEL_OPTIONS.find((candidate) => candidate.key === key)?.label ??
    selection.model
  );
}
