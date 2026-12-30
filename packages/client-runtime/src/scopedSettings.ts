import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  isNullableProjectSettingsOverride,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Equal from "effect/Equal";

import { projectWorktreeCleanupOverride } from "./worktreeCleanupSettings.ts";

const MODEL_SELECTION_KEYS: ReadonlySet<string> = new Set<ProjectScopedServerSettingKey>([
  "defaultModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
]);

/** Whether a mobile settings scope shows Fast worktree checkout, on its page and in search. */
export const offersFastWorktreeCheckout = (
  environments: ReadonlyArray<{ readonly serverConfig: Pick<ServerConfig, "environment"> }>,
  projectSelected: boolean,
): boolean =>
  !projectSelected &&
  environments.length > 0 &&
  environments.every(
    ({ serverConfig }) => serverConfig.environment.capabilities.fastWorktreeCheckout === true,
  );

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A project's overrides with `patch` applied. Overrides store whole objects, so a patch of some
 * fields is completed from what the project uses now.
 */
export function patchProjectOverrides(
  settings: ServerSettings,
  projectId: ProjectId,
  patch: ServerSettingsPatch,
): ProjectSettingsOverrides {
  const effective = resolveProjectSettings(settings, projectId).settings;
  const next: Record<string, unknown> = { ...settings.projectSettingsOverrides[projectId] };
  for (const [key, value] of Object.entries<unknown>(patch)) {
    if (key === "worktreeCleanup" && patch.worktreeCleanup != null) {
      next[key] = projectWorktreeCleanupOverride(settings, projectId, patch.worktreeCleanup);
      continue;
    }
    // Inherit sends null; remove overrides whose keys cannot store null.
    if (
      value === null &&
      !isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey)
    ) {
      delete next[key];
      continue;
    }
    const base: unknown = effective[key as keyof ServerSettings];
    if (!isPlainObject(value) || !isPlainObject(base)) {
      next[key] = value;
      continue;
    }
    // A new model must not inherit the previous model's options.
    next[key] =
      MODEL_SELECTION_KEYS.has(key) && (value.instanceId !== undefined || value.model !== undefined)
        ? { instanceId: base.instanceId, model: base.model, ...value }
        : { ...base, ...value };
  }
  return next as ProjectSettingsOverrides;
}

export function scopedSettingsAreMixed(
  targets: readonly { readonly settings: ServerSettings }[],
  keys: readonly (keyof ServerSettings)[],
): boolean {
  const first = targets[0];
  return (
    first !== undefined &&
    targets.some((candidate) =>
      keys.some((key) => !Equal.equals(first.settings[key], candidate.settings[key])),
    )
  );
}

interface ScopedWrite {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

/** What `plan` sends to one environment once its settings are `settings`; `write` is the first plan. */
export function replanScopedWrite<
  Target extends {
    readonly environment: {
      readonly environmentId: EnvironmentId;
      readonly serverConfig: { readonly settings: ServerSettings };
    };
  },
>(
  targets: readonly Target[],
  plan: (targets: readonly Target[]) => readonly ScopedWrite[],
  write: ScopedWrite,
  settings: ServerSettings | null,
): ServerSettingsPatch {
  if (settings === null) return write.patch;
  const current = targets.map((target) =>
    target.environment.environmentId === write.environmentId
      ? {
          ...target,
          environment: {
            ...target.environment,
            serverConfig: { ...target.environment.serverConfig, settings },
          },
        }
      : target,
  );
  return (
    plan(current).find((next) => next.environmentId === write.environmentId)?.patch ?? write.patch
  );
}
