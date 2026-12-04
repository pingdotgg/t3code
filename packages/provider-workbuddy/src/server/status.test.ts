// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { WorkBuddySettings } from "../settings.ts";
import {
  WORKBUDDY_BUILTIN_MODELS,
  WORKBUDDY_PRESENTATION,
  discoverWorkBuddyCommandsForCwd,
  discoverWorkBuddySkills,
  loadWorkBuddyCatalogModels,
  parseWorkBuddyModelsJson,
  parseWorkBuddyProductConfigModels,
  resolveWorkBuddyExecutable,
} from "./status.ts";

const settings = (overrides: Partial<WorkBuddySettings> = {}): WorkBuddySettings => ({
  enabled: true,
  binaryPath: "codebuddy",
  cliEntryPath: "",
  homePath: "",
  launchArgs: "",
  customModels: [],
  ...overrides,
});

describe("WorkBuddy status", () => {
  it("exposes presentation and resolves binary paths", () => {
    expect(WORKBUDDY_PRESENTATION.displayName).toBe("WorkBuddy");
    expect(WORKBUDDY_BUILTIN_MODELS.length).toBeGreaterThan(0);
    expect(resolveWorkBuddyExecutable(settings(), "/home/dev")).toEqual({
      command: "codebuddy",
      prefixArgs: [],
    });
    expect(resolveWorkBuddyExecutable(settings({ binaryPath: "~/bin/wb" }), "/home/dev")).toEqual({
      command: NodePath.join("/home/dev", "bin/wb"),
      prefixArgs: [],
    });
  });

  it("parses models.json entries with context windows and reasoning support", () => {
    const parsed = parseWorkBuddyModelsJson(
      JSON.stringify([
        {
          id: "deepseek-r1-0528",
          name: "DeepSeek R1",
          supportsReasoning: true,
        },
        { id: "kimi-k2", name: "Kimi K2" },
      ]),
    );
    expect(parsed.map((m) => m.slug)).toEqual(["deepseek-r1-0528", "kimi-k2"]);
    expect(parsed[0]?.capabilities?.optionDescriptors?.length).toBeGreaterThan(0);
  });

  it("takes the account's model catalog from the cached product config", () => {
    const parsed = parseWorkBuddyProductConfigModels(
      JSON.stringify({
        models: [
          {
            id: "glm-5.4",
            name: "GLM-5.4",
            maxInputTokens: 1_000_000,
            maxOutputTokens: 32_768,
            supportsToolCall: true,
            supportsReasoning: true,
            reasoning: { supportedEfforts: ["low", "high", "max"] },
          },
          {
            id: "auto",
            name: "Auto",
            maxInputTokens: 176_000,
            maxOutputTokens: 24_000,
            supportsToolCall: true,
            isDefault: true,
          },
          // Media models have no token limits and cannot run a coding turn.
          { id: "hy-image-3.5", name: "HY-Image-3.5", tags: ["text-to-image"] },
          // A model that refuses tool calls cannot back an agent session.
          {
            id: "quick-answer",
            name: "quick-answer",
            maxInputTokens: 200_000,
            supportsToolCall: false,
          },
          // Routing groups point at a local server that exists only in the app that made them.
          {
            id: "custom-local:auto/deepseek-v4.1-flash",
            name: "Deepseek-V4.1-Flash · routing group",
            maxInputTokens: 1_000_000,
            supportsToolCall: true,
          },
        ],
      }),
    );
    expect(parsed.map((m) => m.slug)).toEqual(["glm-5.4", "auto"]);
    expect(parsed[0]?.capabilities?.optionDescriptors?.[0]?.type).toBe("select");
    expect(parsed[1]?.isDefault).toBe(true);
  });

  it.effect("prefers the cached product catalog over the compiled-in fallback", () =>
    Effect.gen(function* () {
      const configDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wb-catalog-"));
      try {
        const cacheDir = NodePath.join(configDir, "cache");
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(cacheDir, "acc-product-config-v3-1-a.json"),
          JSON.stringify({
            models: [
              {
                id: "glm-5.4",
                name: "GLM-5.4",
                maxInputTokens: 1_000_000,
                supportsToolCall: true,
              },
            ],
          }),
        );
        const models = yield* loadWorkBuddyCatalogModels(
          configDir,
          settings({ homePath: configDir }),
        );
        expect(models.some((m) => m.slug === "glm-5.4")).toBe(true);
        expect(models.some((m) => m.slug === "glm-5.0-ioa")).toBe(false);
      } finally {
        NodeFS.rmSync(configDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("loads catalog models, skills, and slash commands from configDir", () =>
    Effect.gen(function* () {
      const configDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wb-status-"));
      try {
        NodeFS.writeFileSync(
          NodePath.join(configDir, "models.json"),
          JSON.stringify([{ id: "custom-wb-model", name: "Custom WB Model" }]),
        );
        NodeFS.mkdirSync(NodePath.join(configDir, "skills", "code-review"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(configDir, "skills", "code-review", "SKILL.md"),
          "---\ndescription: Review code changes carefully\n---\nInstructions",
        );
        NodeFS.mkdirSync(NodePath.join(configDir, "commands"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(configDir, "commands", "deploy.md"),
          "---\ndescription: Deploy build\n---\nRun deploy",
        );

        const models = yield* loadWorkBuddyCatalogModels(
          configDir,
          settings({ homePath: configDir }),
        );
        expect(models.some((m) => m.slug === "custom-wb-model")).toBe(true);

        const skills = yield* discoverWorkBuddySkills(configDir);
        expect(skills.map((s) => s.name)).toContain("code-review");

        const commands = yield* discoverWorkBuddyCommandsForCwd(configDir, configDir);
        expect(commands.map((c) => c.name)).toContain("deploy");
      } finally {
        NodeFS.rmSync(configDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
