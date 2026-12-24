import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import { idleCompactionModeLabel } from "@t3tools/client-runtime/contract-labels";
import {
  AgentFeedbackMode,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  IdleCompactionMode,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { PROJECT_FILE_BACKED_SETTINGS } from "@t3tools/contracts/t3ProjectFile";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { msg, plural, part } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M as Messages } from "gt-i18n";
import { Check, Layers } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, LucideIcon, Popover } from "../../ui/index.ts";
import { scopeProjectKey, scopeProjectLabel } from "./CoreScopeSentence.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";
import { projectScopeMembers } from "./DataProjectScope.ts";
import type { SettingsSectionProps } from "./SettingsSectionProps.ts";

// apps/web's SettingInheritance: the layers icon beside a setting's title, whose popover shows
// where its value comes from (the project, the environment, or the built-in default) and which
// projects override it. One environment's chain; the t3.json layer needs the server's resolved
// sources, which the settings stream doesn't carry.

type SettingKey = Exclude<keyof ServerSettings, "projectSettingsOverrides">;
/** The slice of server settings one badge reads; data and core sections both hold one. */
type InheritanceSettings<K extends SettingKey> = Pick<
  ServerSettings,
  K | "projectSettingsOverrides"
>;

const PROJECT_SCOPED: ReadonlySet<string> = new Set(PROJECT_SCOPED_SERVER_SETTING_KEYS);

const Layer = Schema.Struct({
  key: Schema.Literals(["project", "environment", "built-in"]),
  label: Schema.String,
  value: Schema.String,
  effective: Schema.Boolean,
  set: Schema.Boolean,
});

const State = Schema.Literals(["default", "environment", "inherited", "overridden", "mixed"]);

const SettingInheritanceProps = Schema.Struct({
  summary: Schema.String,
  state: State,
  environmentLabel: Schema.String,
  machine: EnvironmentMachineKind,
  layers: Schema.Array(Layer),
  overriding: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
});
type SettingInheritanceProps = typeof SettingInheritanceProps.Type;

const SettingInheritanceMessage = UiSchema.TaggedEnum({
  RequestedOpenPopover: {},
  RequestedClosePopover: {},
});

const ENV_MODE_LABELS: Record<string, string> = {
  local: msg("Current checkout"),
  worktree: msg("New worktree"),
};
const SUBMODULE_LABELS: Record<string, string> = {
  recursive: msg("Recursive"),
  "top-level": msg("Top level only"),
  none: msg("Skip"),
};
const MERGE_METHOD_LABELS: Record<string, string> = {
  merge: msg("Merge"),
  squash: msg("Squash and merge"),
  rebase: msg("Rebase and merge"),
  "fast-forward": msg("Fast-forward merge"),
};
const WRITING_STYLE_LABELS: Record<string, string> = {
  repo_conventions: msg("Repository conventions"),
  conventional_commits: msg("Conventional Commits"),
  custom: msg("Custom instructions"),
};

/** The agent feedback picker's labels in Maintenance, which its inherited values show too. */
export const AGENT_FEEDBACK_MODE_LABELS: Record<AgentFeedbackMode, string> = {
  off: msg("Off"),
  "on-request": msg("When I ask"),
  auto: msg("Automatic"),
};

const isAgentFeedbackMode = Schema.is(AgentFeedbackMode);

const BACKGROUND_ACTIVITY_PROFILE_LABELS: Record<string, Marked> = {
  balanced: msg("Balanced"),
  performance: msg("Performance"),
  "battery-saver": msg("Battery saver"),
  custom: msg({ context: "background activity power profile" })`Advanced`,
};

const isIdleCompactionMode = Schema.is(IdleCompactionMode);
const isIdleCompactionKey = (key: string) =>
  key === "idleCompaction" || key === "compactIdleThreads";

/** apps/web's settingValueForLayer: idle compaction reads its legacy switch too. */
function layerValue<K extends SettingKey>(settings: InheritanceSettings<K>, key: K): unknown {
  if (!isIdleCompactionKey(key)) return settings[key];
  const mode = "idleCompaction" in settings ? settings.idleCompaction : undefined;
  const legacy = "compactIdleThreads" in settings ? settings.compactIdleThreads : undefined;
  return globalIdleCompaction({
    ...(isIdleCompactionMode(mode) ? { idleCompaction: mode } : {}),
    compactIdleThreads: legacy === true || isIdleCompactionMode(legacy) ? legacy : false,
  });
}

/** The fields of an object setting a row edits: one, or several (the rest belong to other rows). */
export type SettingField = string | ReadonlyArray<string>;

/** A row's part of an object setting value; any other value comes back as is. */
export function pickSettingField(value: unknown, field: SettingField | undefined): unknown {
  if (field === undefined || typeof value !== "object" || value === null) return value;
  const read = (name: string): unknown =>
    Object.hasOwn(value, name) ? Reflect.get(value, name) : undefined;
  return typeof field === "string"
    ? read(field)
    : Object.fromEntries(field.map((name) => [name, read(name)]));
}

/** For a row that edits fields of an object setting, an override counts only when they differ. */
export const overrideChangesField = (
  override: unknown,
  inherited: unknown,
  field: SettingField | undefined,
): boolean =>
  field === undefined ||
  !Equal.equals(pickSettingField(override, field), pickSettingField(inherited, field));

/** apps/web's formatValue: a setting's value in a few words. */
function formatValue(key: string, value: unknown, m: Messages): string {
  if (value === null || value === undefined) {
    return key === "pullRequestMergeMethod"
      ? m(msg("Last selected"))
      : key === "sidebarAutoSettleAfterDays"
        ? m(msg("Never"))
        : key === "defaultModelSelection"
          ? m(msg("Automatic"))
          : key === "sourceControlWriterModelSelection"
            ? m(msg("Text generation model"))
            : key === "reviewGuideModelSelection"
              ? m(msg("Source control writer model"))
              : key === "defaultThreadEnvMode" || key === "worktreeSubmodules"
                ? m(msg("Inherit"))
                : m(msg("Not set"));
  }
  if (typeof value === "boolean") {
    return value
      ? m(msg({ context: "setting value" })`On`)
      : m(msg({ context: "setting value" })`Off`);
  }
  if (typeof value === "number") {
    return key === "sidebarAutoSettleAfterDays"
      ? m(
          msg`${plural({ count: value }, { one: part`${{ count: value }} day`, other: part`${{ count: value }} days` })}`,
        )
      : String(value);
  }
  if (typeof value === "string") {
    const label =
      key === "defaultThreadEnvMode"
        ? ENV_MODE_LABELS[value]
        : key === "worktreeSubmodules"
          ? SUBMODULE_LABELS[value]
          : key === "pullRequestMergeMethod"
            ? MERGE_METHOD_LABELS[value]
            : undefined;
    if (label !== undefined) return m(label);
    if (isIdleCompactionKey(key) && isIdleCompactionMode(value)) {
      return idleCompactionModeLabel(value, m);
    }
    return value === "" ? m(msg("Empty")) : value;
  }
  if (Array.isArray(value)) {
    return m(
      msg`${plural({ count: value.length }, { one: part`${{ count: value.length }} item`, other: part`${{ count: value.length }} items` })}`,
    );
  }
  if (typeof value === "object") {
    if (key === "backgroundActivity" && "profile" in value && typeof value.profile === "string") {
      const label = BACKGROUND_ACTIVITY_PROFILE_LABELS[value.profile];
      return label !== undefined ? m(label) : value.profile;
    }
    if ("model" in value && typeof value.model === "string") return value.model;
    if ("mode" in value && typeof value.mode === "string") {
      if (key === "worktreeCleanup") {
        return value.mode === "off"
          ? m(msg({ context: "setting value" })`Off`)
          : m(msg({ context: "setting value" })`Custom`);
      }
      const style =
        key === "sourceControlWritingStyle"
          ? WRITING_STYLE_LABELS[value.mode]
          : key === "agentFeedback" && isAgentFeedbackMode(value.mode)
            ? AGENT_FEEDBACK_MODE_LABELS[value.mode]
            : undefined;
      return style !== undefined ? m(style) : value.mode;
    }
  }
  return m(msg({ context: "setting value" })`Custom`);
}

const overrideOf = (
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId,
  key: SettingKey,
) => {
  const entry: Readonly<Record<string, unknown>> | undefined =
    settings.projectSettingsOverrides[projectId];
  return entry !== undefined && Object.hasOwn(entry, key)
    ? { set: true as const, value: entry[key] }
    : { set: false as const };
};

/**
 * What the layers icon of `key` shows. `members` are the project ids in scope (empty for all
 * projects); `projectLabel` names a project id for the "Overridden by" list.
 */
export function settingInheritance<K extends SettingKey>(input: {
  readonly key: K;
  readonly settings: InheritanceSettings<K>;
  readonly members: ReadonlyArray<ProjectId>;
  readonly environmentLabel: string;
  readonly machine?: EnvironmentMachineKind | null | undefined;
  readonly projectLabel: (projectId: ProjectId) => string | null;
  /** The checkouts in scope disagree, as apps/web's `scopedSettingsAreMixed`. */
  readonly mixed?: boolean;
  /** The fields of an object setting the row edits; it shows and counts only those. */
  readonly field?: SettingField | undefined;
  readonly m: Messages;
}): SettingInheritanceProps {
  const { key, settings, members, m, field } = input;
  const pick = (value: unknown) => pickSettingField(value, field);
  const scoped = PROJECT_SCOPED.has(key);
  const rawEnvironmentValue = layerValue(settings, key);
  const environmentValue = pick(rawEnvironmentValue);
  const defaultValue = pick(layerValue(DEFAULT_SERVER_SETTINGS, key));
  const environmentSet = !Equal.equals(environmentValue, defaultValue);
  const first = members[0];
  // A project override that leaves this row's fields alone is inherited for this row.
  const overrideFor = (projectId: ProjectId) => {
    const found = overrideOf(settings, projectId, key);
    return found.set && overrideChangesField(found.value, rawEnvironmentValue, field)
      ? { set: true as const, value: pick(found.value) }
      : { set: false as const };
  };
  const override = first !== undefined && scoped ? overrideFor(first) : { set: false as const };
  const builtIn: unknown = Object.hasOwn(PROJECT_FILE_BACKED_SETTINGS, key)
    ? pick(PROJECT_FILE_BACKED_SETTINGS[key as keyof typeof PROJECT_FILE_BACKED_SETTINGS].builtIn)
    : defaultValue;
  const layers: Array<typeof Layer.Type> = [];
  if (first !== undefined && scoped) {
    layers.push({
      key: "project",
      label: m(msg("Project")),
      value: override.set ? formatValue(key, override.value, m) : m(msg("Inherits")),
      effective: override.set,
      set: override.set,
    });
  }
  layers.push({
    key: "environment",
    label: input.environmentLabel,
    value: environmentSet ? formatValue(key, environmentValue, m) : m(msg("Inherits")),
    effective: !override.set && environmentSet,
    set: environmentSet,
  });
  layers.push({
    key: "built-in",
    label: m(msg({ context: "built-in default value" })`Default`),
    value: formatValue(key, builtIn, m),
    effective: !override.set && !environmentSet,
    set: true,
  });
  const overriding =
    first === undefined && scoped
      ? Record.keys(settings.projectSettingsOverrides).flatMap((projectId) => {
          const label = input.projectLabel(projectId);
          const found = overrideFor(projectId);
          return found.set && label !== null
            ? [{ label, value: formatValue(key, found.value, m) }]
            : [];
        })
      : [];
  const projectScope = first !== undefined;
  const { state, summary } = input.mixed
    ? { state: "mixed" as const, summary: m(msg("Mixed across selected environments")) }
    : projectScope && override.set
      ? { state: "overridden" as const, summary: m(msg("Overridden for this project")) }
      : projectScope && scoped
        ? {
            state: "inherited" as const,
            summary: m(msg`Inherited from ${{ environment: input.environmentLabel }}`),
          }
        : environmentSet
          ? { state: "environment" as const, summary: m(msg("Set on the environment")) }
          : { state: "default" as const, summary: m(msg("Built-in default")) };
  const count = overriding.length;
  return {
    state,
    summary:
      count > 0
        ? m(
            msg`${{ summary }} · ${plural({ count }, { one: part`${{ count }} project override`, other: part`${{ count }} project overrides` })}`,
          )
        : summary,
    environmentLabel: input.environmentLabel,
    machine: input.machine ?? "server",
    layers,
    overriding,
  };
}

export const SettingInheritance = Html.component({
  name: "SettingInheritance",
  props: SettingInheritanceProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: SettingInheritanceMessage,
  // Optional: settings rows take this badge in a slot typed without requirements, and a required
  // owner read is one. Rendered only under SettingsView, whose tree has the owner.
  reads: { i18n: { owner: I18n, optional: true } },
  restore: () => ({ open: false }),
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenPopover: ($) => $.evolve({ open: true }),
    RequestedClosePopover: ($) => $.evolve({ open: false }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n?.locale);
    const { state, layers, overriding } = h.props;
    // A value set right here explains nothing new, so its marker waits for hover or focus.
    const quiet = (state === "default" || state === "environment") && overriding.length === 0;
    return h.span
      .class(
        "inline-flex size-5 shrink-0 items-center justify-center",
        quiet && !model.open
          ? "opacity-0 group-hover/settings-row:opacity-100 has-focus-visible:opacity-100"
          : "",
      )
      .children(
        Popover.Root(h, {
          props: { open: model.open, side: "bottom", align: "start" },
          onEmit: Popover.events(h, {
            onOpen: () => SettingInheritanceMessage.RequestedOpenPopover(),
            onClose: () => SettingInheritanceMessage.RequestedClosePopover(),
          }),
          view: (popover) =>
            h.span.class("contents").children(
              Button(h, {
                size: "icon-micro",
                variant: "ghost-muted",
                element: popover.trigger({ element: h.button }),
              })
                .attr(
                  "aria-label",
                  m(msg`${{ overrideSummary: h.props.summary }}. Show where this value comes from`),
                )
                .children(
                  LucideIcon(h, Layers, { size: 12 }).attr(
                    "class",
                    state === "overridden"
                      ? "size-3 text-primary"
                      : state === "mixed"
                        ? "size-3 text-warning"
                        : "size-3",
                  ),
                ),
              Popover.Content(h, popover, {
                padding: "none",
                popupClass: "w-80",
                children: [
                  h.section.class("px-3 py-2.5").children(
                    h.h4
                      .class(
                        "flex items-center gap-1.5 pb-1.5 text-xs font-medium text-muted-foreground",
                      )
                      .children(
                        MachineIcon(h, h.props.machine, 14).attr("class", "size-3.5 shrink-0"),
                        h.span
                          .attr("dir", "auto")
                          .class("min-w-0 truncate")
                          .children(h.props.environmentLabel),
                      ),
                    h.ol
                      .attr("role", "list")
                      .class("text-sm")
                      .children(
                        layers.map((layer) =>
                          h.li
                            .key(layer.key)
                            .class(
                              "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                              layer.effective ? "bg-foreground/[0.06]" : "",
                            )
                            .children(
                              h.span
                                .class(
                                  "min-w-0 truncate",
                                  layer.effective
                                    ? "font-medium text-foreground"
                                    : "text-muted-foreground",
                                )
                                .children(
                                  layer.key === "environment" ? m(msg("Environment")) : layer.label,
                                ),
                              h.span
                                .class(
                                  "flex items-center gap-1.5 tabular-nums",
                                  layer.effective
                                    ? "text-foreground"
                                    : layer.set
                                      ? "text-muted-foreground"
                                      : "text-muted-foreground/60",
                                )
                                .children(
                                  h.span
                                    .attr("dir", "ltr")
                                    .class("max-w-32 truncate")
                                    .children(layer.value),
                                  layer.effective
                                    ? LucideIcon(h, Check, { size: 14 }).attr(
                                        "class",
                                        "size-3.5 shrink-0 text-primary",
                                      )
                                    : h.span.attr("aria-hidden", "true").class("size-3.5 shrink-0"),
                                ),
                            ),
                        ),
                      ),
                    overriding.length === 0
                      ? null
                      : h.div.class("mt-2 border-t border-border/60 pt-2").children(
                          h.div
                            .class("px-2 text-xs text-muted-foreground")
                            .children(m(msg("Overridden by"))),
                          h.ul
                            .attr("role", "list")
                            .class("mt-0.5 text-sm")
                            .children(
                              overriding.map((project) =>
                                h.li
                                  .key(project.label)
                                  .class(
                                    "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1",
                                  )
                                  .children(
                                    h.span
                                      .class("truncate")
                                      .attr("dir", textDirection(project.label))
                                      .children(project.label),
                                    h.span
                                      .attr("dir", "ltr")
                                      .class("max-w-32 truncate text-muted-foreground tabular-nums")
                                      .children(project.value),
                                  ),
                              ),
                            ),
                        ),
                  ),
                ],
              }),
            ),
        }),
      );
  },
});

/** The layers icon for `key` on a data settings page, beside the row's title. */
export const InheritanceBadge = <M, K extends SettingKey>(
  h: Html.H<M>,
  m: Messages,
  props: SettingsSectionProps,
  settings: InheritanceSettings<K> | null | undefined,
  key: K,
  /** Tells two rows of one setting apart, as their icons are keyed children. */
  row = "",
  mixed = false,
  field?: SettingField,
) => {
  if (settings === null || settings === undefined) return null;
  const primary = props.serverSummary?.environmentId ?? null;
  return SettingInheritance(h, {
    key: `inherit-${key}${row}`,
    props: settingInheritance({
      key,
      settings,
      members: projectScopeMembers(props),
      environmentLabel: props.serverSummary?.environmentLabel ?? m(msg("Environment")),
      machine: props.machine,
      projectLabel: (projectId) => {
        const own = props.environmentId ?? props.serverSummary?.environmentId ?? null;
        const item = props.projects.find(
          (project) => project.environmentId === own && project.id === projectId,
        );
        return item === undefined
          ? null
          : scopeProjectLabel(props.projects, scopeProjectKey(item), primary);
      },
      mixed,
      field,
      m,
    }),
  });
};
