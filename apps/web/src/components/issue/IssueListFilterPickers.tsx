import { useAtomValue } from "@effect/atom-react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import {
  distinctIssueFilterLabels,
  hasIssueFilterLabel,
  sameIssueFilterValue,
  toggleIssueFilterLabel,
} from "@t3tools/client-runtime/issue-list";
import type { IssueCandidatesTarget } from "@t3tools/client-runtime/state/issues";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ISSUE_CANDIDATES_QUERY_MAX_LENGTH,
  type IssueInvolvement,
  type IssueListState,
} from "@t3tools/contracts/issue";
import { FolderGit2Icon, LayersIcon, ListFilterIcon, TagIcon, UserIcon } from "lucide-react";
import { T, useGT, plural, part } from "gt-react";
import { useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSearchInput,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { useClientSettings } from "~/hooks/useSettings";
import { useIssueFilterCandidates } from "~/state/issues";
import { projectIconFallbacksByKeyAtom } from "~/state/projects";
import { useDebouncedValue } from "~/state/queries";
import { textDirection } from "~/textDirection";

import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";

import {
  PullRequestFilterRadioSubmenu,
  pullRequestProjectKey,
  type PullRequestFilterOption,
} from "../pullRequest/PullRequestListFilters";
import { pullRequestLabelColor } from "../pullRequest/pullRequestList.logic";
import {
  issueFilterAssigneeChoices,
  issueFilterLabelChoices,
  matchesIssueFilterQuery,
} from "./IssueListFilterPickers.logic";

/** Every issue list filter behind one button, as the pull request page keeps its own. */
export function IssueFiltersMenu(props: {
  state: IssueListState;
  stateOptions: ReadonlyArray<PullRequestFilterOption<IssueListState>>;
  onState: (state: IssueListState) => void;
  involvement: IssueInvolvement;
  involvementOptions: ReadonlyArray<PullRequestFilterOption<IssueInvolvement>>;
  onInvolvement: (involvement: IssueInvolvement) => void;
  scopes: ReadonlyArray<IssueCandidatesTarget>;
  labels: ReadonlyArray<string>;
  onLabels: (labels: ReadonlyArray<string>) => void;
  assignee: string | undefined;
  onAssignee: (assignee: string | undefined) => void;
  projects: ReadonlyArray<ProjectFaviconProject & { readonly id: ProjectId }>;
  hiddenProjects: ReadonlySet<string>;
  onHiddenProjects: (hidden: ReadonlyArray<readonly [EnvironmentId, ProjectId]>) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const labels = distinctIssueFilterLabels(props.labels);
  const count = [
    props.state !== "open",
    props.involvement !== "all",
    props.hiddenProjects.size > 0,
    props.assignee,
    ...labels,
  ].filter(Boolean).length;
  // Read when the menu opens, not with every listing: one request per scope.
  const scopes = open ? props.scopes : [];
  return (
    <Menu onOpenChange={setOpen}>
      <MenuTrigger render={<Button variant="outline" />}>
        <ListFilterIcon className="size-4" />
        <span>
          <T>Filters</T>
        </span>
        {count > 0 ? (
          <span className="rounded-full bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">
            {count}
          </span>
        ) : null}
      </MenuTrigger>
      <MenuPopup align="end" side="bottom">
        <PullRequestFilterRadioSubmenu
          label={gt({ context: "issue state filter" })`State`}
          value={props.state}
          options={props.stateOptions}
          onChange={props.onState}
        />
        <PullRequestFilterRadioSubmenu
          label={gt`Involvement`}
          value={props.involvement}
          options={props.involvementOptions}
          onChange={props.onInvolvement}
        />
        {props.projects.length > 0 || props.hiddenProjects.size > 0 ? (
          <ProjectsSubmenu searchable={props.projects.length > PROJECT_SEARCH_THRESHOLD}>
            <MenuSubTrigger>
              <FolderGit2Icon aria-hidden className="size-3.5" />
              <span className="flex-1">{gt`Projects`}</span>
              <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
                {props.hiddenProjects.size === 0
                  ? gt`All projects`
                  : gt`${plural(
                      { hidden: props.hiddenProjects.size },
                      {
                        one: part`${{ hidden: props.hiddenProjects.size }} hidden`,
                        other: part`${{ hidden: props.hiddenProjects.size }} hidden`,
                      },
                    )}`}
              </span>
            </MenuSubTrigger>
            <MenuSubPopup>
              <ProjectChoices
                projects={props.projects}
                hidden={props.hiddenProjects}
                onChange={props.onHiddenProjects}
              />
            </MenuSubPopup>
          </ProjectsSubmenu>
        ) : null}
        <MenuSeparator />
        <MenuPrimitive.FilterProvider filter={null}>
          <MenuSub>
            <MenuSubTrigger>
              <TagIcon aria-hidden className="size-3.5" />
              <span className="flex-1">
                <T>Labels</T>
              </span>
              <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
                {labels.length === 0
                  ? gt({ context: "no label filter" })`Any`
                  : labels.length === 1
                    ? labels[0]
                    : gt`${plural(
                        { count: labels.length },
                        {
                          one: part`${{ count: labels.length }} label`,
                          other: part`${{ count: labels.length }} labels`,
                        },
                      )}`}
              </span>
            </MenuSubTrigger>
            <MenuSubPopup>
              <LabelChoices scopes={scopes} value={labels} onChange={props.onLabels} />
            </MenuSubPopup>
          </MenuSub>
        </MenuPrimitive.FilterProvider>
        <MenuPrimitive.FilterProvider filter={null}>
          <MenuSub>
            <MenuSubTrigger>
              <UserIcon aria-hidden className="size-3.5" />
              <span className="flex-1">
                <T>Assignee</T>
              </span>
              <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
                {props.assignee ?? gt({ context: "no assignee filter" })`Anyone`}
              </span>
            </MenuSubTrigger>
            <MenuSubPopup>
              <AssigneeChoices scopes={scopes} value={props.assignee} onChange={props.onAssignee} />
            </MenuSubPopup>
          </MenuSub>
        </MenuPrimitive.FilterProvider>
      </MenuPopup>
    </Menu>
  );
}

const PROJECT_SEARCH_THRESHOLD = 8;

/** A searchable submenu needs its own filter scope, as Labels and Assignee have. */
function ProjectsSubmenu(props: { searchable: boolean; children: ReactNode }) {
  const submenu = <MenuSub>{props.children}</MenuSub>;
  return props.searchable ? (
    <MenuPrimitive.FilterProvider filter={null}>{submenu}</MenuPrimitive.FilterProvider>
  ) : (
    submenu
  );
}

function ProjectChoices(props: {
  projects: ReadonlyArray<ProjectFaviconProject & { readonly id: ProjectId }>;
  hidden: ReadonlySet<string>;
  onChange: (hidden: ReadonlyArray<readonly [EnvironmentId, ProjectId]>) => void;
}) {
  const gt = useGT();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacksByKey = useAtomValue(projectIconFallbacksByKeyAtom(groupingSettings));
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const visible = props.projects.filter((project) =>
    matchesIssueFilterQuery(needle, project.title),
  );
  const pairsOf = (keys: Iterable<string>) =>
    [...keys].map((key) => JSON.parse(key) as readonly [EnvironmentId, ProjectId]);
  const allShown = props.hidden.size === 0;
  const choices = (
    <>
      <MenuCheckboxItem
        checked={allShown}
        onCheckedChange={(shown) =>
          props.onChange(
            shown ? [] : pairsOf(props.projects.map((project) => pullRequestProjectKey(project))),
          )
        }
      >
        <span className="flex min-w-0 items-center gap-2">
          <LayersIcon aria-hidden className="size-3.5" />
          <span className="min-w-0 flex-1 truncate">{gt`Show all`}</span>
        </span>
      </MenuCheckboxItem>
      <MenuSeparator />
      {visible.length === 0 ? <MenuItem disabled>{gt`No matching projects.`}</MenuItem> : null}
      {visible.map((project) => {
        const key = pullRequestProjectKey(project);
        return (
          <MenuCheckboxItem
            key={key}
            checked={!props.hidden.has(key)}
            onCheckedChange={(shown) => {
              const next = new Set(props.hidden);
              if (shown) next.delete(key);
              else next.add(key);
              props.onChange(pairsOf(next));
            }}
          >
            <span className="flex min-w-0 items-center gap-2">
              <ProjectFavicon
                project={project}
                fallbackProjects={
                  iconFallbacksByKey.get(`${project.environmentId}:${project.id}`) ?? []
                }
                className="size-3.5"
              />
              <span className="min-w-0 flex-1 truncate" dir={textDirection(project.title)}>
                {project.title}
              </span>
            </span>
          </MenuCheckboxItem>
        );
      })}
    </>
  );
  if (props.projects.length <= PROJECT_SEARCH_THRESHOLD) return choices;
  return (
    <>
      <MenuSearchInput
        autoFocus
        render={<MenuPrimitive.Input />}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder={gt`Search projects`}
        aria-label={gt`Search projects`}
      />
      <MenuPrimitive.List>{choices}</MenuPrimitive.List>
    </>
  );
}

function LabelChoices(props: {
  scopes: ReadonlyArray<IssueCandidatesTarget>;
  value: ReadonlyArray<string>;
  onChange: (value: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const known = useIssueFilterCandidates(props.scopes);
  const visible = issueFilterLabelChoices(known.labels, props.value, query);
  return (
    <>
      <MenuSearchInput
        autoFocus
        render={<MenuPrimitive.Input />}
        busy={known.isPending}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder={gt`Search labels`}
        aria-label={gt`Search labels`}
      />
      <MenuPrimitive.List>
        {visible.length === 0 && !known.isPending ? (
          <MenuItem disabled>
            {known.error === null ? <T>No labels found</T> : <T>The labels could not be read</T>}
          </MenuItem>
        ) : null}
        {visible.map((label) => {
          const dot = pullRequestLabelColor(label.color);
          return (
            <MenuCheckboxItem
              key={label.name.toLowerCase()}
              checked={hasIssueFilterLabel(props.value, label.name)}
              onCheckedChange={(next) =>
                props.onChange(toggleIssueFilterLabel(props.value, label.name, next))
              }
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-full bg-muted-foreground"
                  {...(dot ? { style: { backgroundColor: dot } } : {})}
                />
                <span className="min-w-0 flex-1 truncate" dir={textDirection(label.name)}>
                  {label.name}
                </span>
              </span>
            </MenuCheckboxItem>
          );
        })}
        {known.truncated ? (
          <MenuItem disabled>
            <T>More labels exist than are listed here.</T>
          </MenuItem>
        ) : null}
      </MenuPrimitive.List>
    </>
  );
}

function AssigneeChoices(props: {
  scopes: ReadonlyArray<IssueCandidatesTarget>;
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const known = useIssueFilterCandidates(props.scopes);
  const trimmed = query.trim();
  const searchQuery = trimmed.length <= ISSUE_CANDIDATES_QUERY_MAX_LENGTH ? trimmed : "";
  const debouncedQuery = useDebouncedValue(searchQuery, 250);
  const searched = useIssueFilterCandidates(
    searchQuery.length > 0 && debouncedQuery.length > 0
      ? known.assigneeSearch.map((target) => ({
          ...target,
          input: { ...target.input, query: debouncedQuery },
        }))
      : [],
  );
  const current = searchQuery.length > 0 && searchQuery === debouncedQuery;
  const visible = issueFilterAssigneeChoices(
    known.assignees,
    props.value,
    query,
    current ? searched.assignees : [],
  );
  const searching =
    searchQuery.length > 0 && known.assigneeSearch.length > 0 && (!current || searched.isPending);
  const error = known.error ?? (current ? searched.error : null);
  const selectedValue =
    visible.find((actor) => sameIssueFilterValue(actor.login, props.value))?.login ??
    props.value ??
    "";
  return (
    <>
      <MenuSearchInput
        autoFocus
        render={<MenuPrimitive.Input />}
        busy={known.isPending || searching}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder={gt`Search people`}
        aria-label={gt`Search people`}
      />
      <MenuPrimitive.List>
        <MenuRadioGroup
          value={selectedValue}
          onValueChange={(next) => props.onChange(next || undefined)}
        >
          <MenuRadioItem value="">
            <span className="flex min-w-0 items-center gap-2">
              <LayersIcon aria-hidden className="size-3.5" />
              <T context="no assignee filter">Anyone</T>
            </span>
          </MenuRadioItem>
          {visible.map((actor) => (
            <MenuRadioItem key={actor.login.toLowerCase()} value={actor.login}>
              <span className="min-w-0 flex-1 truncate">
                {actor.login}
                {actor.name ? <span className="text-muted-foreground"> · {actor.name}</span> : null}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {visible.length === 0 && !known.isPending && !searching && error !== null ? (
          <MenuItem disabled>
            <T>The people could not be read</T>
          </MenuItem>
        ) : null}
        {known.truncated ? (
          <MenuItem disabled>
            <T>More people exist than are listed here.</T>
          </MenuItem>
        ) : null}
      </MenuPrimitive.List>
    </>
  );
}
