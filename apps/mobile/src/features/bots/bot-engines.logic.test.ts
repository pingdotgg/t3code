import type { ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  BOT_DEFAULT_CLAUDE_MODEL,
  botModelLabel,
  botModelOptions,
  defaultBotModelOption,
} from "./bot-engines.logic";

const provider = (
  driver: string,
  instanceId: string,
  models: ReadonlyArray<{ slug: string; name: string; isLegacy?: boolean }>,
  extra: Partial<ServerProvider> = {},
) =>
  ({
    driver,
    instanceId,
    enabled: true,
    models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
    ...extra,
  }) as unknown as ServerProvider;

const providers = [
  provider("codex", "codex", [{ slug: "gpt-5.4", name: "GPT-5.4" }]),
  provider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    { slug: "claude-opus-4-1", name: "Claude Opus 4.1", isLegacy: true },
  ]),
  provider("antigravity", "antigravity", [{ slug: "gemini-pro", name: "Gemini Pro" }]),
  provider("pi", "pi", [{ slug: "hpc-deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }]),
  provider("cursor", "cursor", [{ slug: "auto", name: "Auto" }]),
];

describe("bot models", () => {
  it("offers only current Claude Code, Antigravity, and Pi models", () => {
    expect(botModelOptions(providers).map((option) => option.selection.model)).toEqual([
      "claude-opus-5-5",
      "claude-haiku-5-5",
      "gemini-pro",
      "hpc-deepseek/deepseek-v4.1-flash",
    ]);
  });

  it("skips disabled providers", () => {
    const disabled = [
      provider("claudeAgent", "claudeAgent", [{ slug: "claude-sonnet-5-5", name: "Sonnet" }], {
        enabled: false,
      }),
      provider("antigravity", "antigravity", [{ slug: "gemini-pro", name: "Gemini Pro" }]),
    ];
    expect(botModelOptions(disabled).map((option) => option.engine)).toEqual(["antigravity"]);
  });

  it("falls back to Claude and Antigravity models before the config loads, never Codex", () => {
    const fallback = botModelOptions(null);
    expect(new Set(fallback.map((option) => option.engine))).toEqual(
      new Set(["claude", "antigravity"]),
    );
    expect(fallback.some((option) => String(option.selection.instanceId) === "codex")).toBe(false);
    expect(botModelOptions([providers[0]!])).toEqual(fallback);
  });

  it("offers no Antigravity models when the environment only runs Claude", () => {
    const claudeOnly = botModelOptions([providers[1]!]);
    expect(claudeOnly.some((option) => option.engine === "antigravity")).toBe(false);
    expect(defaultBotModelOption(claudeOnly, "antigravity")).toBeUndefined();
  });

  it("starts Claude bots on Haiku", () => {
    expect(defaultBotModelOption(botModelOptions(providers), "claude")?.selection.model).toBe(
      "claude-haiku-5-5",
    );
    expect(defaultBotModelOption(botModelOptions(null), "claude")?.selection.model).toBe(
      BOT_DEFAULT_CLAUDE_MODEL,
    );
    expect(defaultBotModelOption(botModelOptions(providers), "antigravity")?.label).toBe(
      "Gemini Pro",
    );
  });

  it("names a bot's model, falling back to its slug", () => {
    const options = botModelOptions(providers);
    expect(
      botModelLabel(
        { instanceId: options[1]!.selection.instanceId, model: "claude-haiku-5-5" },
        options,
      ),
    ).toBe("Claude Haiku 5.5");
    expect(botModelLabel(null, options)).toBeNull();
    expect(
      botModelLabel({ instanceId: options[1]!.selection.instanceId, model: "mystery" }, options),
    ).toBe("mystery");
  });
});
