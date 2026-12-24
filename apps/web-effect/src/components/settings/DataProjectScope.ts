import { projectKey } from "@t3tools/client-runtime/state/entities";
import { PROJECT_SCOPED_SERVER_SETTING_KEYS } from "@t3tools/contracts/settings";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { projectRefOf } from "../../model.ts";
import type { DataServerSettings, DataSettingsPatch } from "../../services/SettingsDataApi.ts";
import { scopeProjectKey } from "./CoreScopeSentence.ts";
import type { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { Settings } from "../../ui/index.ts";

// apps/web's project scope (useScopedSettings + planScopedSettingsPatch): with a project picked in
// the scope sentence, project-scoped settings read that project's overrides over the environment
// value and write into `projectSettingsOverrides`; environment-wide settings stay read-only.

const PROJECT_SCOPED_KEYS: ReadonlySet<string> = new Set(PROJECT_SCOPED_SERVER_SETTING_KEYS);

export const ENVIRONMENT_WIDE_NOTE = msg(
  "Environment-wide setting. Select All projects to change it.",
);

/** apps/web's lock on a preference saved on this device, which a project scope can't change. */
export const DEVICE_PREFERENCE_NOTE = msg(
  "Saved on this device. Select All projects to change it.",
);

/** Why device preferences are read-only in the page's scope: a project or checkout is picked. */
export const devicePreferenceLock = (
  props: Pick<SettingsSectionProps, "projectScope" | "checkoutScope">,
  m: Messages,
): string | null =>
  (props.projectScope ?? null) !== null || (props.checkoutScope ?? null) !== null
    ? m(DEVICE_PREFERENCE_NOTE)
    : null;

/** The page's environment's project ids in the picked project group, or [] for all projects. */
export function projectScopeMembers(props: SettingsSectionProps): ReadonlyArray<ProjectId> {
  const scope = props.projectScope;
  if (scope === undefined || scope === null) return [];
  const own = props.environmentId ?? props.serverSummary?.environmentId ?? null;
  const checkout = props.checkoutScope ?? null;
  return props.projects
    .filter(
      (project) =>
        project.environmentId === own &&
        scopeProjectKey(project) === scope &&
        (checkout === null || projectKey(projectRefOf(project)) === checkout),
    )
    .map((project) => project.id);
}

/** The settings a project-scoped section shows: the first member's overrides over the rest. */
export function scopedDataSettings(
  settings: DataServerSettings,
  members: ReadonlyArray<ProjectId>,
): DataServerSettings {
  const first = members[0];
  if (first === undefined) return settings;
  const overrides = settings.projectSettingsOverrides[first] ?? {};
  const applied = Object.fromEntries(
    Object.entries(overrides).filter(
      ([key, value]) => value !== undefined && value !== null && key in settings,
    ),
  );
  return { ...settings, ...applied } as DataServerSettings;
}

/**
 * The write a patch becomes in project scope: each member's override entry, or `refused` when the
 * patch touches an environment-wide setting (apps/web leaves those rows inert there).
 */
export function scopedDataPatch(
  settings: DataServerSettings | null,
  patch: DataSettingsPatch,
  members: ReadonlyArray<ProjectId>,
): { readonly patch: DataSettingsPatch } | { readonly refused: true } {
  if (members.length === 0) return { patch };
  if (settings === null) return { refused: true };
  const entries = Object.entries(patch);
  if (entries.some(([key]) => !PROJECT_SCOPED_KEYS.has(key))) return { refused: true };
  const overrides = Object.fromEntries(
    members.map((projectId) => {
      const next: Record<string, unknown> = {
        ...settings.projectSettingsOverrides[projectId],
      };
      for (const [key, value] of entries) {
        // Inherit sends null, which removes the override.
        if (value === null) delete next[key];
        else next[key] = value;
      }
      return [projectId, next];
    }),
  );
  return { patch: { projectSettingsOverrides: overrides } as DataSettingsPatch };
}

/** Runs `write` with the patch as the scope stores it, or `refuse` for an environment-wide one. */
export function scopedWrite<A, B>(
  settings: DataServerSettings | null,
  patch: DataSettingsPatch,
  members: ReadonlyArray<ProjectId>,
  write: (patch: DataSettingsPatch) => A,
  refuse: () => B,
): A | B {
  const scoped = scopedDataPatch(settings, patch, members);
  return "refused" in scoped ? refuse() : write(scoped.patch);
}

/** A settings row that apps/web leaves inert under a project scope: environment-wide settings. */
export const EnvironmentRow = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  m: Messages,
  environmentWide: boolean,
  options: Parameters<typeof Settings.Row<M, C>>[1],
) =>
  Settings.Row(
    h,
    environmentWide
      ? {
          ...options,
          reset: null,
          control: Settings.InertControl(h, {
            control: options.control,
            reason: m(ENVIRONMENT_WIDE_NOTE),
            label: options.title,
          }),
        }
      : options,
  );

/**
 * A settings row saved on this device: its control inert, with `lock` as the reason, under a
 * project scope. An editor below the row locks itself with `lockedBlock`.
 */
export const DeviceRow = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  lock: string | null,
  options: Parameters<typeof Settings.Row<M, C>>[1],
) =>
  lock === null || options.control === undefined
    ? Settings.Row(h, options)
    : Settings.Row(h, {
        ...options,
        reset: null,
        control: Settings.InertControl(h, {
          control: options.control,
          reason: lock,
          label: options.title,
        }),
      });

/** An editor under a device-preference row, kept visible but unusable, saying why on hover. */
export const lockedBlock = <M>(h: Html.H<M>, lock: string | null, editor: View.Input<M>) =>
  lock === null
    ? editor
    : h.div.attr("inert", "").attr("title", lock).class("block w-full opacity-50").children(editor);
