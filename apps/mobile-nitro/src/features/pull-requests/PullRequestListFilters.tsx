import {
  DEFAULT_PR_LIST_CONTROLS,
  distinctIgnoringCase,
  includesIgnoringCase,
  toggledPullRequestLabels,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";
import type { ReactNode } from "react";
import { View } from "react-nitro-renderer";

import { FilterMenuChip } from "../../ui/MenuChips.tsx";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";

// apps/mobile's PullRequestListFilters copy and order.
const STATES = { open: "Open", closed: "Closed", merged: "Merged", all: "All states" };
const INVOLVEMENT = { all: "All PRs", reviewing: "Your review", authored: "By you" };
const DRAFTS = { all: "All drafts", only: "Drafts only", hide: "Hide drafts" };
const REVIEWS = {
  all: "All reviews",
  approved: "Approved",
  "changes-requested": "Changes requested",
  "review-required": "Review required",
  none: "No reviews",
};
const CHECKS = { all: "All checks", passing: "Passing", failing: "Failing" };
const SORTS = { updated: "Recently updated", created: "Newest created", oldest: "Oldest updated" };

const id = (field: string, value: string) => JSON.stringify([field, value]);

function choices(
  group: string,
  field: string,
  options: Readonly<Record<string, string>>,
  selected: string,
): NavigationFilter[] {
  return Object.entries(options).map(([value, title]) => ({
    id: id(field, value),
    title,
    group,
    on: value === selected,
  }));
}

/** apps/mobile's usePullRequestListFilters: the pills' menus and what each selection changes. */
export function usePullRequestListFilters(props: {
  readonly environments: readonly { readonly id: string; readonly label: string }[];
  readonly environmentId: string | null;
  readonly onEnvironmentChange: (id: string | null) => void;
  readonly value: PullRequestListControls;
  readonly onChange: (value: PullRequestListControls) => void;
  readonly authors: readonly string[];
  readonly labels: readonly string[];
  readonly projects: readonly { id: string; title: string; environmentId: string }[];
  /** Opens a picker that searches the host, for a label or author no loaded row carries. */
  readonly onSearch: (kind: "labels" | "authors") => void;
}) {
  const { value, projects } = props;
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
        props.onChange(DEFAULT_PR_LIST_CONTROLS);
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
          (candidate) => JSON.stringify([candidate.environmentId, candidate.id]) === next,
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
  // UIKit menus here have no submenus, so each of apps/mobile's submenus is a titled section.
  const more: NavigationFilter[] = [
    ...choices("Drafts", "draft", DRAFTS, value.filters.draft ?? "all"),
    ...choices("Reviews", "review", REVIEWS, value.filters.review ?? "all"),
    ...choices("Checks", "checks", CHECKS, value.filters.checks ?? "all"),
    ...choices(
      "Project",
      "project",
      Object.fromEntries([
        ["", "All projects"],
        ...projects.map((project) => [
          JSON.stringify([project.environmentId, project.id]),
          project.title,
        ]),
      ]),
      value.projectId ? JSON.stringify([value.projectEnvironmentId, value.projectId]) : "",
    ),
    ...choices("Sort", "sort", SORTS, value.sort),
    // A disabled item is not expressible here, so Reset only appears when it would change something.
    ...(count > 0 || value.sort !== "updated"
      ? [{ id: id("reset", ""), title: "Reset filters", group: "", on: false }]
      : []),
  ];
  const labels = distinctIgnoringCase([...selectedLabels, ...props.labels]).slice(0, 60);
  const authors = distinctIgnoringCase([
    ...(author && author !== "me" ? [author] : []),
    ...props.authors,
  ]).slice(0, 60);
  const labelItems: NavigationFilter[] = [
    { id: id("search", "labels"), title: "Search labels…", group: "", on: false },
    { id: id("labels", ""), title: "All labels", group: "Labels", on: !selectedLabels.length },
    ...labels.map((label) => ({
      id: id("label", label),
      title: label,
      group: "Labels",
      on: includesIgnoringCase(selectedLabels, label),
    })),
  ];
  const authorItems: NavigationFilter[] = [
    { id: id("search", "authors"), title: "Search authors…", group: "", on: false },
    ...choices(
      "Author",
      "author",
      Object.fromEntries([
        ["", "All authors"],
        ["me", "Me"],
        ...authors.map((login) => [login, login]),
      ]),
      author ?? "",
    ),
  ];
  return {
    select,
    count,
    more,
    environmentLabel:
      props.environments.length > 1
        ? (props.environments.find((environment) => environment.id === props.environmentId)
            ?.label ?? "All environments")
        : null,
    environmentItems: choices(
      "Environment",
      "environment",
      Object.fromEntries([
        ["", "All environments"],
        ...props.environments.map((environment) => [environment.id, environment.label]),
      ]),
      props.environmentId ?? "",
    ),
    state: value.state,
    stateItems: choices("State", "state", STATES, value.state),
    involvement: value.involvement,
    involvementItems: choices("Involvement", "involvement", INVOLVEMENT, value.involvement),
    selectedLabelCount: selectedLabels.length,
    labelItems,
    author,
    authorItems,
  };
}

/** The list's pill row: saved views, Filters, environment, state, involvement, labels, author. */
export function PullRequestListFilters(props: {
  readonly filters: ReturnType<typeof usePullRequestListFilters>;
  readonly savedViewsMenu: ReactNode;
}) {
  const { filters } = props;
  const { count, select, author, selectedLabelCount } = filters;
  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 2,
        paddingBottom: 10,
      }}
    >
      {props.savedViewsMenu}
      <FilterMenuChip
        label={count ? String(count) : "Filters"}
        icon
        active={count > 0}
        accessibilityTitle={count ? `Filters, ${count} active` : "More filters"}
        items={filters.more}
        onSelect={select}
      />
      {filters.environmentLabel !== null ? (
        <FilterMenuChip
          label={filters.environmentLabel}
          accessibilityTitle="Choose pull request environment"
          items={filters.environmentItems}
          onSelect={select}
        />
      ) : null}
      <FilterMenuChip
        label={STATES[filters.state]}
        active={filters.state !== "open"}
        accessibilityTitle="Filter by state"
        items={filters.stateItems}
        onSelect={select}
      />
      <FilterMenuChip
        label={INVOLVEMENT[filters.involvement]}
        active={filters.involvement !== "all"}
        accessibilityTitle="Filter by involvement"
        items={filters.involvementItems}
        onSelect={select}
      />
      <FilterMenuChip
        label={selectedLabelCount ? `Labels ${selectedLabelCount}` : "Labels"}
        active={selectedLabelCount > 0}
        accessibilityTitle="Filter by label"
        items={filters.labelItems}
        onSelect={select}
      />
      <FilterMenuChip
        label={author === "me" ? "By you" : (author ?? "Author")}
        active={Boolean(author)}
        accessibilityTitle="Filter by author"
        items={filters.authorItems}
        onSelect={select}
      />
    </View>
  );
}
