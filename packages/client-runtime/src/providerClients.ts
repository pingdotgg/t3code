import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  isProviderDriverKind,
  readProviderPreparationSelection,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ServerProvider,
  type ServerProviderPlugin,
} from "@t3tools/contracts";
import { acpRegistryClient } from "@t3tools/provider-acp-registry/client";
import {
  makeProviderClientRegistry,
  type ProviderClientDefinition,
  type ProviderIcon,
} from "@t3tools/provider-core/client";
import { modelShortName } from "@t3tools/provider-core/modelShortName";
import { cursorClient } from "@t3tools/provider-cursor/client";
import { fxClient } from "@t3tools/provider-fx/client";
import { kiroClient } from "@t3tools/provider-kiro/client";
import { museClient } from "@t3tools/provider-muse/client";
import { openCodeClient } from "@t3tools/provider-opencode/client";
import { piClient } from "@t3tools/provider-pi/client";
import { initializeProviderPluginClients } from "./providerPlugins.ts";

// OpenRouter's Ink and Cloud glyphs from https://openrouter.ai/brand.
export const openRouterIcon: ProviderIcon = {
  viewBox: "0 0 1024 730",
  fill: { light: "#03080A", dark: "#FCFCFE" },
  paths: [
    {
      d: "M795.893 0C915.776 0 1012.95 97.9963 1012.95 218.88C1012.95 339.764 915.776 437.76 795.893 437.76L1011.2 654.869C1038.55 682.447 1019.18 729.6 980.504 729.6H361.77C161.97 729.6 0 566.273 0 364.8C0 163.327 161.97 0 361.77 0L795.893 0ZM361.77 145.92C241.89 145.92 144.708 243.916 144.708 364.8C144.708 485.684 241.89 583.68 361.77 583.68C481.649 583.68 578.831 485.684 578.831 364.8C578.831 243.916 481.649 145.92 361.77 145.92Z",
    },
  ],
};

// ElevenLabs' two-bar mark from https://elevenlabs.io/brand.
export const elevenLabsIcon: ProviderIcon = {
  viewBox: "0 0 24 24",
  fill: { light: "#000000", dark: "#FFFFFF" },
  paths: [{ d: "M7 3h3.5v18H7zM13.5 3H17v18h-3.5z" }],
};

// xAI's mark, used by its speech APIs.
export const xaiIcon: ProviderIcon = {
  viewBox: "0 0 24 24",
  fill: { light: "#0F0F0F", dark: "#F5F5F5" },
  paths: [
    {
      d: "M9.26905 15.284L17.2479 9.36086C17.6391 9.07047 18.1981 9.18374 18.3845 9.63478C19.3655 12.0135 18.9272 14.8721 16.9755 16.8349C15.0238 18.7976 12.3082 19.228 9.8261 18.2477L7.1146 19.5102C11.0037 22.1834 15.7263 21.5223 18.6774 18.5525C21.0182 16.1985 21.7432 12.9897 21.0653 10.0961L21.0714 10.1023C20.0884 5.85143 21.3131 4.15233 23.8218 0.677913C23.8812 0.595532 23.9406 0.513151 24 0.428711L20.6987 3.74866V3.73836L9.267 15.2861",
    },
    {
      d: "M7.62249 16.7237C4.83113 14.0422 5.3124 9.89222 7.69417 7.49905C9.45541 5.72786 12.341 5.00497 14.86 6.06768L17.5653 4.81138C17.0779 4.45714 16.4533 4.07613 15.7365 3.80839C12.4966 2.46764 8.6178 3.13492 5.98413 5.78141C3.45081 8.32904 2.65415 12.2463 4.02219 15.5889C5.04412 18.0871 3.36889 19.8541 1.68137 21.6377C1.08337 22.2699 0.483318 22.9022 0 23.5716L7.62045 16.7257",
    },
  ],
};

export let providerClients = makeProviderClientRegistry([
  {
    driverKind: ProviderDriverKind.make("codex"),
    label: "Codex",
    modelFamilies: ["GPT-", "GPT "],
    acpRegistryAgentIds: ["codex-acp"],
    settingsSchema: CodexSettings,
  },
  {
    driverKind: ProviderDriverKind.make("claudeAgent"),
    label: "Claude",
    modelFamilies: ["Claude "],
    acpRegistryAgentIds: ["claude-acp"],
    settingsSchema: ClaudeSettings,
  },
  cursorClient,
  fxClient,
  openCodeClient,
  {
    driverKind: ProviderDriverKind.make("antigravity"),
    label: "Antigravity",
    modelFamilies: ["Gemini "],
    acpRegistryAgentIds: ["antigravity-acp"],
    settingsSchema: AntigravitySettings,
    nativeCommandsShadowSkills: true,
  },
  kiroClient,
  museClient,
  piClient,
  acpRegistryClient,
]);

// Initialize before importing UI modules that snapshot the catalog at module scope.
export function initializeProviderClients(
  definitions: ReadonlyArray<ProviderClientDefinition>,
  plugins: ReadonlyArray<ServerProviderPlugin> = [],
) {
  const registry = makeProviderClientRegistry(definitions);
  initializeProviderPluginClients(plugins);
  providerClients = registry;
}

export function getProviderClient(driver: string | null | undefined) {
  return isProviderDriverKind(driver) ? providerClients.get(driver) : undefined;
}

export function resolveModelShortName(
  model: { readonly name: string; readonly shortName?: string | undefined },
  driverKind: ProviderDriverKind | null | undefined,
): string | undefined {
  if (model.shortName) return model.shortName;
  const families = driverKind ? providerClients.get(driverKind)?.modelFamilies : undefined;
  return modelShortName(model.name, families ?? []);
}

export function isPreparationCatalogStale(
  provider: ServerProvider,
  instance: ProviderInstanceConfig | undefined,
): boolean {
  return (
    provider.preparationCatalog !== undefined &&
    instance !== undefined &&
    readProviderPreparationSelection(instance.environment) !== provider.preparationCatalog.selection
  );
}

export function isPreparationUnavailable(
  provider: ServerProvider | undefined,
  instance: ProviderInstanceConfig | undefined,
  model?: string,
): boolean {
  if (provider?.preparationCatalog !== undefined) {
    return (
      !provider.installed ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable" ||
      isPreparationCatalogStale(provider, instance) ||
      (model !== undefined && !provider.models.some(({ slug }) => slug === model))
    );
  }
  return (
    (!provider || provider.availability === "unavailable") &&
    readProviderPreparationSelection(instance?.environment) !== undefined
  );
}
