import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { IssueCandidatesTarget } from "@t3tools/client-runtime/state/issues";
import {
  ISSUE_CANDIDATES_QUERY_MAX_LENGTH,
  type EnvironmentId,
  type IssueInvolvement,
  type IssueListState,
  type ProjectId,
} from "@t3tools/contracts";
import {
  AtSignIcon,
  FolderGit2Icon,
  LayersIcon,
  ListFilterIcon,
  PenLineIcon,
  TagIcon,
  UserCheckIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { msg, T, useGT, plural, part } from "gt-react";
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
import type { Unresolved } from "~/i18n/messages";
import { useIssueFilterCandidates } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";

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

export const INVOLVEMENT_TABS = [
  { value: "all", label: msg({ context: "issue filter" })`Everyone`, Icon: UsersIcon },
  { value: "assigned", label: msg("Assigned to me"), Icon: UserCheckIcon },
  { value: "authored", label: msg("Opened by me"), Icon: PenLineIcon },
  { value: "mentioned", label: msg("Mentioning me"), Icon: AtSignIcon },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<IssueInvolvement>>>;

/** Every issue list filter behind one button, as the pull request page keeps its own. */
export function IssueFiltersMenu(props: {
  state?: {
    readonly value: IssueListState;
    readonly options: ReadonlyArray<PullRequestFilterOption<IssueListState>>;
    readonly onChange: (state: IssueListState) => void;
  };
  involvement: IssueInvolvement;
  involvementOptions: ReadonlyArray<PullRequestFilterOption<IssueInvolvement>>;
  onInvolvement: (involvement: IssueInvolvement) => void;
  scopes: ReadonlyArray<IssueCandidatesTarget>;
  labels: ReadonlyArray<string>;
  onLabels: (labels: ReadonlyArray<string>) => void;
  assignee: string | undefined;
  onAssignee: (assignee: string | undefined) => void;
  projects?: {
    readonly all: ReadonlyArray<ProjectFaviconProject & { readonly id: ProjectId }>;
    readonly hidden: ReadonlySet<string>;
    readonly onHidden: (hidden: ReadonlyArray<readonly [EnvironmentId, ProjectId]>) => void;
  };
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const count = [
    props.state !== undefined && props.state.value !== "open",
    props.involvement !== "all",
    (props.projects?.hidden.size ?? 0) > 0,
    props.assignee,
    ...props.labels,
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
        {props.state === undefined ? null : (
          <PullRequestFilterRadioSubmenu
            label={gt({ context: "issue state filter" })`State`}
            value={props.state.value}
            options={props.state.options}
            onChange={props.state.onChange}
          />
        )}
        <PullRequestFilterRadioSubmenu
          label={gt`Involvement`}
          value={props.involvement}
          options={props.involvementOptions}
          onChange={props.onInvolvement}
        />
        {props.projects !== undefined &&
        (props.projects.all.length > 0 || props.projects.hidden.size > 0) ? (
          <ProjectsSubmenu searchable={props.projects.all.length > PROJECT_SEARCH_THRESHOLD}>
            <MenuSubTrigger>
              <FolderGit2Icon aria-hidden className="size-3.5" />
              <span className="flex-1">{gt`Projects`}</span>
              <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
                {props.projects.hidden.size === 0
                  ? gt`All projects`
                  : gt`${{ hidden: props.projects.hidden.size }} hidden`}
              </span>
            </MenuSubTrigger>
            <MenuSubPopup>
              <ProjectChoices
                projects={props.projects.all}
                hidden={props.projects.hidden}
                onChange={props.projects.onHidden}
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
                {props.labels.length === 0
                  ? gt({ context: "no label filter" })`Any`
                  : props.labels.length === 1
                    ? props.labels[0]
                    : gt`${plural(
                        { count: props.labels.length },
                        {
                          one: part`${{ count: props.labels.length }} label`,
                          other: part`${{ count: props.labels.length }} labels`,
                        },
                      )}`}
              </span>
            </MenuSubTrigger>
            <MenuSubPopup>
              <LabelChoices scopes={scopes} value={props.labels} onChange={props.onLabels} />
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
              <ProjectFavicon project={project} className="size-3.5" />
              <span className="min-w-0 flex-1 truncate">{project.title}</span>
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
              key={label.name}
              checked={props.value.includes(label.name)}
              onCheckedChange={(next) =>
                props.onChange(
                  next
                    ? [...props.value, label.name].slice(0, 20)
                    : props.value.filter((name) => name !== label.name),
                )
              }
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-full bg-muted-foreground"
                  {...(dot ? { style: { backgroundColor: dot } } : {})}
                />
                <span className="min-w-0 flex-1 truncate">{label.name}</span>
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
          value={props.value ?? ""}
          onValueChange={(next) => props.onChange(next || undefined)}
        >
          <MenuRadioItem value="">
            <span className="flex min-w-0 items-center gap-2">
              <LayersIcon aria-hidden className="size-3.5" />
              <T context="no assignee filter">Anyone</T>
            </span>
          </MenuRadioItem>
          {visible.map((actor) => (
            <MenuRadioItem key={actor.login} value={actor.login}>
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
