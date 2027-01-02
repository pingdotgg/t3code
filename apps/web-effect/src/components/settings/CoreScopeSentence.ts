import { textDirection } from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  deriveLogicalProjectKeyFromSettings,
  deriveProjectGroupLabel,
  selectGroupDefaultProject,
} from "@t3tools/client-runtime/state/project-grouping";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";

import { DEFAULT_PROJECT_GROUPING } from "../../lib/projectGroups.ts";
import { type ProjectItem, projectRefOf } from "../../model.ts";
import { Pin, PinOff } from "lucide";

import { foldSearchText } from "@t3tools/shared/path";

import { Button, LucideIcon, Menu, VirtualList } from "../../ui/index.ts";
import { isPinnedSectionBoundary, PinShortcutPressed } from "./connections/environmentPin.ts";
import { Icons } from "../Icons.ts";
import { ProjectAvatar } from "../sidebar/sidebarVisuals.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";

// apps/web's SettingsScopeSentence: "Applying settings for <project> across <environment>", each
// a menu. Device-only pages leave it out, and one-environment pages say "on" with no "All".

export type ScopeMenuId = "project" | "environment" | "checkout";

export interface ScopeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  /** The host it is reached at, as apps/web's settingsScopeEnvironmentAddress shows it. */
  readonly address: string;
  /** Its full address, apps/web's displayUrl, which tells apart two on one host. */
  readonly displayUrl?: string | null | undefined;
  readonly pinned: boolean;
  /** Saved but not connected, which its row says. */
  readonly offline?: boolean | undefined;
}

/**
 * apps/web's settingsScopeEnvironmentLabels: a repeated name adds the host, the full address when
 * another environment with that name shares the host, or the id when it shares the address too.
 */
export function scopeEnvironmentLabels(
  environment: Pick<ScopeEnvironment, "environmentId" | "label" | "address" | "displayUrl">,
  environments: ReadonlyArray<
    Pick<ScopeEnvironment, "environmentId" | "label" | "address" | "displayUrl">
  >,
) {
  const duplicates = environments.filter(
    (other) =>
      other.environmentId !== environment.environmentId && other.label === environment.label,
  );
  const displayUrl = environment.displayUrl ?? "";
  const secondary = duplicates.some(
    (other) =>
      (other.displayUrl ?? "") === displayUrl &&
      (displayUrl !== "" || other.address === environment.address),
  )
    ? environment.environmentId
    : duplicates.some((other) => other.address === environment.address)
      ? environment.displayUrl || environment.environmentId
      : environment.address;
  return { primary: environment.label, secondary: duplicates.length > 0 ? secondary : "" };
}

const ALL = "";

/** apps/web's scope menus become a searchable list past this many choices. */
const SEARCH_THRESHOLD = 6;

interface ScopeChoice<Msg> {
  readonly value: string;
  readonly label: string;
  readonly secondary?: string | undefined;
  readonly icon?: View.Input<Msg> | undefined;
  readonly offline?: boolean | undefined;
  /** apps/web's ScopeOptionLabel pin: shown beside the item, so pressing it does not pick. */
  readonly pin?: { readonly name: string; readonly pinned: boolean; readonly onToggle: Msg };
}

const folderName = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || path;

/**
 * apps/web's settingsScopeCheckoutChoices: a project's checkouts in one environment, offered when
 * there are several. With no environment picked, every checkout must share one.
 */
export function scopeCheckoutChoices(
  projects: ReadonlyArray<ProjectItem>,
  project: string | null,
  environment: string | null,
): ReadonlyArray<ProjectItem> {
  if (project === null) return [];
  const group = projects.filter((candidate) => scopeProjectKey(candidate) === project);
  const environmentOf = (candidate: ProjectItem) => candidate.environmentId;
  const members =
    environment === null
      ? group
      : group.filter((candidate) => environmentOf(candidate) === environment);
  const first = members[0];
  return members.length > 1 &&
    first !== undefined &&
    members.every((candidate) => environmentOf(candidate) === environmentOf(first))
    ? members
    : [];
}

/** apps/web's project grouping key, the value of `?project=`: clones of one repository share it. */
export function scopeProjectKey(project: ProjectItem): string {
  return deriveLogicalProjectKeyFromSettings(
    {
      environmentId: project.environmentId,
      id: project.id,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity ?? null,
    },
    DEFAULT_PROJECT_GROUPING,
  );
}

export function scopeProjectChoices(
  projects: ReadonlyArray<ProjectItem>,
  primaryEnvironmentId: EnvironmentId | null,
) {
  const groups = new Map<string, Array<ProjectItem>>();
  for (const project of projects) {
    const key = scopeProjectKey(project);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [project]);
    else group.push(project);
  }
  return [...groups]
    .map(([value, members]) => {
      // client-runtime's buildProjectGroups: an open checkout, the primary's first, and the
      // repository root over a project nested in it.
      const open = members.filter((member) => member.archived !== true);
      const candidates = (open.length > 0 ? open : members).map((member) => ({
        member,
        workspaceRoot: member.workspaceRoot,
        repositoryIdentity: member.repositoryIdentity ?? null,
      }));
      const representative = (
        selectGroupDefaultProject(
          candidates.filter(({ member }) => member.environmentId === primaryEnvironmentId),
        ) ?? selectGroupDefaultProject(candidates)!
      ).member;
      return {
        value,
        representative,
        members,
        // A lone project keeps its own title, as client-runtime's buildProjectGroups names it.
        label:
          members.length > 1
            ? deriveProjectGroupLabel({
                groupKey: value,
                representative,
                members: members.map((member) => ({
                  title: member.title,
                  workspaceRoot: member.workspaceRoot,
                  hasCustomTitle: member.hasCustomTitle ?? false,
                  repositoryIdentity: member.repositoryIdentity ?? null,
                })),
              })
            : representative.title,
      };
    })
    .sort((a, b) => labelOrder.compare(a.label, b.label));
}

// `localeCompare`'s order, without building a collator for each of a thousand projects' compares.
const labelOrder = new Intl.Collator();

/** The name the scope sentence shows for a project group, as apps/web's scope label. */
export function scopeProjectLabel(
  projects: ReadonlyArray<ProjectItem>,
  project: string,
  primaryEnvironmentId: EnvironmentId | null,
): string | null {
  return (
    scopeProjectChoices(projects, primaryEnvironmentId).find((choice) => choice.value === project)
      ?.label ?? null
  );
}

const avatar = <Msg>(
  h: Html.H<Msg>,
  project: ProjectItem,
  favicons: Readonly<Record<string, string | null>>,
  size: number,
) =>
  ProjectAvatar(
    h,
    {
      title: project.title,
      icon: project.icon ?? null,
      faviconUrl: favicons[projectKey(projectRefOf(project))] ?? null,
    },
    size,
  );

const ChoiceLabel = <Msg>(h: Html.H<Msg>, m: M, choice: ScopeChoice<Msg>) => [
  choice.icon ?? null,
  h.span
    .class("min-w-0 flex-1")
    .children(
      h.span
        .class("block truncate")
        .attr("dir", textDirection(choice.label))
        .children(choice.label),
      choice.secondary
        ? h.span
            .attr("dir", "ltr")
            .class("block truncate text-xs text-muted-foreground")
            .children(choice.secondary)
        : null,
    ),
  choice.offline === true
    ? h.span.class("shrink-0 text-xs text-muted-foreground").children(m(msg("Offline")))
    : null,
];

// apps/web's ProjectPinButton: a pinned row always shows its pin, others while hovered.
const PinToggle = <Msg>(
  h: Html.H<Msg>,
  m: M,
  pin: NonNullable<ScopeChoice<Msg>["pin"]>,
  shortcut: string | null,
) => {
  const action = pin.pinned
    ? m(msg`Unpin ${{ name: pin.name }}`)
    : m(msg`Pin ${{ name: pin.name }}`);
  return Button(h, {
    // apps/web's pin buttons take no focus from a press, which would leave the menu.
    element: h.button.on("mousedown", () => undefined, { preventDefault: "always" }),
    variant: "ghost-muted",
    size: "icon-xs",
    onPress: pin.onToggle,
  })
    .attr("tabindex", "-1")
    .attr("aria-label", action)
    .attr("title", shortcut === null ? action : m(msg`${{ action }} (${{ shortcut }})`))
    .class(
      "group/pin shrink-0",
      pin.pinned ? "" : "opacity-0 group-hover/row:opacity-100 pointer-coarse:opacity-100",
    )
    .children(
      pin.pinned
        ? [
            h.span
              .key("pin")
              .class("inline-flex group-hover/pin:hidden")
              .children(LucideIcon(h, Pin, { size: 14 })),
            h.span
              .key("unpin")
              .class("hidden group-hover/pin:inline-flex")
              .children(LucideIcon(h, PinOff, { size: 14 })),
          ]
        : LucideIcon(h, Pin, { size: 14 }),
    );
};

function ScopeMenu<Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly id: ScopeMenuId;
    readonly ariaLabel: string;
    readonly icon: View.Input<Msg> | null;
    readonly label: string;
    readonly value: string;
    readonly all: ScopeChoice<Msg> | null;
    readonly choices: ReadonlyArray<ScopeChoice<Msg>>;
    readonly searchLabel: string;
    readonly open: boolean;
    readonly query: string;
    readonly onOpen: () => Msg;
    readonly onClose: () => Msg;
    readonly onQuery: (query: string) => Msg;
    readonly onPick: (value: string) => Msg | undefined;
    readonly pinShortcut?: string | null;
    /** The highlighted row's value, which the thread pin shortcut pins. */
    readonly highlighted?: string | null;
    readonly onHighlight?: ((value: string | null, keyboard: boolean) => Msg) | undefined;
    /** The row the keyboard last highlighted, which the list scrolls to; the pointer doesn't. */
    readonly scrollKey?: string | null | undefined;
    readonly keybindings?: ResolvedKeybindingsConfig | undefined;
  },
) {
  const pinHighlighted = () =>
    options.choices.find((choice) => choice.value === options.highlighted)?.pin?.onToggle ??
    Component.noop;
  const keybindings = options.keybindings ?? [];
  const items = [...(options.all ? [options.all] : []), ...options.choices];
  const searchable = options.choices.length > SEARCH_THRESHOLD;
  // apps/web's SettingsScopeSentence filters the rows itself, so only the ones near the visible
  // part of the list render: a key press with a thousand projects redraws a screenful.
  const needle = searchable ? foldSearchText(options.query.trim()) : "";
  const shown =
    needle.length === 0
      ? items
      : items.filter((item) =>
          foldSearchText(`${item.label} ${item.secondary ?? ""} ${item.value}`).includes(needle),
        );
  const firstUnpinned = shown.findIndex(
    (item) => item !== options.all && item.pin?.pinned !== true,
  );
  const pinnedBreak =
    firstUnpinned > 0 && shown[firstUnpinned - 1]?.pin?.pinned === true ? firstUnpinned : -1;
  const highlightedIndex =
    options.highlighted == null
      ? -1
      : shown.findIndex((item) => item.value === options.highlighted);
  const scrollKey =
    options.scrollKey != null && shown.some((item) => item.value === options.scrollKey)
      ? options.scrollKey
      : null;
  return Menu.Root(h, {
    key: options.id,
    props: {
      open: options.open,
      items: shown.map(({ value, label, secondary }) => ({
        value,
        label: secondary ? `${label} ${secondary}` : label,
      })),
      side: "bottom",
      align: "start",
      ...(searchable ? { query: options.query, filter: null, autoHighlight: true } : {}),
    },
    onEmit: (event) =>
      event._tag === "RequestedQuery"
        ? options.onQuery(event.query)
        : Menu.events(h, {
            onOpen: options.onOpen,
            onClose: options.onClose,
            onPick: (value) => options.onPick(value),
            onHighlight:
              options.onHighlight === undefined
                ? undefined
                : (value, reason) => options.onHighlight?.(value, reason === "keyboard"),
          })(event),
    view: (menu) => {
      const row = (item: ScopeChoice<Msg>) =>
        item.pin === undefined
          ? Menu.Item(h, menu, { value: item.value })
              .key(`item-${item.value}`)
              .children(
                ...ChoiceLabel(h, m, item),
                item.value === options.value ? Icons.check(h, 14) : null,
              )
          : h.div
              .key(`item-${item.value}`)
              .attr("role", "none")
              .class("group/row flex min-w-0 items-center gap-1")
              .children(
                Menu.Item(h, menu, { value: item.value })
                  .class("min-w-0 flex-1")
                  .children(
                    ...ChoiceLabel(h, m, item),
                    item.value === options.value ? Icons.check(h, 14) : null,
                  ),
                PinToggle(h, m, item.pin, options.pinShortcut ?? null),
              );
      return h.div.class("contents").children(
        Button(h, {
          variant: "outline",
          size: "sm",
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", `${options.ariaLabel}: ${options.label}`)
          // A percentage max-width is ignored when sizing the wrapping group, so the group would
          // reserve the full label width. A fixed cap plus shrink keeps narrow rows inside the page.
          .class("max-w-72 min-w-0 shrink!")
          .children(
            options.icon,
            h.span
              .class("min-w-0 truncate")
              .attr("dir", textDirection(options.label))
              .children(options.label),
            h.span
              .class("-mx-0.5 flex shrink-0 text-muted-foreground opacity-70")
              .children(Icons.chevronDown(h, 14)),
          ),
        Menu.Popup(h, menu, searchable ? { overflow: "contained" } : {})
          .attr("aria-label", options.ariaLabel)
          .children(
            h.div
              .class(searchable ? "w-80 max-w-full" : "w-72 max-w-full")
              .onMount(PinShortcutPressed({ keybindings }).pipe(Mount.map(pinHighlighted)))
              .children(
                searchable
                  ? h.div
                      .class("flex items-center gap-2 border-b border-border px-2 pb-1")
                      .children(
                        h.span
                          .class("flex shrink-0 text-muted-foreground")
                          .children(Icons.search(h, 14)),
                        menu
                          .input(
                            h.input
                              .attr("aria-label", options.searchLabel)
                              .attr("placeholder", options.searchLabel)
                              .class(
                                "h-8 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground",
                              )
                              .onMount(Menu.KeepEscapeInMenu({})),
                          )
                          .value(options.query),
                      )
                  : null,
                searchable
                  ? (menu
                      .empty(h.div.class("px-2 py-1.5 text-sm text-muted-foreground"))
                      ?.children(m(msg("No matches found."))) ?? null)
                  : null,
                searchable
                  ? VirtualList.Root(h, {
                      key: "rows",
                      props: {
                        keys: shown.map((item) => item.value),
                        itemSize: shown.some((item) => item.secondary) ? 44 : 32,
                        initialCount: 12,
                        overscan: 6,
                        ...(highlightedIndex >= 0
                          ? { keepRange: [highlightedIndex, highlightedIndex + 1] }
                          : {}),
                        scrollTo:
                          scrollKey !== null
                            ? {
                                target: VirtualList.ScrollTarget.Key({ key: scrollKey }),
                                align: "nearest",
                                id: scrollKey,
                              }
                            : {
                                target: VirtualList.ScrollTarget.Offset({ offset: 0 }),
                                id: `query:${needle}`,
                              },
                      },
                      view: (virtualList) =>
                        VirtualList.Viewport(h, virtualList)
                          .class("max-h-[min(20rem,calc(var(--available-height)-3rem))] pt-1")
                          .children(
                            virtualList.list(menu.list(h.div.class("flex flex-col"))).children(
                              virtualList.items.map((index) => {
                                const item = shown[index]!;
                                return virtualList.item({
                                  element: h.div
                                    .key(`row-${item.value}`)
                                    .attr("role", "none")
                                    .children(
                                      index === pinnedBreak
                                        ? Menu.Separator(h, menu).key("pinned-separator")
                                        : null,
                                      row(item),
                                    ),
                                  index,
                                });
                              }),
                            ),
                          ),
                    })
                  : h.div.children(
                      items.flatMap((item, index) => [
                        isPinnedSectionBoundary(
                          options.choices,
                          options.all ? index - 1 : index,
                          (choice) => choice.pin?.pinned === true,
                        )
                          ? Menu.Separator(h, menu).key("pinned-separator")
                          : null,
                        row(item),
                        index === 0 && options.all
                          ? Menu.Separator(h, menu).key("separator")
                          : null,
                      ]),
                    ),
              ),
          ),
      );
    },
  });
}

export function CoreScopeSentence<Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly projects: ReadonlyArray<ProjectItem>;
    readonly project: string | null;
    /** The checkout of the project in scope (its `projectKey`); null is all of them. */
    readonly checkout: string | null;
    /** Each project's icon file URL by `projectKey`, as apps/web's ProjectFavicon shows. */
    readonly favicons: Readonly<Record<string, string | null>>;
    readonly environments: ReadonlyArray<ScopeEnvironment>;
    /** The primary's checkout represents a group spanning machines. */
    readonly primaryEnvironmentId: EnvironmentId | null;
    /** The environment the page reads; null is all of them. */
    readonly environment: EnvironmentId | null;
    /** The page acts on one environment, so there is no "All environments". */
    readonly singleEnvironment: boolean;
    readonly openMenu: ScopeMenuId | null;
    readonly query: string;
    readonly onOpen: (menu: ScopeMenuId) => Msg;
    readonly onClose: () => Msg;
    readonly onQuery: (query: string) => Msg;
    readonly onPickProject: (project: string | null) => Msg;
    readonly onPickEnvironment: (environmentId: EnvironmentId | null) => Msg;
    readonly onPickCheckout: (checkout: string | null) => Msg;
    readonly pinShortcut?: string | null;
    readonly onPinEnvironment?: (environmentId: EnvironmentId, pinned: boolean) => Msg;
    /** The open menu's highlighted row, which the thread pin shortcut pins. */
    readonly highlighted?: string | null;
    /** `keyboard` tells a highlight the arrow keys moved, which the list scrolls to. */
    readonly onHighlight?: (value: string | null, keyboard: boolean) => Msg;
    readonly scrollKey?: string | null;
    readonly keybindings?: ResolvedKeybindingsConfig;
  },
) {
  const primaryEnvironmentId = options.primaryEnvironmentId;
  const multipleEnvironments = options.environments.length > 1;
  const projectChoices = scopeProjectChoices(options.projects, primaryEnvironmentId);
  const choicesByLabel = new Map<string, Array<(typeof projectChoices)[number]>>();
  for (const choice of projectChoices) {
    const same = choicesByLabel.get(choice.label);
    if (same === undefined) choicesByLabel.set(choice.label, [choice]);
    else same.push(choice);
  }
  const machinesOf = (choice: (typeof projectChoices)[number]) =>
    [
      ...new Set(
        choice.members.map((member) => {
          const environment = options.environments.find(
            (entry) => entry.environmentId === member.environmentId,
          );
          if (!environment) return member.environmentId;
          const { primary, secondary } = scopeEnvironmentLabels(environment, options.environments);
          return `${primary} · ${secondary || environment.address}`;
        }),
      ),
    ].join(", ");
  const selectedProject = projectChoices.find((choice) => choice.value === options.project);
  const memberEnvironments =
    options.project === null
      ? null
      : new Set(
          options.projects
            .filter((project) => scopeProjectKey(project) === options.project)
            .map((project) => project.environmentId),
        );
  // Two machines with the same name are told apart by host, as apps/web does.
  const nameOf = (environment: (typeof options.environments)[number]) => {
    const { primary, secondary } = scopeEnvironmentLabels(environment, options.environments);
    return secondary ? `${primary} · ${secondary}` : primary;
  };
  const environmentChoices = options.environments
    .filter(
      (environment) =>
        memberEnvironments === null || memberEnvironments.has(environment.environmentId),
    )
    .map((environment) => ({
      value: environment.environmentId,
      label: environment.label,
      // apps/web's host line under each row, once there is more than one environment.
      secondary: multipleEnvironments
        ? scopeEnvironmentLabels(environment, options.environments).secondary || environment.address
        : undefined,
      icon: MachineIcon(h, environment.machine, 14),
      offline: environment.offline === true,
      ...(options.onPinEnvironment === undefined
        ? {}
        : {
            pin: {
              name: environment.label,
              pinned: environment.pinned,
              onToggle: options.onPinEnvironment(environment.environmentId, !environment.pinned),
            },
          }),
    }));
  const selectedEnvironment = options.environments.find(
    (environment) => environment.environmentId === options.environment,
  );
  const environmentLabel = selectedEnvironment
    ? nameOf(selectedEnvironment)
    : options.environment !== null
      ? m(msg("Unavailable environment"))
      : options.singleEnvironment
        ? m(msg("No environments"))
        : m(msg("All environments"));
  const checkouts = scopeCheckoutChoices(options.projects, options.project, options.environment);
  const keyOf = (project: ProjectItem) => projectKey(projectRefOf(project));
  const selectedCheckout = checkouts.find((project) => keyOf(project) === options.checkout);
  const checkoutLabel = (project: ProjectItem) => {
    const name = folderName(project.workspaceRoot);
    return checkouts.filter((other) => folderName(other.workspaceRoot) === name).length > 1
      ? project.workspaceRoot
      : name;
  };
  const shared = (id: ScopeMenuId) => ({
    id,
    open: options.openMenu === id,
    query: options.query,
    onOpen: () => options.onOpen(id),
    onClose: options.onClose,
    onQuery: options.onQuery,
    highlighted: options.highlighted ?? null,
    onHighlight: options.onHighlight,
    scrollKey: options.scrollKey ?? null,
  });
  const phrase = (word: string, menu: ReturnType<typeof ScopeMenu<Msg>>) =>
    h.span
      .class("flex min-w-0 items-center gap-1.5")
      .children(h.span.class("shrink-0").children(word), menu);
  return h.p
    .attr("data-settings-scope", "")
    .class(
      "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-3 text-sm text-muted-foreground sm:px-4",
    )
    .children(
      phrase(
        m(msg({ context: "settings scope sentence" })`Applying settings for`),
        ScopeMenu(h, m, {
          ...shared("project"),
          ariaLabel: m(msg("Project scope")),
          icon: selectedProject
            ? avatar(h, selectedProject.representative, options.favicons, 14)
            : null,
          label:
            selectedProject?.label ??
            (options.project === null ? m(msg("All projects")) : m(msg("Unavailable project"))),
          value: options.project ?? ALL,
          all: { value: ALL, label: m(msg("All projects")) },
          searchLabel: m(msg("Search projects")),
          choices: projectChoices.map((choice) => {
            // apps/web's ProjectScopeMenu: same-named projects say which machine they live on.
            const sameName = (choicesByLabel.get(choice.label) ?? []).filter(
              (other) => other.value !== choice.value,
            );
            const machines = machinesOf(choice);
            const location =
              sameName.length === 0
                ? multipleEnvironments
                  ? choice.representative.workspaceRoot
                  : ""
                : sameName.some((other) => machinesOf(other) === machines)
                  ? `${machines} · ${choice.representative.workspaceRoot}`
                  : machines;
            const archived = choice.members.every((member) => member.archived === true);
            return {
              value: choice.value,
              label: choice.label,
              secondary: archived
                ? [m(msg({ context: "project state" })`Archived`), location]
                    .filter(Boolean)
                    .join(" · ")
                : location,
              icon: avatar(h, choice.representative, options.favicons, 14),
            };
          }),
          onPick: (value) => options.onPickProject(value === ALL ? null : value),
        }),
      ),
      phrase(
        options.environment !== null || options.singleEnvironment
          ? m(msg({ context: "settings scope sentence" })`on`)
          : m(msg({ context: "settings scope sentence" })`across`),
        ScopeMenu(h, m, {
          ...shared("environment"),
          ariaLabel: m(msg("Environment scope")),
          icon: selectedEnvironment ? MachineIcon(h, selectedEnvironment.machine, 14) : null,
          label: environmentLabel,
          value: options.environment ?? ALL,
          all: options.singleEnvironment
            ? null
            : { value: ALL, label: m(msg("All environments")), icon: Icons.layers(h, 14) },
          searchLabel: m(msg("Search environments")),
          choices: environmentChoices,
          pinShortcut: options.pinShortcut ?? null,
          keybindings: options.keybindings,
          onPick: (value) =>
            options.onPickEnvironment(
              options.environments.find((environment) => environment.environmentId === value)
                ?.environmentId ?? null,
            ),
        }),
      ),
      checkouts.length === 0
        ? null
        : phrase(
            m(msg({ context: "settings scope sentence" })`in`),
            ScopeMenu(h, m, {
              ...shared("checkout"),
              ariaLabel: m(msg("Checkout scope")),
              icon: Icons.folder(h, 14),
              label: selectedCheckout
                ? checkoutLabel(selectedCheckout)
                : options.checkout !== null
                  ? m(msg("Unavailable checkout"))
                  : m(msg("All checkouts")),
              value: options.checkout ?? ALL,
              all: { value: ALL, label: m(msg("All checkouts")) },
              searchLabel: m(msg("Search checkouts")),
              choices: checkouts.map((project) => ({
                value: keyOf(project),
                label: folderName(project.workspaceRoot),
                secondary: project.workspaceRoot,
              })),
              onPick: (value) => options.onPickCheckout(value === ALL ? null : value),
            }),
          ),
    );
}
