import { projectKey } from "@t3tools/client-runtime/state/entities";
import { PROJECT_SCOPED_SERVER_SETTING_KEYS, type ProjectId } from "@t3tools/contracts";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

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
  "Environment-wide setting. Select an environment to change it.",
);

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

/**
 * apps/web's inert control: an environment-wide setting under a project scope stays visible but
 * can't be used, and its focusable wrapper names why. apps/web shows the reason in a tooltip; the
 * src/ui Tooltip takes only a <button> trigger, which can't wrap a control, so this keeps `title`.
 */
const InertControl = <M>(h: Html.H<M>, control: View.Input<M>, message: string) =>
  h.span
    .attr("tabindex", "0")
    .attr("title", message)
    .attr("aria-label", message)
    .class(
      "flex w-full items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[32rem]/settings-row:w-auto",
    )
    .children(
      h.div
        .attr("inert", "")
        .class("flex w-full items-center gap-2 opacity-50 @min-[32rem]/settings-row:w-auto")
        .children(control),
    );

/** A settings row that apps/web leaves inert under a project scope: environment-wide settings. */
export const EnvironmentRow = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  m: MFunctionType,
  environmentWide: boolean,
  options: Parameters<typeof Settings.Row<M, C>>[1],
) =>
  Settings.Row(
    h,
    environmentWide
      ? {
          ...options,
          reset: null,
          control: InertControl(h, options.control, m(ENVIRONMENT_WIDE_NOTE)),
        }
      : options,
  );
