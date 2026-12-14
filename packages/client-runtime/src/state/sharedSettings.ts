import type {
  EnvironmentId,
  MathRenderingPreference,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  isModelSelectionProviderEnabled,
  isNewerMathRendering,
} from "@t3tools/shared/serverSettings";
import { Atom } from "effect/reactivity";
import * as Struct from "effect/Struct";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

const SHARED_SERVER_SETTING_KEYS = [
  "mathRendering",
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

type MathConfig = { readonly settings: Pick<ServerSettings, "mathRendering"> };

export function createSharedMathRenderingAtom(
  configs: Atom.Atom<ReadonlyMap<EnvironmentId, MathConfig>>,
) {
  return Atom.make((get) => {
    let latest: MathRenderingPreference | undefined;
    for (const config of get(configs).values()) {
      const choice = config.settings.mathRendering;
      if (choice && isNewerMathRendering(choice, latest)) latest = choice;
    }
    return latest;
  }).pipe(Atom.withLabel("shared-math-rendering"));
}

interface LocalMathRendering {
  readonly mathRenderingEnabled?: boolean;
  readonly mathRenderingUpdatedAt?: number;
}

export function editMathRendering(local: LocalMathRendering, enabled: boolean, now: number) {
  const updatedAt = Math.max(now, (local.mathRenderingUpdatedAt ?? 0) + 1);
  return {
    clientPatch: { mathRenderingEnabled: enabled, mathRenderingUpdatedAt: updatedAt },
    serverPatch: { mathRendering: { enabled, updatedAt } },
  };
}

export function incomingMathRenderingPatch(
  local: LocalMathRendering,
  remote: MathRenderingPreference | undefined,
) {
  if (!remote) return null;
  const current = {
    enabled: local.mathRenderingEnabled === true,
    updatedAt: local.mathRenderingUpdatedAt ?? 0,
  };
  if (!isNewerMathRendering(remote, current)) return null;
  return { mathRenderingEnabled: remote.enabled, mathRenderingUpdatedAt: remote.updatedAt };
}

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
