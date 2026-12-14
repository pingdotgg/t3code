import { it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import { AcpRegistrySettings } from "../settings.ts";
import { acpRegistryPromptUsageFlavor } from "./adapter.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const flavorFor = (input: Parameters<typeof decodeSettings>[0]) =>
  acpRegistryPromptUsageFlavor(decodeSettings(input));

it("enables both per-turn usage flags for the Kilo registry agent", () => {
  expect(flavorFor({ source: "registry", agentId: "kilo" })).toEqual({
    reportsPerTurnPromptUsage: true,
    geminiPromptUsage: true,
  });
});

it("enables both per-turn usage flags for a local Kilo binary", () => {
  expect(flavorFor({ source: "local", commandPath: "/opt/kilo/bin/kilo.exe" })).toEqual({
    reportsPerTurnPromptUsage: true,
    geminiPromptUsage: true,
  });
});

it("keeps glm on the prompt-usage gate without the gemini mapping", () => {
  expect(flavorFor({ source: "registry", agentId: "glm-acp-agent" })).toEqual({
    reportsPerTurnPromptUsage: true,
  });
});

it("leaves an unlisted agent without usage flags", () => {
  expect(flavorFor({ source: "registry", agentId: "devin" })).toEqual({});
});

it("does not treat a longer local binary name as Kilo", () => {
  expect(flavorFor({ source: "local", commandPath: "/opt/bin/kilofoo" })).toEqual({});
});
