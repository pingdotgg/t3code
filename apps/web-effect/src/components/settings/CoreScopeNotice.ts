import { textDirection } from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronRight } from "lucide";
import { projectKey } from "@t3tools/client-runtime/state/entities";

import { type ProjectItem, projectRefOf } from "../../model.ts";
import { LucideIcon, PlainButton, Settings } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { ProjectAvatar } from "../sidebar/sidebarVisuals.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";
import {
  scopeEnvironmentLabels,
  scopeProjectChoices,
  scopeProjectKey,
  type ScopeEnvironment,
} from "./CoreScopeSentence.ts";

// apps/web's SettingsScopeNotice: why a search target can't show in the picked scope, then the
// scopes to pick. A pick keeps the target, so the setting comes into view once its page shows.

export type ScopeNoticeTarget = "environment" | "all" | "project" | "checkout";

/** A scope a notice row picks, as apps/web's `?project=&machine=&checkout=`. */
export interface ScopeNoticePick {
  readonly environmentId: EnvironmentId | null;
  readonly project: string | null;
  readonly checkout: string | null;
}

const ITEM_ROW =
  "first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4 flex w-full min-w-0 cursor-pointer items-center gap-3 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

const GROUP_CARD =
  "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5 *:not-first:border-t *:not-first:border-border/50";

interface Choice<Msg> {
  readonly key: string;
  readonly label: string;
  readonly secondary: string;
  readonly icon: View.Input<Msg>;
  readonly pick: ScopeNoticePick;
}

export function CoreScopeNotice<Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly message: string;
    readonly target: ScopeNoticeTarget;
    readonly projects: ReadonlyArray<ProjectItem>;
    readonly environments: ReadonlyArray<ScopeEnvironment>;
    /** Only these environments are offered, as for a setting that needs a capability. */
    readonly eligibleEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
    readonly primaryEnvironmentId: EnvironmentId | null;
    /** The project in scope, which a checkout notice offers alone. */
    readonly project: string | null;
    readonly environment: EnvironmentId | null;
    readonly favicons: Readonly<Record<string, string | null>>;
    readonly onPick: (pick: ScopeNoticePick) => Msg;
  },
) {
  const { environments } = options;
  const environmentOf = (environmentId: EnvironmentId) =>
    environments.find((entry) => entry.environmentId === environmentId);
  const environmentIcon = (environmentId: EnvironmentId) => {
    const environment = environmentOf(environmentId);
    return environment === undefined
      ? null
      : h.span
          .class("inline-flex shrink-0 text-muted-foreground")
          .children(MachineIcon(h, environment.machine, 16));
  };
  const avatar = (project: ProjectItem) =>
    ProjectAvatar(
      h,
      {
        title: project.title,
        icon: project.icon ?? null,
        faviconUrl: options.favicons[projectKey(projectRefOf(project))] ?? null,
      },
      16,
    );
  const groups = scopeProjectChoices(options.projects, options.primaryEnvironmentId);
  // apps/web's settingsScopeProjectMachines: the address joins a name only when it repeats.
  const machinesOf = (members: ReadonlyArray<ProjectItem>) => [
    ...new Set(
      members.map((member) => {
        const environment = environmentOf(member.environmentId);
        if (!environment) return member.environmentLabel ?? member.environmentId;
        const { primary, secondary } = scopeEnvironmentLabels(environment, environments);
        return secondary ? `${primary} · ${secondary}` : primary;
      }),
    ),
  ];
  const choicesFor = (group: (typeof groups)[number] | null): ReadonlyArray<Choice<Msg>> => {
    if (group !== null) {
      return group.members.map((member) => {
        const environment = environmentOf(member.environmentId);
        const { primary, secondary } = environment
          ? scopeEnvironmentLabels(environment, environments)
          : {
              primary: member.environmentLabel ?? m(msg("Environment")),
              secondary: member.environmentId,
            };
        return {
          key: projectKey(projectRefOf(member)),
          label: primary,
          secondary: [secondary, member.workspaceRoot].filter(Boolean).join(" · "),
          icon: environmentIcon(member.environmentId),
          pick: {
            project: group.value,
            environmentId: member.environmentId,
            checkout: projectKey(projectRefOf(member)),
          },
        };
      });
    }
    if (options.target === "project") {
      return groups.map((choice) => ({
        key: choice.value,
        label: choice.label,
        secondary: [
          ...(groups.some((other) => other.value !== choice.value && other.label === choice.label)
            ? machinesOf(choice.members)
            : []),
          choice.representative.workspaceRoot,
        ].join(" · "),
        icon: avatar(choice.representative),
        pick: { project: choice.value, environmentId: options.environment, checkout: null },
      }));
    }
    if (options.target === "environment") {
      return environments
        .filter(
          (entry) =>
            options.eligibleEnvironmentIds === undefined ||
            options.eligibleEnvironmentIds.includes(entry.environmentId),
        )
        .map((entry) => ({
          key: entry.environmentId,
          label: entry.label,
          secondary: scopeEnvironmentLabels(entry, environments).secondary || entry.address,
          icon: environmentIcon(entry.environmentId),
          pick: { project: null, environmentId: entry.environmentId, checkout: null },
        }));
    }
    return [
      {
        key: "all",
        label: m(msg("Open all environments")),
        secondary: "",
        icon: h.span
          .class("inline-flex shrink-0 text-muted-foreground")
          .children(Icons.layers(h, 16)),
        pick: { project: null, environmentId: null, checkout: null },
      },
    ];
  };
  const rows = (group: (typeof groups)[number] | null) =>
    h.div
      .attr("data-slot", "settings-group")
      .class(GROUP_CARD)
      .children(
        choicesFor(group).map((choice) =>
          PlainButton(h, { onPress: options.onPick(choice.pick) })
            .key(choice.key)
            .class(ITEM_ROW)
            .children(
              choice.icon,
              h.span
                .class("flex min-w-0 flex-1 items-baseline gap-2")
                .children(
                  h.span
                    .class("min-w-0 truncate text-sm font-medium")
                    .attr("dir", textDirection(choice.label))
                    .children(choice.label),
                  choice.secondary
                    ? h.span
                        .attr("dir", "ltr")
                        .class("min-w-16 flex-1 truncate text-xs text-muted-foreground")
                        .attr("title", choice.secondary)
                        .children(choice.secondary)
                    : null,
                ),
              LucideIcon(h, ChevronRight, { size: 16 }).attr(
                "class",
                "size-4 shrink-0 text-muted-foreground",
              ),
            ),
        ),
      );
  // A checkout notice lists each project's checkouts under its name; the rest are one list.
  const checkoutGroups =
    options.target === "checkout"
      ? groups.filter((group) => options.project === null || group.value === options.project)
      : null;
  return h.div
    .class("space-y-3")
    .children(
      h.p
        .attr("role", "status")
        .class("px-3 text-sm text-muted-foreground sm:px-4")
        .children(options.message),
      h.div
        .class("space-y-4")
        .children(
          checkoutGroups === null
            ? rows(null)
            : checkoutGroups.map((group) =>
                Settings.Section(h, { id: undefined, title: group.label, children: [rows(group)] }),
              ),
        ),
    );
}

/** The scope the content shows, as apps/web's ResolvedSettingsScope kinds. */
export function scopeKindOf(input: {
  readonly project: string | null;
  readonly checkout: string | null;
  readonly environment: EnvironmentId | null;
}) {
  return input.project !== null && input.checkout !== null
    ? ("checkout" as const)
    : input.project !== null
      ? ("project" as const)
      : input.environment !== null
        ? ("environment" as const)
        : ("all" as const);
}

/** The environments a scope covers, as apps/web's ResolvedSettingsScope.environmentIds. */
export function scopeEnvironmentIds(
  input: {
    readonly project: string | null;
    readonly checkout: string | null;
    readonly environment: EnvironmentId | null;
  },
  projects: ReadonlyArray<ProjectItem>,
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): ReadonlyArray<EnvironmentId> {
  if (input.project === null) {
    return input.environment === null
      ? environments.map((entry) => entry.environmentId)
      : [input.environment];
  }
  const members = projects.filter(
    (project) =>
      scopeProjectKey(project) === input.project &&
      (input.environment === null || project.environmentId === input.environment) &&
      (input.checkout === null || projectKey(projectRefOf(project)) === input.checkout),
  );
  return [...new Set(members.map((member) => member.environmentId))];
}
