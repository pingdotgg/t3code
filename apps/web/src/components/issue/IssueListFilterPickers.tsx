import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { IssueCandidatesTarget } from "@t3tools/client-runtime/state/issues";
import type {
  AzureDevOpsIssueFilters,
  AzureDevOpsIterationTeam,
  EnvironmentId,
  IssueInvolvement,
  IssueListState,
  ProjectId,
} from "@t3tools/contracts";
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
import { useIssueFilterCandidates } from "~/state/issues";

import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";

import {
  PullRequestFilterRadioSubmenu,
  pullRequestProjectKey,
  type PullRequestFilterOption,
} from "../pullRequest/PullRequestListFilters";
import { pullRequestLabelColor } from "../pullRequest/pullRequestList.logic";
import {
  endedIteration,
  issueFilterAssigneeChoices,
  issueFilterLabelChoices,
  matchesIssueFilterQuery,
  VISIBLE_CHOICES,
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
  azureDevOps: AzureDevOpsIssueFilters | undefined;
  onAzureDevOps: (filters: AzureDevOpsIssueFilters | undefined) => void;
  /** The work item types a board shows until a choice is made; unset where there is no default. */
  defaultTypes?: ReadonlyArray<string> | undefined;
  /** A board has its own Assignee pick, with counts, so this one stays out unless it is set. */
  boardAssignee?: boolean;
  projects: ReadonlyArray<ProjectFaviconProject & { readonly id: ProjectId }>;
  hiddenProjects: ReadonlySet<string>;
  onHiddenProjects: (hidden: ReadonlyArray<readonly [EnvironmentId, ProjectId]>) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const count = [
    props.state !== "open",
    props.involvement !== "all",
    props.hiddenProjects.size > 0,
    props.assignee,
    props.labels.length > 0,
    ...Object.entries(props.azureDevOps ?? {}).map(([key, value]) =>
      key === "openIncludesResolved" ? false : Array.isArray(value) ? value.length > 0 : value,
    ),
  ].filter(Boolean).length;
  // Read when the menu opens, not with every listing: one request per scope.
  const scopes = open ? props.scopes : [];
  // Azure DevOps cannot find mentions, so its own multi-choice Involvement replaces the single one.
  const allAzureDevOps =
    scopes.length > 0 && scopes.every(({ input }) => input.tracker === "azure-devops");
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
        {allAzureDevOps ? null : (
          <PullRequestFilterRadioSubmenu
            label={gt`Involvement`}
            value={props.involvement}
            options={props.involvementOptions}
            onChange={props.onInvolvement}
          />
        )}
        {props.projects.length > 0 || props.hiddenProjects.size > 0 ? (
          <ProjectsSubmenu searchable={props.projects.length > PROJECT_SEARCH_THRESHOLD}>
            <MenuSubTrigger>
              <FolderGit2Icon aria-hidden className="size-3.5" />
              <span className="flex-1">{gt`Projects`}</span>
              <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
                {props.hiddenProjects.size === 0
                  ? gt`All projects`
                  : gt`${{ hidden: props.hiddenProjects.size }} hidden`}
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
        <AzureDevOpsFilters
          scopes={scopes}
          value={props.azureDevOps}
          defaultTypes={props.defaultTypes}
          onChange={props.onAzureDevOps}
        />
        <MenuSeparator />
        <MenuPrimitive.FilterProvider filter={null}>
          <MenuSub>
            <MenuSubTrigger>
              <TagIcon aria-hidden className="size-3.5" />
              <span className="flex-1">{allAzureDevOps ? gt`Tags` : <T>Labels</T>}</span>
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
        {props.boardAssignee && !props.assignee ? null : (
          <MenuPrimitive.FilterProvider filter={null}>
            <MenuSub>
              <MenuSubTrigger>
                <UserIcon aria-hidden className="size-3.5" />
                <span className="flex-1">
                  <T>Assignee</T>
                </span>
                <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
                  {props.assignee ?? gt({ context: "no label filter" })`Any`}
                </span>
              </MenuSubTrigger>
              <MenuSubPopup>
                <AssigneeChoices
                  scopes={scopes}
                  value={props.assignee}
                  onChange={props.onAssignee}
                />
              </MenuSubPopup>
            </MenuSub>
          </MenuPrimitive.FilterProvider>
        )}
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

function AzureDevOpsFilters(props: {
  scopes: ReadonlyArray<IssueCandidatesTarget>;
  value: AzureDevOpsIssueFilters | undefined;
  defaultTypes: ReadonlyArray<string> | undefined;
  onChange: (filters: AzureDevOpsIssueFilters | undefined) => void;
}) {
  const gt = useGT();
  const [today] = useState(() => new Date());
  const scopes = props.scopes.filter(({ input }) => input.tracker === "azure-devops");
  const candidates = useIssueFilterCandidates(scopes);
  if (scopes.length === 0 && !props.value) return null;
  const fields = [{ key: "iterationPath", label: gt`Iteration` }] as const;
  const multiFields = [
    { key: "workItemType", label: gt`Work item type`, fallback: props.defaultTypes },
    { key: "areaPath", label: gt`Area path`, fallback: undefined },
  ] as const;
  const setMany = (key: "workItemType" | "areaPath", values: ReadonlyArray<string>) => {
    const filters = { ...props.value };
    // Empty is kept where a default would otherwise come back; elsewhere it is no filter.
    if (values.length === 0 && !(key === "workItemType" && props.defaultTypes)) delete filters[key];
    else filters[key] = values;
    props.onChange(Object.keys(filters).length ? filters : undefined);
  };
  // The text says an ended sprint ended; colour alone would not reach everyone.
  const currentIterationLabel = (team: AzureDevOpsIterationTeam) => {
    const ended = endedIteration(team, today);
    return ended
      ? gt`${{ sprint: ended.name }} (ended ${{ date: ended.endedOn }}) · ${{ team: team.name }}`
      : gt`Current iteration · ${{ team: team.name }}`;
  };
  const iteration = fields.map(({ key, label }) => {
    const teams = key === "iterationPath" ? (candidates.azureDevOps?.iterationTeams ?? []) : [];
    const stored = key === "iterationPath" ? props.value?.currentIterationTeam : undefined;
    // The stored team may predate the sprint's end, so the freshly read one labels it.
    const team = stored && (teams.find(({ id }) => id === stored.id) ?? stored);
    return (
      <MenuSub key={key}>
        <MenuSubTrigger>
          <span className="flex-1">{label}</span>
          <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
            {team ? currentIterationLabel(team) : (props.value?.[key] ?? gt`Any`)}
          </span>
        </MenuSubTrigger>
        <MenuSubPopup>
          <WorkItemFilterChoices
            label={label}
            value={
              team
                ? { value: `team:${team.id}`, label: currentIterationLabel(team) }
                : props.value?.[key]
                  ? { value: `field:${props.value[key]}`, label: props.value[key] }
                  : undefined
            }
            choices={[
              ...teams.map((choice) => ({
                value: `team:${choice.id}`,
                label: currentIterationLabel(choice),
              })),
              ...(candidates.azureDevOps?.[key] ?? []).map((choice) => ({
                value: `field:${choice}`,
                label: choice,
              })),
            ]}
            loading={candidates.isPending}
            onChange={(choice) => {
              const filters = { ...props.value };
              if (key === "iterationPath") delete filters.currentIterationTeam;
              const selectedTeam = teams.find((team) => choice === `team:${team.id}`);
              if (selectedTeam) filters.currentIterationTeam = selectedTeam;
              if (choice.startsWith("field:")) filters[key] = choice.slice("field:".length);
              else delete filters[key];
              props.onChange(Object.keys(filters).length ? filters : undefined);
            }}
          />
        </MenuSubPopup>
      </MenuSub>
    );
  });
  const involvement = props.value?.involvement ?? [];
  const ways = [
    { value: "assigned", label: gt`Assigned to me` },
    { value: "authored", label: gt`Opened by me` },
  ] as const;
  const setInvolvement = (values: ReadonlyArray<"assigned" | "authored">) => {
    const { involvement: _, ...rest } = props.value ?? {};
    const filters = values.length === 0 ? rest : { ...rest, involvement: values };
    props.onChange(Object.keys(filters).length ? filters : undefined);
  };
  return (
    <>
      {scopes.length > 0 ? (
        <MenuSub>
          <MenuSubTrigger>
            <span className="flex-1">{gt`Involvement`}</span>
            <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
              {involvement.length === 0
                ? gt({ context: "issue filter" })`Everyone`
                : involvement
                    .map((way) => ways.find((item) => item.value === way)?.label)
                    .join(", ")}
            </span>
          </MenuSubTrigger>
          <MenuSubPopup>
            <MenuCheckboxItem
              checked={involvement.length === 0}
              onCheckedChange={() => setInvolvement([])}
            >
              {gt({ context: "issue filter" })`Everyone`}
            </MenuCheckboxItem>
            <MenuSeparator />
            {ways.map((way) => (
              <MenuCheckboxItem
                key={way.value}
                checked={involvement.includes(way.value)}
                onCheckedChange={(next) =>
                  setInvolvement(
                    next
                      ? [...involvement, way.value]
                      : involvement.filter((value) => value !== way.value),
                  )
                }
              >
                {way.label}
              </MenuCheckboxItem>
            ))}
          </MenuSubPopup>
        </MenuSub>
      ) : null}
      {iteration}
      {multiFields.map(({ key, label, fallback }) => {
        const selected = props.value?.[key] ?? fallback ?? [];
        return (
          <MenuPrimitive.FilterProvider key={key} filter={null}>
            <MenuSub>
              <MenuSubTrigger>
                <span className="flex-1">{label}</span>
                <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
                  {selected.length === 0
                    ? gt`Any`
                    : selected.length === 1
                      ? selected[0]
                      : gt`${{ count: selected.length }} selected`}
                </span>
              </MenuSubTrigger>
              <MenuSubPopup>
                <WorkItemMultiChoices
                  label={label}
                  selected={selected}
                  choices={candidates.azureDevOps?.[key] ?? []}
                  loading={candidates.isPending}
                  onChange={(values) => setMany(key, values)}
                />
              </MenuSubPopup>
            </MenuSub>
          </MenuPrimitive.FilterProvider>
        );
      })}
    </>
  );
}

function WorkItemMultiChoices(props: {
  label: string;
  selected: ReadonlyArray<string>;
  choices: ReadonlyArray<string>;
  loading: boolean;
  onChange: (values: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const visible = props.choices
    .filter((choice) => matchesIssueFilterQuery(needle, choice))
    .slice(0, VISIBLE_CHOICES);
  const stale = props.selected.filter(
    (choice) => !visible.includes(choice) && matchesIssueFilterQuery(needle, choice),
  );
  return (
    <>
      <MenuSearchInput
        autoFocus
        render={<MenuPrimitive.Input />}
        busy={props.loading}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder={gt`Search ${{ label: props.label }}`}
        aria-label={gt`Search ${{ label: props.label }}`}
      />
      <MenuPrimitive.List>
        <MenuCheckboxItem
          checked={props.selected.length === 0}
          onCheckedChange={() => props.onChange([])}
        >
          {gt`Any`}
        </MenuCheckboxItem>
        <MenuSeparator />
        {[...stale, ...visible].map((choice) => (
          <MenuCheckboxItem
            key={choice}
            checked={props.selected.includes(choice)}
            title={choice}
            onCheckedChange={(next) =>
              props.onChange(
                next
                  ? [...props.selected, choice].slice(0, 20)
                  : props.selected.filter((value) => value !== choice),
              )
            }
          >
            <span className="truncate">{choice}</span>
          </MenuCheckboxItem>
        ))}
        {visible.length === 0 && stale.length === 0 && !props.loading ? (
          <MenuItem disabled>{gt`No choices found`}</MenuItem>
        ) : null}
      </MenuPrimitive.List>
    </>
  );
}

interface WorkItemFilterChoice {
  readonly value: string;
  readonly label: string;
}

function WorkItemFilterChoices(props: {
  label: string;
  value: WorkItemFilterChoice | undefined;
  choices: readonly WorkItemFilterChoice[];
  loading: boolean;
  onChange: (choice: string) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const visible = props.choices
    .filter((choice) => matchesIssueFilterQuery(query.trim().toLowerCase(), choice.label))
    .slice(0, VISIBLE_CHOICES);
  return (
    <>
      <MenuSearchInput
        autoFocus
        busy={props.loading}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder={gt`Search ${{ label: props.label }}`}
        aria-label={gt`Search ${{ label: props.label }}`}
      />
      <MenuRadioGroup value={props.value?.value ?? ""} onValueChange={props.onChange}>
        <MenuRadioItem value="">{gt`Any`}</MenuRadioItem>
        {props.value && !visible.some((choice) => choice.value === props.value?.value) && (
          <MenuRadioItem value={props.value.value}>{props.value.label}</MenuRadioItem>
        )}
        {visible.map((choice) => (
          <MenuRadioItem key={choice.value} value={choice.value} title={choice.label}>
            <span className="truncate">{choice.label}</span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      {visible.length === 0 && !props.loading && (
        <MenuItem disabled>{gt`No choices found`}</MenuItem>
      )}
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
  const visible = issueFilterAssigneeChoices(known.assignees, props.value, query);
  return (
    <>
      <MenuSearchInput
        autoFocus
        render={<MenuPrimitive.Input />}
        busy={known.isPending}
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
        {visible.length === 0 && !known.isPending && known.error !== null ? (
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
