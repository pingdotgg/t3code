import type {
  ManagedPolicySummary,
  ServerConfig,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { isModelSelectionProviderEnabled } from "@t3tools/shared/serverSettings";
import * as Struct from "effect/Struct";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

const SHARED_SERVER_SETTING_KEYS = [
  "continueThreadsAfterServerUpdate",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "newWorktreesStartFromOrigin",
  "sourceControlWritingStyle",
  "textGenerationModelSelection",
] as const satisfies ReadonlyArray<keyof ServerSettings & keyof ServerSettingsPatch>;

const SHARED_KEY_SET = new Set<string>(SHARED_SERVER_SETTING_KEYS);

export function splitSharedServerPatch(patch: ServerSettingsPatch): {
  sharedPatch: ServerSettingsPatch;
  localPatch: ServerSettingsPatch;
} {
  const sharedPatch: Record<string, unknown> = {};
  const localPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SHARED_KEY_SET.has(key)) {
      sharedPatch[key] = value;
    } else {
      localPatch[key] = value;
    }
  }
  return {
    sharedPatch: sharedPatch as ServerSettingsPatch,
    localPatch: localPatch as ServerSettingsPatch,
  };
}

export function filterSharedServerPatch(
  patch: ServerSettingsPatch,
  settings?: ServerSettings,
  sourceSettings = settings,
  targetIsSource = false,
): ServerSettingsPatch {
  const instanceId =
    patch.textGenerationModelSelection?.instanceId ??
    sourceSettings?.textGenerationModelSelection.instanceId;
  if (
    !targetIsSource &&
    patch.textGenerationModelSelection &&
    (!settings ||
      (instanceId !== undefined &&
        (sourceSettings?.providerInstances[instanceId]?.driver ?? instanceId) !==
          (settings.providerInstances[instanceId]?.driver ?? instanceId)) ||
      !isModelSelectionProviderEnabled(settings, {
        ...settings.textGenerationModelSelection,
        ...patch.textGenerationModelSelection,
      }))
  ) {
    patch = Struct.omit(patch, ["textGenerationModelSelection"]);
  }
  return settings ? patch : Struct.omit(patch, ["continueThreadsAfterServerUpdate"]);
}

export function supportsSharedSettingsSync(environment: {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

export interface ScopedTelemetryTarget {
  readonly settings: Pick<ServerSettings, "telemetryEnabled">;
  readonly serverConfig: Pick<
    ServerConfig,
    "environment" | "managedPolicy" | "observability"
  > | null;
}

export interface ScopedTelemetryState {
  /** First managed policy turning telemetry off across selected targets, if any. */
  readonly policyOff: ManagedPolicySummary | undefined;
  /** Deduplicated environment variable names forcing telemetry off across selected targets. */
  readonly envVars: ReadonlyArray<string>;
  /** True when targets are present and every target supports `telemetrySetting`. */
  readonly settingAvailable: boolean;
  /** True when policy or an environment variable forces telemetry off on any target. */
  readonly lockedOff: boolean;
  /** Uniform effective value across targets, or `null` when empty or mixed. */
  readonly value: boolean | null;
  /** True when two or more targets have different effective telemetry values. */
  readonly mixed: boolean;
  /** True when the control cannot be toggled (locked off or unsupported on any target). */
  readonly disabled: boolean;
}

export function selectScopedTelemetryState(
  targets: ReadonlyArray<ScopedTelemetryTarget>,
): ScopedTelemetryState {
  const policyOff = targets
    .map((target) => target.serverConfig?.managedPolicy)
    .find((policy) => policy?.limits?.telemetry === false);
  const envVars = [
    ...new Set(
      targets.flatMap((target) => {
        const variable = target.serverConfig?.observability?.telemetryDisabledByEnv;
        return variable ? [variable] : [];
      }),
    ),
  ];
  const settingAvailable =
    targets.length > 0 &&
    targets.every(
      (target) => target.serverConfig?.environment.capabilities.telemetrySetting === true,
    );
  const lockedOff = policyOff !== undefined || envVars.length > 0;
  const effectiveValues = targets.map((target) => {
    const config = target.serverConfig;
    const targetLockedOff =
      config?.managedPolicy?.limits?.telemetry === false ||
      Boolean(config?.observability?.telemetryDisabledByEnv);
    return targetLockedOff ? false : target.settings.telemetryEnabled;
  });
  const mixed =
    effectiveValues.length > 1 && effectiveValues.some((entry) => entry !== effectiveValues[0]);
  const value = effectiveValues.length === 0 || mixed ? null : (effectiveValues[0] ?? false);
  return {
    policyOff,
    envVars,
    settingAvailable,
    lockedOff,
    value,
    mixed,
    disabled: lockedOff || !settingAvailable,
  };
}
