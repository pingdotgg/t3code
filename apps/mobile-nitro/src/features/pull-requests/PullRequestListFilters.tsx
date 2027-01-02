import { pullRequestLabelTitles } from "@t3tools/client-runtime/pull-request-selection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PR_LIST_CONTROLS,
  distinctIgnoringCase,
  includesIgnoringCase,
  toggledPullRequestLabels,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";
import { msg, part, plural, type Msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Platform } from "nitro-ui-core";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { ChipRow, FilterMenuChip } from "../../ui/MenuChips.tsx";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";

// apps/mobile's PullRequestListFilters copy and order.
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
const SORTS = {
  updated: msg("Recently updated"),
  created: msg("Newest created"),
  oldest: msg("Oldest updated"),
};

const resolveOptions = (
  options: Readonly<Record<string, string | Msg>>,
  resolve: MessageResolver,
) => Object.fromEntries(Object.entries(options).map(([key, title]) => [key, resolve(title)]));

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
  readonly environments: readonly { readonly id: EnvironmentId; readonly label: string }[];
  readonly environmentId: string | null;
  readonly onEnvironmentChange: (id: string | null) => void;
  readonly value: PullRequestListControls;
  /** Typed authors the menu cannot show still apply, so Reset stays available to clear them. */
  readonly hidesAuthor: boolean;
  /** `reset` also clears what the menu cannot show, like a hidden stored author. */
  readonly onChange: (value: PullRequestListControls, reset?: boolean) => void;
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
        props.onChange(DEFAULT_PR_LIST_CONTROLS, true);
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
      m(msg({ context: "filter menu" })`Drafts`),
      "draft",
      resolveOptions(DRAFTS, m),
      value.filters.draft ?? "all",
    ),
    ...choices(
      m(msg({ context: "filter menu" })`Reviews`),
      "review",
      resolveOptions(REVIEWS, m),
      value.filters.review ?? "all",
    ),
    ...choices(
      m(msg({ context: "filter menu" })`Checks`),
      "checks",
      resolveOptions(CHECKS, m),
      value.filters.checks ?? "all",
    ),
    ...choices(
      m(msg({ context: "filter menu" })`Project`),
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
      m(msg({ context: "noun, sort order menu" })`Sort`),
      "sort",
      resolveOptions(SORTS, m),
      value.sort,
    ),
    // A disabled item is not expressible here, so Reset only appears when it would change something.
    ...(count > 0 || props.hidesAuthor || value.sort !== "updated"
      ? [{ id: id("reset", ""), title: m(msg("Reset filters")), group: "", on: false }]
      : []),
  ];
  const labels = distinctIgnoringCase([...selectedLabels, ...props.labels]).slice(0, 60);
  const labelTitle = pullRequestLabelTitles(labels);
  const authors = distinctIgnoringCase([
    ...(author && author !== "me" ? [author] : []),
    ...props.authors,
  ]).slice(0, 60);
  const symbolOf = useEnvironmentSymbol();
  const labelItems: NavigationFilter[] = [
    { id: id("search", "labels"), title: m(msg("Search labels…")), group: "", on: false },
    {
      id: id("labels", ""),
      title: m(msg("All labels")),
      group: m(msg({ context: "filter menu" })`Labels`),
      on: !selectedLabels.length,
    },
    ...labels.map((label) => ({
      id: id("label", label),
      title: labelTitle(label),
      group: m(msg({ context: "filter menu" })`Labels`),
      on: includesIgnoringCase(selectedLabels, label),
    })),
  ];
  const authorItems: NavigationFilter[] = [
    { id: id("search", "authors"), title: m(msg("Search authors…")), group: "", on: false },
    ...choices(
      m(msg({ context: "filter menu" })`Author`),
      "author",
      Object.fromEntries([
        ["", m(msg("All authors"))],
        ["me", m(msg({ context: "author filter, the current user" })`Me`)],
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
      m(msg({ context: "filter menu" })`Environment`),
      "environment",
      Object.fromEntries([
        ["", m(msg("All environments"))],
        ...props.environments.map((environment) => [environment.id, environment.label]),
      ]),
      props.environmentId ?? "",
    ).map((item) => {
      const environment = props.environments.find(
        (candidate) => id("environment", candidate.id) === item.id,
      );
      return environment === undefined ? item : { ...item, systemImage: symbolOf(environment.id) };
    }),
    state: value.state,
    stateItems: choices(
      m(msg({ context: "filter menu" })`State`),
      "state",
      resolveOptions(STATES, m),
      value.state,
    ),
    involvement: value.involvement,
    involvementItems: choices(
      m(msg({ context: "filter menu" })`Involvement`),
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
      {Platform.OS === "android" ? null : (
        <FilterMenuChip
          key="filters"
          label={count ? String(count) : m(msg("Filters"))}
          icon
          active={count > 0}
          accessibilityTitle={
            count
              ? m(
                  msg`${plural({ count }, { one: part`Filters, ${{ count }} active`, other: part`Filters, ${{ count }} active` })}`,
                )
              : m(msg("More filters"))
          }
          items={filters.more}
          onSelect={select}
        />
      )}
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
            ? m(msg`Labels ${{ count: selectedLabelCount }}`)
            : m(msg({ context: "filter menu" })`Labels`)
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
            : (author ?? m(msg({ context: "filter menu" })`Author`))
        }
        active={Boolean(author)}
        accessibilityTitle={m(msg("Filter by author"))}
        items={filters.authorItems}
        onSelect={select}
      />
    </ChipRow>
  );
}
