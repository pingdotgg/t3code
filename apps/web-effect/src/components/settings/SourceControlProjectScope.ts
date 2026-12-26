import {
  DEFAULT_SERVER_SETTINGS,
  type ClientServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Struct from "effect/Struct";

import {
  SOURCE_CONTROL_INHERITANCE_KEYS,
  type AgentsModelChoice,
  type AgentsSourceControlPatch,
  type AgentsSourceControlSettings,
} from "../../domain/settings/AgentsSourceControlModel.ts";
import { overrideChangesField, type SettingField } from "./DataSettingInheritance.ts";

// apps/web's project scope on Source control & issues: with a project picked, the Repositories
// and writing rows read that project's overrides over the environment value and write into
// `projectSettingsOverrides`. Review guides on/off and host credentials stay environment-wide.

type ServerPatch = typeof ClientServerSettingsPatch.Type;
type Overrides = NonNullable<
  AgentsSourceControlSettings["inheritance"]["projectSettingsOverrides"][ProjectId]
>;

/** The override keys each row of the page writes, for its reset. */
export const PROJECT_OVERRIDE_KEYS = {
  defaultAutoPull: ["defaultAutoPull"],
  removeAgentCreditsOnMerge: ["removeAgentCreditsOnMerge"],
  pullRequestMergeMethod: ["pullRequestMergeMethod"],
  sourceControlWritingStyle: ["sourceControlWritingStyle"],
  followChangeRequestTemplates: ["sourceControlWritingStyle"],
  reviewGuideInstructions: ["reviewGuideInstructions"],
} as const;
export type ProjectOverrideRow = keyof typeof PROJECT_OVERRIDE_KEYS;

/** The writing style's fields each of its two rows edits. */
export const PROJECT_OVERRIDE_FIELDS: Partial<Record<ProjectOverrideRow, SettingField>> = {
  sourceControlWritingStyle: ["mode", "customInstructions"],
  followChangeRequestTemplates: "followChangeRequestTemplates",
};

const choice = (selection: ModelSelection | null): AgentsModelChoice | null =>
  selection === null
    ? null
    : {
        instanceId: selection.instanceId,
        model: selection.model,
        ...(Array.isArray(selection.options) ? { options: selection.options } : {}),
      };

const selectionOf = (value: AgentsModelChoice | null): ModelSelection | null =>
  value === null
    ? null
    : {
        instanceId: value.instanceId,
        model: value.model,
        ...(value.options === undefined || value.options.length === 0
          ? {}
          : { options: value.options }),
      };

const overridesOf = (
  settings: AgentsSourceControlSettings,
  members: ReadonlyArray<ProjectId>,
): Overrides | undefined => {
  const first = members[0];
  return first === undefined ? undefined : settings.inheritance.projectSettingsOverrides[first];
};

/** Whether the picked project overrides a row's setting (apps/web shows its reset then). */
export const hasProjectOverride = (
  settings: AgentsSourceControlSettings,
  members: ReadonlyArray<ProjectId>,
  row: ProjectOverrideRow,
): boolean => {
  const overrides = overridesOf(settings, members);
  const field = PROJECT_OVERRIDE_FIELDS[row];
  return (
    overrides !== undefined &&
    PROJECT_OVERRIDE_KEYS[row].some(
      (key) =>
        Object.hasOwn(overrides, key) &&
        overrideChangesField(overrides[key], settings.inheritance[key], field),
    )
  );
};

/** The page's values as the picked project sees them; the environment's without a project. */
export function scopedSourceControl(
  settings: AgentsSourceControlSettings,
  members: ReadonlyArray<ProjectId>,
): AgentsSourceControlSettings {
  const overrides = overridesOf(settings, members);
  if (overrides === undefined) return settings;
  const style = overrides.sourceControlWritingStyle;
  // apps/web's resolveProjectSettings: an override whose provider is off gives way to the environment's.
  const unusable = settings.unusableProjectModels[members[0]!] ?? [];
  const usable = (key: (typeof unusable)[number]) =>
    overrides[key] !== undefined && !unusable.includes(key);
  return {
    ...settings,
    writingMode: style?.mode ?? settings.writingMode,
    customInstructions: style?.customInstructions ?? settings.customInstructions,
    followChangeRequestTemplates:
      style?.followChangeRequestTemplates ?? settings.followChangeRequestTemplates,
    reviewGuideInstructions: overrides.reviewGuideInstructions ?? settings.reviewGuideInstructions,
    writerModel: usable("sourceControlWriterModelSelection")
      ? choice(overrides.sourceControlWriterModelSelection ?? null)
      : settings.writerModel,
    reviewGuideModel: usable("reviewGuideModelSelection")
      ? choice(overrides.reviewGuideModelSelection ?? null)
      : settings.reviewGuideModel,
    defaultAutoPull: overrides.defaultAutoPull ?? settings.defaultAutoPull,
    removeAgentCreditsOnMerge:
      overrides.removeAgentCreditsOnMerge ?? settings.removeAgentCreditsOnMerge,
    pullRequestMergeMethod:
      overrides.pullRequestMergeMethod === undefined
        ? settings.pullRequestMergeMethod
        : overrides.pullRequestMergeMethod,
  };
}

/**
 * A page patch as the picked project stores it: each member's override entry, or null when it
 * touches an environment-wide setting. A writing style override replaces the whole style.
 */
export function projectSourceControlPatch(
  settings: AgentsSourceControlSettings,
  members: ReadonlyArray<ProjectId>,
  patch: AgentsSourceControlPatch,
): ServerPatch | null {
  if (patch.reviewGuidesEnabled !== undefined || patch.sourceControlHosts !== undefined) {
    return null;
  }
  const scoped = scopedSourceControl(settings, members);
  const fields: Overrides = {
    ...(patch.writingStyle === undefined
      ? {}
      : {
          sourceControlWritingStyle: {
            mode: patch.writingStyle.mode ?? scoped.writingMode,
            customInstructions: patch.writingStyle.customInstructions ?? scoped.customInstructions,
            followChangeRequestTemplates:
              patch.writingStyle.followChangeRequestTemplates ??
              scoped.followChangeRequestTemplates,
          },
        }),
    ...(patch.reviewGuideInstructions === undefined
      ? {}
      : { reviewGuideInstructions: patch.reviewGuideInstructions }),
    ...(patch.writerModel === undefined
      ? {}
      : { sourceControlWriterModelSelection: selectionOf(patch.writerModel) }),
    ...(patch.reviewGuideModel === undefined
      ? {}
      : { reviewGuideModelSelection: selectionOf(patch.reviewGuideModel) }),
    ...(patch.defaultAutoPull === undefined ? {} : { defaultAutoPull: patch.defaultAutoPull }),
    ...(patch.removeAgentCreditsOnMerge === undefined
      ? {}
      : { removeAgentCreditsOnMerge: patch.removeAgentCreditsOnMerge }),
    ...(patch.pullRequestMergeMethod === undefined
      ? {}
      : { pullRequestMergeMethod: patch.pullRequestMergeMethod }),
  };
  return {
    projectSettingsOverrides: Object.fromEntries(
      members.map((projectId) => [
        projectId,
        { ...settings.inheritance.projectSettingsOverrides[projectId], ...fields },
      ]),
    ),
  };
}

/**
 * Drops a row's overrides from every member, so the project inherits again. A row that edits
 * some fields of the writing style resets only those, keeping the project's other choices.
 */
export function clearProjectOverridesPatch(
  settings: AgentsSourceControlSettings,
  members: ReadonlyArray<ProjectId>,
  row: ProjectOverrideRow,
): ServerPatch {
  const drop = Struct.omit<Overrides, (typeof PROJECT_OVERRIDE_KEYS)[typeof row]>(
    PROJECT_OVERRIDE_KEYS[row],
  );
  const inherited = settings.inheritance.sourceControlWritingStyle;
  const clear = (current: Overrides): Overrides => {
    const style = current.sourceControlWritingStyle;
    if (PROJECT_OVERRIDE_FIELDS[row] === undefined || style === undefined) return drop(current);
    const kept =
      row === "followChangeRequestTemplates"
        ? { ...style, followChangeRequestTemplates: inherited.followChangeRequestTemplates }
        : { ...style, mode: inherited.mode, customInstructions: inherited.customInstructions };
    return Equal.equals(kept, inherited)
      ? drop(current)
      : { ...current, sourceControlWritingStyle: kept };
  };
  return {
    projectSettingsOverrides: Object.fromEntries(
      members.map((projectId) => [
        projectId,
        clear(settings.inheritance.projectSettingsOverrides[projectId] ?? {}),
      ]),
    ),
  };
}

/**
 * What the page shows while the environment in scope can't be reached: the built-in defaults,
 * drawn inert, as apps/web's rows read without a connected target.
 */
export const UNREACHABLE_SOURCE_CONTROL_SETTINGS: AgentsSourceControlSettings = {
  inheritance: Struct.pick(DEFAULT_SERVER_SETTINGS, SOURCE_CONTROL_INHERITANCE_KEYS),
  writingMode: DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle.mode,
  customInstructions: DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle.customInstructions,
  followChangeRequestTemplates:
    DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle.followChangeRequestTemplates,
  reviewGuidesEnabled: DEFAULT_SERVER_SETTINGS.reviewGuidesEnabled,
  reviewGuideInstructions: DEFAULT_SERVER_SETTINGS.reviewGuideInstructions,
  writerModel: null,
  reviewGuideModel: null,
  textGenerationModel: null,
  models: [],
  textGeneratorIds: [],
  textGenerators: [],
  unusableProjectModels: {},
  defaultAutoPull: DEFAULT_SERVER_SETTINGS.defaultAutoPull,
  removeAgentCreditsOnMerge: DEFAULT_SERVER_SETTINGS.removeAgentCreditsOnMerge,
  pullRequestMergeMethod: DEFAULT_SERVER_SETTINGS.pullRequestMergeMethod,
  credentials: {},
  hostSettings: {},
  issueTrackerAccounts: false,
  managedBy: {},
};
