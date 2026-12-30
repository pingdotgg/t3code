import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  resolveReportedProviderEnabled,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type {
  TandemVoiceProvider,
  TruSphereVoiceAvailability,
} from "@t3tools/contracts/tandemVoice";

import { type M, type Msg, mSource, msg } from "gt-i18n";

import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";
import { hasFeatureFlag } from "./state/server.ts";

export interface TandemModelChoice {
  readonly id: string;
  readonly label: string;
  readonly selection: ModelSelection;
}

type TandemConfigLike = Pick<ServerConfig, "featureFlags" | "settings">;

/** True when a server offers Tandem and the user has it turned on. */
export function isTandemEnabled(config: TandemConfigLike | null | undefined): boolean {
  return hasFeatureFlag(config, "desktopControl") && config?.settings.enableDesktopControl === true;
}

/**
 * The drawn cursor and today's pill with its voice exist only on a Mac server; on Windows the pill
 * comes with the live session (`hasTandemLiveSession`). Reads the server's platform, never the
 * client's.
 */
export function hasTandemPill(
  config:
    | { readonly environment: Pick<ServerConfig["environment"], "platform" | "capabilities"> }
    | null
    | undefined,
): boolean {
  return config?.environment.platform.os === "darwin";
}

/** Whether something can draw the live session's pill and cards on this server's screen. */
export function hasTandemLiveSession(config: Parameters<typeof hasTandemPill>[0]): boolean {
  return hasTandemPill(config) || drawsTandemInApp(config);
}

/** On Windows the desktop app draws them, so a server that runs without it has none. */
export function drawsTandemInApp(config: Parameters<typeof hasTandemPill>[0]): boolean {
  return config?.environment.capabilities.tandemSurface === true;
}

/** The live session setting's description on a Windows server, which hears only through TruSphere. */
export const tandemLiveSessionOnWindows = (): string | Msg =>
  msg(
    "Tandem takes additions and corrections while it works, and runs several things at once. Click its pill at the top of the screen to type to it. It answers on cards near your pointer. What you type goes to a fast model on a subscription you're signed in to. To talk to it, press Control twice, or tap Control and then hold it. On Windows it can hear you only while it's connected through TruSphere.",
  );

/** Careful voice and real-time voice are mutually exclusive. */
export function tandemVoiceModePatch(
  setting: "desktopControlCarefulVoice" | "desktopControlRealtimeVoice",
  enabled: boolean,
): ServerSettingsPatch {
  if (!enabled) return { [setting]: false };
  return setting === "desktopControlRealtimeVoice"
    ? { desktopControlRealtimeVoice: true, desktopControlCarefulVoice: false }
    : { desktopControlCarefulVoice: true, desktopControlRealtimeVoice: false };
}

/** Choices for `desktopControlStreamFps`; 0 is off. */
export const TANDEM_STREAM_FPS_OPTIONS = [0, 1, 2] as const;

export interface TandemVoiceProviderOption {
  readonly id: TandemVoiceProvider;
  readonly label: string;
  readonly privacyNotice: string | null;
}

/**
 * Voice backends shown in Settings > Tandem > Voice.
 * Gemini Live is only offered when TruSphere explicitly says the signed-in user may use it.
 */
export function tandemVoiceProviderOptions(
  availability: TruSphereVoiceAvailability | null | undefined,
  resolve: M = mSource,
): ReadonlyArray<TandemVoiceProviderOption> {
  const options: TandemVoiceProviderOption[] = [
    { id: "apple", label: resolve(msg("Apple (on this Mac)")), privacyNotice: null },
  ];
  if (availability?.allowed) {
    const gemini = availability.providers.find((p) => p.provider === "gemini_live");
    if (gemini) {
      options.push({
        id: "gemini_live",
        label: resolve(msg("Gemini Live")),
        privacyNotice: gemini.privacyNotice,
      });
    }
  }
  return options;
}

/** What Settings says under the voice picker: Google's notice whenever Gemini Live is on offer. */
export function tandemVoiceProviderDescription(
  options: ReadonlyArray<TandemVoiceProviderOption>,
  resolve: M = mSource,
): string {
  const notice = options.find((option) => option.id === "gemini_live")?.privacyNotice ?? null;
  if (notice === null) return resolve(msg("Speech is turned into text on this Mac."));
  return [
    resolve(
      msg(
        "Gemini Live talks with you while the pill listens, and hands real work to the Tandem agent. The switches below are for Apple voice only.",
      ),
    ),
    notice,
  ].join(" ");
}

/** Effective voice provider: falls back to Apple if Gemini Live is no longer permitted by TruSphere. */
export function effectiveTandemVoiceProvider(
  saved: TandemVoiceProvider,
  availability: TruSphereVoiceAvailability | null | undefined,
): TandemVoiceProvider {
  if (
    saved === "gemini_live" &&
    tandemVoiceProviderOptions(availability).some((o) => o.id === "gemini_live")
  ) {
    return "gemini_live";
  }
  return "apple";
}

function modelChoiceId(instanceId: ProviderInstanceId, model: string): string {
  return `${instanceId}\0${model}`;
}

/** Parses an id returned by `tandemActorModelOptions` / `tandemPlannerModelOptions`. */
export function parseTandemModelChoiceId(id: string): ModelSelection | null {
  const sep = id.indexOf("\0");
  if (sep <= 0 || sep >= id.length - 1) return null;
  return {
    instanceId: id.slice(0, sep) as ProviderInstanceId,
    model: id.slice(sep + 1),
  };
}

function providerLabelFor(provider: ServerConfig["providers"][number]): string {
  return resolveProviderInstanceDisplayName({
    instanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName,
  });
}

function modelLabelFor(slug: string, name?: string): string {
  return name || slug;
}

function listTandemModels(
  config: ServerConfig,
  kind: "actor" | "planner",
  current: ModelSelection | null,
): ReadonlyArray<TandemModelChoice> {
  const choices: TandemModelChoice[] = [];
  const seen = new Set<string>();
  const { settings } = config;
  const isGenerator = (instanceId: ProviderInstanceId) =>
    Object.hasOwn(settings.textGenerators, instanceId);

  for (const provider of config.providers) {
    const generator = isGenerator(provider.instanceId);
    if (kind === "actor") {
      if (!generator || provider.supportsTextGeneration === false) continue;
    } else if (generator) {
      continue;
    }
    if (
      !generator &&
      isProviderDriverKind(provider.driver) &&
      !isManagedDriverAllowed(config.managedPolicy, provider.driver)
    ) {
      continue;
    }
    const enabled = resolveReportedProviderEnabled(settings, null, provider);
    const available =
      enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      !(provider.driver === "antigravity" && provider.availability === "unavailable");
    const providerLabel = providerLabelFor(provider);
    for (const model of provider.models) {
      const isCurrent =
        current !== null &&
        current.instanceId === provider.instanceId &&
        (current.model === model.slug || model.aliases?.includes(current.model) === true);
      if (!available && !isCurrent) continue;
      const id = modelChoiceId(provider.instanceId, model.slug);
      if (seen.has(id)) continue;
      seen.add(id);
      choices.push({
        id,
        label: `${providerLabel} · ${modelLabelFor(model.slug, model.name)}`,
        selection: { instanceId: provider.instanceId, model: model.slug },
      });
    }
  }

  if (current !== null) {
    const id = modelChoiceId(current.instanceId, current.model);
    if (!seen.has(id)) {
      const provider = config.providers.find(
        (candidate) => candidate.instanceId === current.instanceId,
      );
      const providerLabel = provider ? providerLabelFor(provider) : current.instanceId;
      choices.unshift({
        id,
        label: `${providerLabel} · ${current.model}`,
        selection: current,
      });
    }
  }

  return choices;
}

/** Fast vision API models available for Tandem's actor slot. */
export function tandemActorModelOptions(config: ServerConfig): ReadonlyArray<TandemModelChoice> {
  return listTandemModels(config, "actor", config.settings.desktopControlActorModelSelection);
}

/** Coding-agent models available for Tandem's planner slot. */
export function tandemPlannerModelOptions(config: ServerConfig): ReadonlyArray<TandemModelChoice> {
  return listTandemModels(config, "planner", config.settings.desktopControlPlannerModelSelection);
}

/** Human-readable label for a saved Tandem model selection, or null when off/default. */
export function formatTandemModelSelection(
  config: ServerConfig,
  selection: ModelSelection | null,
): string | null {
  if (selection === null) return null;
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  if (!provider) return selection.model;
  const providerLabel = providerLabelFor(provider);
  const model =
    provider.models.find((candidate) => candidate.slug === selection.model) ??
    provider.models.find((candidate) => candidate.aliases?.includes(selection.model));
  return `${providerLabel} · ${modelLabelFor(selection.model, model?.name)}`;
}
