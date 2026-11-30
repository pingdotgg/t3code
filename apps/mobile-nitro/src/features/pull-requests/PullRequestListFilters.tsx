import {
  DEFAULT_PR_LIST_CONTROLS,
  distinctIgnoringCase,
  includesIgnoringCase,
  toggledPullRequestLabels,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { ChipRow, FilterMenuChip } from "../../ui/MenuChips.tsx";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";

// apps/mobile's PullRequestListFilters copy and order.
const STATES = {
  open: msg("Open", { $context: "pull request state filter" }),
  closed: msg("Closed", { $context: "pull request state filter" }),
  merged: msg("Merged", { $context: "pull request state filter" }),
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
  approved: msg("Approved", { $context: "review status filter" }),
  "changes-requested": msg("Changes requested"),
  "review-required": msg("Review required"),
  none: msg("No reviews"),
};
const CHECKS = {
  all: msg("All checks"),
  passing: msg("Passing", { $context: "CI checks filter" }),
  failing: msg("Failing", { $context: "CI checks filter" }),
};
const SORTS = {
  updated: msg("Recently updated"),
  created: msg("Newest created"),
  oldest: msg("Oldest updated"),
};

const resolveOptions = (options: Readonly<Record<string, string>>, resolve: MessageResolver) =>
  Object.fromEntries(Object.entries(options).map(([key, title]) => [key, resolve(title)]));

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
  const m = useMessages();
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
    ...choices(
      m(msg("Drafts", { $context: "filter menu" })),
      "draft",
      resolveOptions(DRAFTS, m),
      value.filters.draft ?? "all",
    ),
    ...choices(
      m(msg("Reviews", { $context: "filter menu" })),
      "review",
      resolveOptions(REVIEWS, m),
      value.filters.review ?? "all",
    ),
    ...choices(
      m(msg("Checks", { $context: "filter menu" })),
      "checks",
      resolveOptions(CHECKS, m),
      value.filters.checks ?? "all",
    ),
    ...choices(
      m(msg("Project", { $context: "filter menu" })),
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
    ...choices(
      m(msg("Sort", { $context: "noun, sort order menu" })),
      "sort",
      resolveOptions(SORTS, m),
      value.sort,
    ),
    // A disabled item is not expressible here, so Reset only appears when it would change something.
    ...(count > 0 || value.sort !== "updated"
      ? [{ id: id("reset", ""), title: m(msg("Reset filters")), group: "", on: false }]
      : []),
  ];
  const labels = distinctIgnoringCase([...selectedLabels, ...props.labels]).slice(0, 60);
  const authors = distinctIgnoringCase([
    ...(author && author !== "me" ? [author] : []),
    ...props.authors,
  ]).slice(0, 60);
  const labelItems: NavigationFilter[] = [
    { id: id("search", "labels"), title: m(msg("Search labels…")), group: "", on: false },
    {
      id: id("labels", ""),
      title: m(msg("All labels")),
      group: m(msg("Labels", { $context: "filter menu" })),
      on: !selectedLabels.length,
    },
    ...labels.map((label) => ({
      id: id("label", label),
      title: label,
      group: m(msg("Labels", { $context: "filter menu" })),
      on: includesIgnoringCase(selectedLabels, label),
    })),
  ];
  const authorItems: NavigationFilter[] = [
    { id: id("search", "authors"), title: m(msg("Search authors…")), group: "", on: false },
    ...choices(
      m(msg("Author", { $context: "filter menu" })),
      "author",
      Object.fromEntries([
        ["", m(msg("All authors"))],
        ["me", m(msg("Me", { $context: "author filter, the current user" }))],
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
            ?.label ?? m(msg("All environments")))
        : null,
    environmentItems: choices(
      m(msg("Environment", { $context: "filter menu" })),
      "environment",
      Object.fromEntries([
        ["", m(msg("All environments"))],
        ...props.environments.map((environment) => [environment.id, environment.label]),
      ]),
      props.environmentId ?? "",
    ),
    state: value.state,
    stateItems: choices(
      m(msg("State", { $context: "filter menu" })),
      "state",
      resolveOptions(STATES, m),
      value.state,
    ),
    involvement: value.involvement,
    involvementItems: choices(
      m(msg("Involvement", { $context: "filter menu" })),
      "involvement",
      resolveOptions(INVOLVEMENT, m),
      value.involvement,
    ),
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
  const m = useMessages();
  const { count, select, author, selectedLabelCount } = filters;
  return (
    <ChipRow>
      {props.savedViewsMenu}
      <FilterMenuChip
        key="filters"
        label={count ? String(count) : m(msg("Filters"))}
        icon
        active={count > 0}
        accessibilityTitle={
          count
            ? m(
                msg(
                  "{count, plural, one {Filters, {count} active} other {Filters, {count} active}}",
                  { count },
                ),
              )
            : m(msg("More filters"))
        }
        items={filters.more}
        onSelect={select}
      />
      {filters.environmentLabel !== null ? (
        <FilterMenuChip
          key="environment"
          label={filters.environmentLabel}
          accessibilityTitle={m(msg("Choose pull request environment"))}
          items={filters.environmentItems}
          onSelect={select}
        />
      ) : null}
      <FilterMenuChip
        key="state"
        label={m(STATES[filters.state])}
        active={filters.state !== "open"}
        accessibilityTitle={m(msg("Filter by state"))}
        items={filters.stateItems}
        onSelect={select}
      />
      <FilterMenuChip
        key="involvement"
        label={m(INVOLVEMENT[filters.involvement])}
        active={filters.involvement !== "all"}
        accessibilityTitle={m(msg("Filter by involvement"))}
        items={filters.involvementItems}
        onSelect={select}
      />
      <FilterMenuChip
        key="labels"
        label={
          selectedLabelCount
            ? m(msg("Labels {count}", { count: selectedLabelCount }))
            : m(msg("Labels", { $context: "filter menu" }))
        }
        active={selectedLabelCount > 0}
        accessibilityTitle={m(msg("Filter by label"))}
        items={filters.labelItems}
        onSelect={select}
      />
      <FilterMenuChip
        key="author"
        label={
          author === "me"
            ? m(msg("By you"))
            : (author ?? m(msg("Author", { $context: "filter menu" })))
        }
        active={Boolean(author)}
        accessibilityTitle={m(msg("Filter by author"))}
        items={filters.authorItems}
        onSelect={select}
      />
    </ChipRow>
  );
}
