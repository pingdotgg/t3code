import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { filterSharedServerPatch } from "./sharedSettings.ts";

const OLLAMA = "http://localhost:11434/v1";

describe("filterSharedServerPatch", () => {
  it.each(["missing", "disabled", "different-driver", "enabled"] as const)(
    "shares a custom model only when its target provider is enabled (%s)",
    (availability) => {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const selection = {
        instanceId,
        model: "gpt-5.6-luna",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      const instance = {
        driver: ProviderDriverKind.make(
          availability === "different-driver" ? "claudeAgent" : "codex",
        ),
        enabled: availability !== "disabled",
        config: {},
      };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: availability === "missing" ? {} : { [instanceId]: instance },
      };
      const patch = { sidebarAutoSettleAfterDays: 7, textGenerationModelSelection: selection };
      const sourceSettings = {
        ...settings,
        providerInstances: {
          [instanceId]: { ...instance, driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      };
      expect(filterSharedServerPatch(patch, settings, sourceSettings)).toEqual(
        availability === "enabled" ? patch : { sidebarAutoSettleAfterDays: 7 },
      );
    },
  );

  it.each([
    ["the same service", { kind: "openaiCompatible", baseUrl: OLLAMA }, true],
    ["another base URL", { kind: "openaiCompatible", baseUrl: "http://localhost:1234/v1" }, false],
    ["another kind", { kind: "anthropic", baseUrl: OLLAMA }, false],
    ["no source generator", null, false],
    ["unknown source settings", undefined, false],
  ] as const)(
    "shares a text generator model only when both generators match (%s)",
    (_label, source, shared) => {
      const instanceId = ProviderInstanceId.make("custom");
      const generator = {
        kind: "openaiCompatible" as const,
        baseUrl: OLLAMA,
        apiKey: "",
        enabled: true,
      };
      const settings = { ...DEFAULT_SERVER_SETTINGS, textGenerators: { custom: generator } };
      const sourceSettings =
        source === undefined
          ? undefined
          : {
              ...DEFAULT_SERVER_SETTINGS,
              textGenerators: source === null ? {} : { custom: { ...generator, ...source } },
            };
      const patch = {
        sidebarAutoSettleAfterDays: 7,
        textGenerationModelSelection: { instanceId, model: "llama3.2" },
      };
      expect(filterSharedServerPatch(patch, settings, sourceSettings)).toEqual(
        shared ? patch : { sidebarAutoSettleAfterDays: 7 },
      );
    },
  );
});
