import { pullRequestLabelTitles } from "@t3tools/client-runtime/pull-request-selection";
import { useEnvironmentSymbol } from "../../state/environmentSymbol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, useGT, useMessages, plural, part, type Msg } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, ScrollView } from "react-native";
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
function choices(field: string, options: Readonly<Record<string, string>>, selected: string) {
  return Object.entries(options).map(([value, title]) => ({
    id: id(field, value),
    title,
    state: value === selected ? ("on" as const) : ("off" as const),
  }));
}

export interface PullRequestFilterMenu {
  readonly actions: MenuProps["actions"];
  readonly onSelect: (id: string) => void;
  /** Whether any filter, the environment, or a non-default sort is active. */
  readonly customized: boolean;
}

/**
 * Builds the filter pills and, on Android, the header's full filter menu. The list screen owns
 * the call so both the pills and the header it frames read the same menu.
 */
export function usePullRequestListFilters(props: {
  readonly environments: readonly { id: EnvironmentId; label: string }[];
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
        // The Android header menu also holds the environment, so its reset clears that too.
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
  const count =
    Number(value.state !== "open") +
    Number(value.involvement !== "all") +
    Number(Boolean(author)) +
    selectedLabels.length +
    Number(Boolean(value.filters.draft)) +
    Number(Boolean(value.filters.review)) +
    Number(Boolean(value.filters.checks)) +
    Number(Boolean(value.projectId));
  const more: MenuProps["actions"] = [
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
    {
      id: "projects",
      title:
        projects.find(
          (project) =>
            project.id === value.projectId && project.environmentId === value.projectEnvironmentId,
        )?.title ?? m(msg({ context: "filter menu" })`Project`),
      subactions: choices(
        "project",
        Object.fromEntries([
          ["", m(msg("All projects"))],
          ...projects.map((project) => [
            JSON.stringify([project.environmentId, project.id]),
            project.title,
          ]),
        ]),
        value.projectId ? JSON.stringify([value.projectEnvironmentId, value.projectId]) : "",
      ),
    },
    {
      id: "sort",
      title: m(SORTS[value.sort]),
      subactions: choices("sort", resolveOptions(SORTS, m), value.sort),
    },
  ];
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
  const labelTitle = pullRequestLabelTitles(labels);
  const authors = distinctIgnoringCase([
    ...(author && author !== "me" ? [author] : []),
    ...props.authors,
  ]).slice(0, 60);
  const symbolOf = useEnvironmentSymbol();
  const environmentActions = choices(
    "environment",
    Object.fromEntries([
      ["", m(msg("All environments"))],
      ...props.environments.map((environment) => [environment.id, environment.label]),
    ]),
    props.environmentId ?? "",
  ).map((action) => {
    const environment = props.environments.find(
      (candidate) => id("environment", candidate.id) === action.id,
    );
    return environment === undefined ? action : { ...action, image: symbolOf(environment.id) };
  });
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
        title: labelTitle(label),
        state: includesIgnoringCase(selectedLabels, label) ? ("on" as const) : ("off" as const),
        ...(color ? { image: "circle.fill", imageColor: color } : {}),
      };
    }),
  ];
  const authorActions: MenuProps["actions"] = [
    { id: id("search", "authors"), title: m(msg("Search authors…")), image: "magnifyingglass" },
    ...choices(
      "author",
      Object.fromEntries([
        ["", m(msg("All authors"))],
        ["me", m(msg({ context: "author filter, the current user" })`Me`)],
        ...authors.map((login) => [login, login]),
      ]),
      author ?? "",
    ),
  ];
  const customized = count > 0 || value.sort !== "updated" || props.environmentId !== null;
  // The Android header's filter button opens every filter.
  const headerMenu: PullRequestFilterMenu | null =
    Platform.OS === "android"
      ? {
          actions: [
            {
              id: "environment",
              title: m(msg({ context: "filter menu" })`Environment`),
              subactions: environmentActions,
            },
            {
              id: "state",
              title: m(msg({ context: "filter menu" })`State`),
              subactions: stateActions,
            },
            {
              id: "involvement",
              title: m(msg({ context: "filter menu" })`Involvement`),
              subactions: involvementActions,
            },
            {
              id: "labels",
              title: m(msg({ context: "filter menu" })`Labels`),
              subactions: labelActions,
            },
            {
              id: "author",
              title: m(msg({ context: "filter menu" })`Author`),
              subactions: authorActions,
            },
            ...more,
            reset(true),
          ],
          onSelect: select,
          customized,
        }
      : null;
  return {
    headerMenu,
    select,
    count,
    more,
    reset,
    environmentLabel:
      props.environments.length > 1
        ? (props.environments.find((environment) => environment.id === props.environmentId)
            ?.label ?? m(msg("All environments")))
        : null,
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
  const { count, more, reset, select, author, selectedLabelCount } = props.filters;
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
      {props.savedViewsMenu}
      {Platform.OS === "android" ? null : (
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
      )}
      {props.filters.environmentLabel !== null ? (
        <ListFilterMenu
          label={props.filters.environmentLabel}
          accessibilityLabel={gt`Choose pull request environment`}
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
            ? gt`Labels ${{ count: selectedLabelCount }}`
            : gt({ context: "filter menu" })`Labels`
        }
        active={selectedLabelCount > 0}
        accessibilityLabel={gt`Filter by label`}
        actions={props.filters.labelActions}
        onSelect={select}
      />
      <ListFilterMenu
        label={author === "me" ? gt`By you` : (author ?? gt({ context: "filter menu" })`Author`)}
        active={Boolean(author)}
        accessibilityLabel={gt`Filter by author`}
        actions={props.filters.authorActions}
        onSelect={select}
      />
    </ScrollView>
  );
}
