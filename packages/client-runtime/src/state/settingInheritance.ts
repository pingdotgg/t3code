import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadEnvMode, WorktreeSubmodules } from "@t3tools/contracts/environment";
import type { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import {
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  IdleCompactionMode,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import {
  PROJECT_FILE_BACKED_SETTINGS,
  type ProjectFileBackedSettingKey,
} from "@t3tools/contracts/t3ProjectFile";
import {
  clearProjectSettingsOverrides,
  type ProjectSettingSources,
} from "@t3tools/shared/projectSettings";
import * as Equal from "effect/Equal";
import { type M, mSource, type Msg, msg, part, plural } from "gt-i18n";

import { idleCompactionModeLabel } from "../contractLabels.ts";

export function resolveEnvModeLabel(mode: ThreadEnvMode, resolve: M = mSource): string {
  return mode === "worktree" ? resolve(msg("New worktree")) : resolve(msg("Current checkout"));
}

export const WORKTREE_SUBMODULES_LABELS: Record<WorktreeSubmodules, string> = {
  recursive: msg("Recursive"),
  "top-level": msg("Top level only"),
  none: msg("Skip"),
};

export const PULL_REQUEST_MERGE_METHOD_LABELS: Record<PullRequestMergeMethod, string> = {
  merge: msg("Merge"),
  squash: msg("Squash and merge"),
  rebase: msg("Rebase and merge"),
  "fast-forward": msg("Fast-forward merge"),
};

const PROJECT_SCOPED_KEYS = new Set<string>(PROJECT_SCOPED_SERVER_SETTING_KEYS);

export function isProjectScopedSettingKey(key: string): key is ProjectScopedServerSettingKey {
  return PROJECT_SCOPED_KEYS.has(key);
}

/** The fields of an object setting a row edits: one, or several (the rest belong to other rows). */
export type SettingField = string | readonly string[];

/** A row's part of an object setting value; any other value comes back as is. */
export function pickSettingField(value: unknown, field: SettingField | undefined): unknown {
  if (field === undefined || typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  return typeof field === "string"
    ? record[field]
    : Object.fromEntries(field.map((name) => [name, record[name]]));
}

/** A row that edits fields of an object setting resets only those fields, keeping the rest of the override. */
export function clearProjectOverrideField(
  settings: ServerSettings,
  projectId: ProjectId,
  keys: readonly ProjectScopedServerSettingKey[],
  field: SettingField | undefined,
): ProjectSettingsOverrides | null {
  const current = settings.projectSettingsOverrides[projectId];
  if (field === undefined || current === undefined) {
    return clearProjectSettingsOverrides(settings, projectId, keys);
  }
  const names = typeof field === "string" ? [field] : field;
  const next: Record<string, unknown> = { ...current };
  for (const key of keys) {
    const override = next[key];
    const inherited: unknown = settings[key];
    if (
      typeof override === "object" &&
      override !== null &&
      typeof inherited === "object" &&
      inherited !== null &&
      names.every((name) => Object.hasOwn(inherited, name))
    ) {
      const kept = { ...override, ...(pickSettingField(inherited, names) as object) };
      if (!Equal.equals(kept, inherited)) {
        next[key] = kept;
        continue;
      }
    }
    delete next[key];
  }
  return Object.keys(next).length === 0 ? null : (next as ProjectSettingsOverrides);
}

export interface ProjectOverrideEntry {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/** For a row that edits one field of an object setting, an override counts only when that field differs. */
export function overrideChangesField(
  override: unknown,
  inherited: unknown,
  field: SettingField | undefined,
): boolean {
  if (field === undefined) return true;
  return !Equal.equals(pickSettingField(override, field), pickSettingField(inherited, field));
}

export function listProjectOverrides(
  environments: readonly {
    readonly environmentId: EnvironmentId;
    readonly serverConfig: { readonly settings: ServerSettings } | null;
  }[],
  keys: readonly (keyof ServerSettings)[],
  field?: SettingField,
): readonly ProjectOverrideEntry[] {
  const scoped = keys.filter(isProjectScopedSettingKey);
  if (scoped.length === 0) return [];
  return environments.flatMap((environment) => {
    const settings = environment.serverConfig?.settings;
    if (!settings) return [];
    return Object.entries(settings.projectSettingsOverrides).flatMap(([projectId, entry]) =>
      scoped.some(
        (key) =>
          Object.hasOwn(entry, key) && overrideChangesField(entry[key], settings[key], field),
      )
        ? [{ environmentId: environment.environmentId, projectId: projectId as ProjectId }]
        : [],
    );
  });
}

/** Where a setting is read: an environment, or a project's checkout on it. */
interface InheritanceTarget {
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  readonly sources: ProjectSettingSources;
}

export interface InheritanceLayer {
  readonly key: "project" | "environment" | "t3.json" | "built-in";
  readonly label: string;
  readonly value: string;
  readonly effective: boolean;
  readonly set: boolean;
}

const WRITING_STYLE_LABELS: Record<string, string> = {
  repo_conventions: msg("Repository conventions"),
  conventional_commits: msg("Conventional Commits"),
  custom: msg("Custom instructions"),
};

const AGENT_FEEDBACK_MODE_LABELS: Record<string, string> = {
  off: msg("Off"),
  "on-request": msg("When I ask"),
  auto: msg("Automatic"),
};

const MODE_LABELS: Record<
  "defaultRuntimeMode" | "responseStreamingMode" | "branchNamingMode",
  Readonly<Record<string, string | Msg>>
> = {
  defaultRuntimeMode: {
    "approval-required": msg("Supervised"),
    "auto-accept-edits": msg("Auto-accept edits"),
    auto: msg("Auto"),
    "full-access": msg("Full access"),
  },
  responseStreamingMode: {
    turn: msg("After the turn"),
    paragraph: msg("Finished paragraphs"),
  },
  branchNamingMode: {
    static: msg("Static prefix"),
    semantic: msg("Semantic prefix"),
    custom: msg("Custom instructions"),
  },
};

const BACKGROUND_ACTIVITY_PROFILE_LABELS: Record<string, string | Msg> = {
  balanced: msg("Balanced"),
  performance: msg("Performance"),
  "battery-saver": msg("Battery saver"),
  custom: msg({ context: "background activity power profile" })`Advanced`,
};

export function formatSettingValue(
  key: keyof ServerSettings,
  value: unknown,
  resolve: M = mSource,
): string {
  if (value === null || value === undefined) {
    return key === "pullRequestMergeMethod"
      ? resolve(msg("Last selected"))
      : key === "sidebarAutoSettleAfterDays"
        ? resolve(msg("Never"))
        : key === "defaultModelSelection"
          ? resolve(msg("Automatic"))
          : key === "sourceControlWriterModelSelection"
            ? resolve(msg("Text generation model"))
            : key === "reviewGuideModelSelection"
              ? resolve(msg("Source control writer model"))
              : key === "defaultThreadEnvMode" || key === "worktreeSubmodules"
                ? resolve(msg("Inherit"))
                : resolve(msg("Not set"));
  }
  if (typeof value === "boolean") {
    return value
      ? resolve(msg({ context: "setting value" })`On`)
      : resolve(msg({ context: "setting value" })`Off`);
  }
  if (typeof value === "number") {
    return key === "sidebarAutoSettleAfterDays"
      ? resolve(
          msg`${plural(
            { count: value },
            {
              one: part`${{ count: value }} day`,
              other: part`${{ count: value }} days`,
            },
          )}`,
        )
      : String(value);
  }
  if (typeof value === "string") {
    if (key === "defaultThreadEnvMode" && (value === "local" || value === "worktree")) {
      return resolveEnvModeLabel(value, resolve);
    }
    if (key === "worktreeSubmodules" && value in WORKTREE_SUBMODULES_LABELS) {
      return resolve(WORKTREE_SUBMODULES_LABELS[value as WorktreeSubmodules]);
    }
    if (key in MODE_LABELS) {
      const label = MODE_LABELS[key as keyof typeof MODE_LABELS][value];
      if (label !== undefined) return resolve(label);
    }
    if (key === "pullRequestMergeMethod" && value in PULL_REQUEST_MERGE_METHOD_LABELS) {
      return resolve(
        PULL_REQUEST_MERGE_METHOD_LABELS[value as keyof typeof PULL_REQUEST_MERGE_METHOD_LABELS],
      );
    }
    if (key === "idleCompaction" || key === "compactIdleThreads") {
      const mode = IdleCompactionMode.literals.find((candidate) => candidate === value);
      if (mode) return idleCompactionModeLabel(mode, resolve);
    }
    return value === "" ? resolve(msg("Empty")) : value;
  }
  if (Array.isArray(value)) {
    return resolve(
      msg`${plural(
        { count: value.length },
        {
          one: part`${{ count: value.length }} item`,
          other: part`${{ count: value.length }} items`,
        },
      )}`,
    );
  }
  if (typeof value === "object") {
    if (key === "backgroundActivity" && "profile" in value && typeof value.profile === "string") {
      const label = BACKGROUND_ACTIVITY_PROFILE_LABELS[value.profile];
      return label ? resolve(label) : value.profile;
    }
    if ("model" in value && typeof value.model === "string") return value.model;
    if ("mode" in value && typeof value.mode === "string") {
      if (key === "worktreeCleanup") {
        return value.mode === "off"
          ? resolve(msg({ context: "setting value" })`Off`)
          : resolve(msg({ context: "setting value" })`Custom`);
      }
      if (key === "agentFeedback") {
        const label = AGENT_FEEDBACK_MODE_LABELS[value.mode];
        return label ? resolve(label) : value.mode;
      }
      return key === "sourceControlWritingStyle"
        ? (() => {
            const label = WRITING_STYLE_LABELS[value.mode];
            return label ? resolve(label) : value.mode;
          })()
        : value.mode;
    }
  }
  return resolve(msg({ context: "setting value" })`Custom`);
}

export function settingValueForLayer(settings: ServerSettings, key: keyof ServerSettings): unknown {
  return key === "idleCompaction" || key === "compactIdleThreads"
    ? globalIdleCompaction(settings)
    : settings[key];
}

export function isEnvironmentSettingCustomized(
  settings: ServerSettings,
  key: keyof ServerSettings,
  field?: SettingField,
): boolean {
  return !Equal.equals(
    pickSettingField(settingValueForLayer(settings, key), field),
    pickSettingField(settingValueForLayer(DEFAULT_SERVER_SETTINGS, key), field),
  );
}

/** Matches resolveProjectSettings order. */
export function settingInheritanceLayers(
  target: InheritanceTarget,
  environmentSettings: ServerSettings,
  key: keyof ServerSettings,
  resolve: M = mSource,
  field?: SettingField,
): readonly InheritanceLayer[] {
  const pick = (value: unknown): unknown => pickSettingField(value, field);
  const environmentValue = pick(settingValueForLayer(environmentSettings, key));
  const defaultValue = pick(settingValueForLayer(DEFAULT_SERVER_SETTINGS, key));
  const keySource = isProjectScopedSettingKey(key) ? target.sources[key] : "environment";
  const source =
    keySource === "project" &&
    !overrideChangesField(
      target.settings[key],
      settingValueForLayer(environmentSettings, key),
      field,
    )
      ? "environment"
      : keySource;
  const environmentSet = !Equal.equals(environmentValue, defaultValue);
  const fileBacked = isProjectFileBackedSettingKey(key);
  const layers: InheritanceLayer[] = [];
  if (target.projectId !== null && isProjectScopedSettingKey(key)) {
    layers.push({
      key: "project",
      label: resolve(msg("Project")),
      value:
        source === "project"
          ? formatSettingValue(key, pick(target.settings[key]), resolve)
          : resolve(msg("Inherits")),
      effective: source === "project",
      set: source === "project",
    });
  }
  layers.push({
    key: "environment",
    label: target.label,
    value: environmentSet
      ? formatSettingValue(key, environmentValue, resolve)
      : resolve(msg("Inherits")),
    effective: source === "environment" && environmentSet,
    set: environmentSet,
  });
  if (fileBacked && target.projectId !== null) {
    layers.push({
      key: "t3.json",
      label: "t3.json",
      value:
        source === "t3.json"
          ? formatSettingValue(key, pick(target.settings[key]), resolve)
          : resolve(msg("Inherits")),
      effective: source === "t3.json",
      set: source === "t3.json",
    });
  }
  // File-backed defaults come from the resolver, not the schema's decoded null.
  const builtIn = fileBacked ? pick(PROJECT_FILE_BACKED_SETTINGS[key].builtIn) : defaultValue;
  layers.push({
    key: "built-in",
    label: resolve(msg({ context: "built-in default value" })`Default`),
    value: formatSettingValue(key, builtIn, resolve),
    effective: source === "environment" && !environmentSet,
    set: true,
  });
  return layers;
}

function isProjectFileBackedSettingKey(
  key: keyof ServerSettings,
): key is ProjectFileBackedSettingKey {
  return Object.hasOwn(PROJECT_FILE_BACKED_SETTINGS, key);
}
