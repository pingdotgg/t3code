import { useUiTranslation } from "../../lib/useUiTranslation";
import { msg, useGT, useMessages, plural, part, type Msg } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, ScrollView } from "react-native";
import type { AndroidScopeFilter } from "../../components/ui/AndroidScopeFilters.android";
import type { MenuProps } from "../../components/ui/Menu.types";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useProjectsInSidebarOrder } from "../home/projects-in-sidebar-order";
import {
  DEFAULT_PR_LIST_CONTROLS,
  distinctIgnoringCase,
  includesIgnoringCase,
  toggledPullRequestLabels,
  type PullRequestListControls,
} from "./pullRequestList";
import type { MessageResolver } from "../../i18n/messages";

const STATES = {
  open: msg({ context: "pull request state filter" })`Open`,
  closed: msg({ context: "pull request state filter" })`Closed`,
  merged: msg({ context: "pull request state filter" })`Merged`,
  all: msg("All states"),
};
const INVOLVEMENT = {
  all: msg("All PRs"),
  reviewing: msg("Your review"),
  authored: msg("By you"),
};
const DRAFTS = { all: msg("All drafts"), only: msg("Drafts only"), hide: msg("Hide drafts") };
const REVIEWS = {
  all: msg("All reviews"),
  approved: msg({ context: "review status filter" })`Approved`,
  "changes-requested": msg("Changes requested"),
  "review-required": msg("Review required"),
  none: msg("No reviews"),
};
const CHECKS = {
  all: msg("All checks"),
  passing: msg({ context: "CI checks filter" })`Passing`,
  failing: msg({ context: "CI checks filter" })`Failing`,
};
const CHECKS_TITLES = { passing: msg("Passing checks"), failing: msg("Failing checks") };
const SORTS = {
  updated: msg("Recently updated"),
  created: msg("Newest created"),
  oldest: msg("Oldest updated"),
};
const resolveOptions = <Key extends string>(
  options: Readonly<Record<Key, string | Msg>>,
  resolve: MessageResolver,
) =>
  Object.fromEntries(
    Object.entries<string | Msg>(options).map(([key, title]) => [key, resolve(title)]),
  );
// A 12dp inset keeps 16dp chips concentric with Android's 28dp ScreenContent corner.
const ROW_STYLE =
  Platform.OS === "android"
    ? { paddingHorizontal: 12, paddingTop: 12, paddingBottom: 8, gap: 8 }
    : { paddingHorizontal: 16, paddingTop: 2, paddingBottom: 10, gap: 8 };
const id = (field: string, value: string) => JSON.stringify([field, value]);
function choices(
  field: string,
  options: Readonly<Record<string, string>>,
  selected: string,
  t?: ReturnType<typeof useUiTranslation>,
) {
  return Object.entries(options).map(([value, title]) => ({
    id: id(field, value),
    title: t ? t(title) : title,
    state: value === selected ? ("on" as const) : ("off" as const),
  }));
}

export interface PullRequestFilterMenu {
  readonly actions: MenuProps["actions"];
  readonly onSelect: (id: string) => void;
  readonly scope?: {
    readonly environment: AndroidScopeFilter;
    readonly project: AndroidScopeFilter;
  };
  readonly sortAction?: MenuProps["actions"][number];
  /** Whether any filter, the environment, or a non-default sort is active. */
  readonly customized: boolean;
}

/**
 * Builds the list filters and Android toolbar controls from the same selection state.
 */
export function usePullRequestListFilters(props: {
  readonly environments: readonly { id: string; label: string }[];
  readonly environmentId: string | null;
  readonly onEnvironmentChange: (id: string | null) => void;
  readonly value: PullRequestListControls;
  /** Typed authors the menu cannot show still apply, so Reset stays available to clear them. */
  readonly hidesAuthor: boolean;
  /** `reset` also clears what the menu cannot show, like a hidden stored author. */
  readonly onChange: (value: PullRequestListControls, reset?: boolean) => void;
  readonly authors: readonly string[];
  readonly labels: readonly string[];
  /** Dot colors by lowercased label name, for the labels that have one. */
  readonly labelColors: Readonly<Record<string, string>>;
  readonly projects: readonly { id: string; title: string; environmentId: string }[];
  /** Opens a picker that searches the host, for a label or author no loaded row carries. */
  readonly onSearch: (kind: "labels" | "authors") => void;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const { value } = props;
  const m = useMessages();
  const projects = useProjectsInSidebarOrder(props.projects);
  const selectedLabels = distinctIgnoringCase(value.filters.labels?.flat() ?? []);
  const author = value.filters.author;
  const select = (event: string) => {
    let selection: unknown;
    try {
      selection = JSON.parse(event);
    } catch {
      return;
    }
    if (
      !Array.isArray(selection) ||
      selection.length !== 2 ||
      typeof selection[0] !== "string" ||
      typeof selection[1] !== "string"
    )
      return;
    const [field, next] = selection;
    switch (field) {
      case "environment":
        if (next === "") props.onEnvironmentChange(null);
        else if (props.environments.some((environment) => environment.id === next))
          props.onEnvironmentChange(next);
        break;
      case "reset":
        props.onChange(DEFAULT_PR_LIST_CONTROLS, true);
        if (next === "environment") props.onEnvironmentChange(null);
        break;
      case "state":
        props.onChange({ ...value, state: next as PullRequestListControls["state"] });
        break;
      case "involvement":
        props.onChange({ ...value, involvement: next as PullRequestListControls["involvement"] });
        break;
      case "sort":
        props.onChange({ ...value, sort: next as PullRequestListControls["sort"] });
        break;
      case "project": {
        const project = projects.find(
          (project) => JSON.stringify([project.environmentId, project.id]) === next,
        );
        props.onChange({
          ...value,
          projectId: project?.id,
          projectEnvironmentId: project?.environmentId,
        });
        break;
      }
      case "label": {
        const labels = toggledPullRequestLabels(selectedLabels, next);
        props.onChange({
          ...value,
          filters: {
            ...value.filters,
            labels: labels.length ? labels.map((label) => [label]) : undefined,
          },
        });
        break;
      }
      case "labels":
        props.onChange({ ...value, filters: { ...value.filters, labels: undefined } });
        break;
      case "author":
        props.onChange({ ...value, filters: { ...value.filters, author: next || undefined } });
        break;
      case "search":
        if (next === "labels" || next === "authors") props.onSearch(next);
        break;
      case "draft":
        props.onChange({
          ...value,
          filters: {
            ...value.filters,
            draft: next === "all" ? undefined : (next as "only" | "hide"),
          },
        });
        break;
      case "review":
        props.onChange({
          ...value,
          filters: {
            ...value.filters,
            review:
              next === "all"
                ? undefined
                : (next as NonNullable<PullRequestListControls["filters"]["review"]>),
          },
        });
        break;
      case "checks":
        props.onChange({
          ...value,
          filters: {
            ...value.filters,
            checks: next === "all" ? undefined : (next as "passing" | "failing"),
          },
        });
        break;
    }
  };
  const refinementCount =
    Number(value.state !== "open") +
    Number(value.involvement !== "all") +
    Number(Boolean(author)) +
    Number(selectedLabels.length > 0) +
    Number(Boolean(value.filters.draft)) +
    Number(Boolean(value.filters.review)) +
    Number(Boolean(value.filters.checks));
  const count =
    refinementCount + Math.max(0, selectedLabels.length - 1) + Number(Boolean(value.projectId));
  const selectedProject = projects.find(
    (project) =>
      project.id === value.projectId && project.environmentId === value.projectEnvironmentId,
  );
  const allProjectsLabel = t("All projects");
  const projectActions = choices(
    "project",
    Object.fromEntries([
      ["", allProjectsLabel],
      ...projects.map((project) => [
        JSON.stringify([project.environmentId, project.id]),
        project.title,
      ]),
    ]),
    value.projectId ? JSON.stringify([value.projectEnvironmentId, value.projectId]) : "",
  );
  const advancedFilters: MenuProps["actions"] = [
    {
      id: "drafts",
      title: value.filters.draft
        ? m(DRAFTS[value.filters.draft])
        : m(msg({ context: "filter menu" })`Drafts`),
      subactions: choices("draft", resolveOptions(DRAFTS, m), value.filters.draft ?? "all"),
    },
    {
      id: "reviews",
      title: value.filters.review
        ? m(REVIEWS[value.filters.review])
        : m(msg({ context: "filter menu" })`Reviews`),
      subactions: choices("review", resolveOptions(REVIEWS, m), value.filters.review ?? "all"),
    },
    {
      id: "checks",
      title: value.filters.checks
        ? m(CHECKS_TITLES[value.filters.checks])
        : m(msg({ context: "filter menu" })`Checks`),
      subactions: choices("checks", resolveOptions(CHECKS, m), value.filters.checks ?? "all"),
    },
    ...(Platform.OS === "android"
      ? []
      : [
          {
            id: "projects",
            title: selectedProject?.title ?? t("Project"),
            subactions: projectActions,
          },
        ]),
  ];
  const sortAction = {
    id: "sort",
    title: gt({ context: "noun, sort order menu" })`Sort`,
    image: "arrow.up.arrow.down",
    subactions: choices("sort", resolveOptions(SORTS, m), value.sort),
  };
  const reset = (withEnvironment: boolean): MenuProps["actions"][number] => ({
    id: id("reset", withEnvironment ? "environment" : ""),
    title: m(msg("Reset filters")),
    attributes: {
      disabled:
        count === 0 &&
        !props.hidesAuthor &&
        value.sort === "updated" &&
        (!withEnvironment || props.environmentId === null),
    },
  });
  const labels = distinctIgnoringCase([...selectedLabels, ...props.labels]).slice(0, 60);
  const authors = distinctIgnoringCase([
    ...(author && author !== "me" ? [author] : []),
    ...props.authors,
  ]).slice(0, 60);
  const allEnvironmentsLabel = t("All environments");
  const environmentLabel =
    props.environments.find((environment) => environment.id === props.environmentId)?.label ??
    allEnvironmentsLabel;
  const environmentActions = choices(
    "environment",
    Object.fromEntries([
      ["", allEnvironmentsLabel],
      ...props.environments.map((environment) => [environment.id, environment.label]),
    ]),
    props.environmentId ?? "",
  );
  const stateActions = choices("state", resolveOptions(STATES, m), value.state);
  const involvementActions = choices(
    "involvement",
    resolveOptions(INVOLVEMENT, m),
    value.involvement,
  );
  const labelActions: MenuProps["actions"] = [
    { id: id("search", "labels"), title: m(msg("Search labels…")), image: "magnifyingglass" },
    {
      id: id("labels", ""),
      title: m(msg("All labels")),
      state: selectedLabels.length ? "off" : "on",
    },
    ...labels.map((label) => {
      const key = label.toLowerCase();
      const color = Object.hasOwn(props.labelColors, key) ? props.labelColors[key] : undefined;
      return {
        id: id("label", label),
        title: label,
        state: includesIgnoringCase(selectedLabels, label) ? ("on" as const) : ("off" as const),
        ...(color ? { image: "circle.fill", imageColor: color } : {}),
      };
    }),
  ];
  const authorActions: MenuProps["actions"] = [
    { id: id("search", "authors"), title: t("Search authors…"), image: "magnifyingglass" },
    ...choices(
      "author",
      Object.fromEntries([
        ["", t("All authors")],
        ["me", t("Me")],
        ...authors.map((login) => [login, login]),
      ]),
      author ?? "",
    ),
  ];
  const customized = count > 0 || value.sort !== "updated" || props.environmentId !== null;
  const headerMenu: PullRequestFilterMenu | null =
    Platform.OS === "android"
      ? {
          actions: [
            { id: "state", title: t("State"), subactions: stateActions },
            { id: "involvement", title: t("Involvement"), subactions: involvementActions },
            { id: "labels", title: t("Labels"), subactions: labelActions },
            { id: "author", title: t("Author"), subactions: authorActions },
            ...advancedFilters,
            reset(true),
          ],
          scope: {
            environment: {
              title: t("Choose pull request environment"),
              label:
                props.environments.find((environment) => environment.id === props.environmentId)
                  ?.label ?? gt`Environment`,
              accessibilityValue: environmentLabel,
              active: props.environmentId !== null,
              actions: environmentActions,
              selectionMode: "single",
            },
            project: {
              title: t("Project"),
              label: selectedProject?.title ?? gt`Projects`,
              accessibilityValue: selectedProject?.title ?? allProjectsLabel,
              active: value.projectId !== undefined,
              actions: projectActions,
            },
          },
          onSelect: select,
          customized,
          sortAction,
        }
      : null;
  return {
    headerMenu,
    select,
    count,
    refinementCount,
    more: [...advancedFilters, sortAction],
    reset,
    environmentLabel:
      Platform.OS !== "android" && props.environments.length > 1 ? environmentLabel : null,
    environmentActions,
    state: value.state,
    stateActions,
    involvement: value.involvement,
    involvementActions,
    selectedLabelCount: selectedLabels.length,
    labelActions,
    author,
    authorActions,
  };
}

export function PullRequestListFilters(props: {
  /** Android sidebar rows sit further in than full-width rows; the pills follow them. */
  readonly sidebar?: boolean;
  readonly filters: ReturnType<typeof usePullRequestListFilters>;
  readonly savedViewsMenu: ReactNode;
}) {
  const t = useUiTranslation();
  const { count, more, reset, select, author, selectedLabelCount, headerMenu, refinementCount } =
    props.filters;
  const gt = useGT();
  const m = useMessages();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ overflow: "visible" }}
      // In the Android sidebar the first pill lines up with the rows' content instead
      // (8dp row margin + 12dp padding).
      contentContainerStyle={
        props.sidebar && Platform.OS === "android"
          ? { ...ROW_STYLE, paddingHorizontal: 20 }
          : ROW_STYLE
      }
    >
      {headerMenu ? (
        <ListFilterMenu
          label={refinementCount ? `${t("Filters")} · ${refinementCount}` : t("Filters")}
          accessibilityLabel={t("Filter pull requests")}
          icon
          active={refinementCount > 0}
          actions={headerMenu.actions}
          onSelect={headerMenu.onSelect}
        />
      ) : null}
      {props.savedViewsMenu}
      {!headerMenu ? (
        <>
          <ListFilterMenu
            label={count ? String(count) : gt`Filters`}
            icon
            active={count > 0}
            accessibilityLabel={
              count
                ? gt`${plural(
                    { count },
                    {
                      one: part`Filters, ${{ count }} active`,
                      other: part`Filters, ${{ count }} active`,
                    },
                  )}`
                : gt`More filters`
            }
            actions={[...more, reset(false)]}
            onSelect={select}
          />
          {props.filters.environmentLabel !== null ? (
            <ListFilterMenu
              label={props.filters.environmentLabel}
              accessibilityLabel={t("Choose pull request environment")}
              actions={props.filters.environmentActions}
              onSelect={select}
            />
          ) : null}
          <ListFilterMenu
            label={m(STATES[props.filters.state])}
            active={props.filters.state !== "open"}
            accessibilityLabel={gt`Filter by state`}
            actions={props.filters.stateActions}
            onSelect={select}
          />
          <ListFilterMenu
            label={m(INVOLVEMENT[props.filters.involvement])}
            active={props.filters.involvement !== "all"}
            accessibilityLabel={gt`Filter by involvement`}
            actions={props.filters.involvementActions}
            onSelect={select}
          />
          <ListFilterMenu
            label={
              selectedLabelCount
                ? t("Labels {selectedLabelCount}", {
                    selectedLabelCount: String(selectedLabelCount),
                  })
                : t("Labels")
            }
            active={selectedLabelCount > 0}
            accessibilityLabel={t("Filter by label")}
            actions={props.filters.labelActions}
            onSelect={select}
          />
          <ListFilterMenu
            label={author === "me" ? t("By you") : (author ?? t("Author"))}
            active={Boolean(author)}
            accessibilityLabel={t("Filter by author")}
            actions={props.filters.authorActions}
            onSelect={select}
          />
        </>
      ) : null}
    </ScrollView>
  );
}
