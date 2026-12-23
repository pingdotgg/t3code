import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { Spinner } from "~/components/ui/spinner";
import type {
  EnvironmentId,
  ProjectId,
  PullRequestActor,
  PullRequestFilterOptionsInput,
  PullRequestInvolvement,
  PullRequestLabel,
  PullRequestListFilters,
  PullRequestListState,
  ScopedProjectRef,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  FolderIcon,
  ServerIcon,
  CircleSlashIcon,
  CircleXIcon,
  EyeOffIcon,
  FolderGit2Icon,
  LayersIcon,
  ChevronDownIcon,
  ListFilterIcon,
  SearchIcon,
  XIcon,
  TagIcon,
  UserRoundIcon,
  UsersRoundIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, plural, part, select as gtSelect } from "gt-react";
import { type ElementType, useRef, useState } from "react";

import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";
import { useDebouncedValue } from "~/state/queries";
import { type EnvironmentQueryTarget, usePullRequestFilterOptions } from "~/state/pullRequests";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Button } from "../ui/button";

import {
  Menu,
  MenuCheckboxItem,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSearchInput,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import {
  pullRequestAuthorChoices,
  selectedPullRequestAuthor,
  selectedPullRequestLabels,
  pullRequestLabelChoices,
  pullRequestLabelColor,
  rememberPullRequestAuthors,
  rememberPullRequestLabels,
  type PullRequestAuthorFacet,
  type PullRequestLabelFacet,
} from "./pullRequestList.logic";
import { m, type MessageResolver } from "~/i18n/messages";
import { resolveFilterOptions } from "./pullRequestListOptions";
import { PullRequestActorAvatar } from "./pullRequestPresentation";
import { PullRequestGlyph } from "./pullRequestIcons";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { Unresolved } from "~/i18n/messages";

export interface PullRequestFilterOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
  readonly Icon: ElementType<{ className?: string }>;
  readonly project?: ProjectFaviconProject;
  readonly unavailable?: string | undefined;
}

export function PullRequestFilterOptionIcon<Value extends string>({
  option,
}: {
  option: PullRequestFilterOption<Value>;
}) {
  return option.project ? (
    <ProjectFavicon project={option.project} className="size-3.5" />
  ) : (
    <option.Icon aria-hidden className="size-3.5" />
  );
}

export interface PullRequestExpectedHost {
  readonly host: string;
  readonly kind: SourceControlProviderKind;
}

export function pullRequestHostLabel(
  entries: ReadonlyArray<{ readonly host: string; readonly kind: SourceControlProviderKind }>,
  entry: { readonly host: string; readonly kind: SourceControlProviderKind },
): string {
  const sharing = entries.filter((candidate) => candidate.kind === entry.kind);
  return sharing.length > 1
    ? entry.host
    : getSourceControlPresentationForKind(entry.kind).providerName;
}

export function PullRequestSearchInput({
  value,
  busy,
  label,
  placeholder,
  onChange,
  onSubmit,
}: {
  value: string;
  busy?: boolean;
  label: string;
  placeholder: string;
  onChange: (value: string) => void;
  /** Returns true when it acted on the value instead of searching it, which empties the field. */
  onSubmit: (value: string) => boolean | void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const submit = (next: string) => {
    if (onSubmit(next) === true) setDraft("");
  };
  return (
    <InputGroup className="min-w-0 flex-1">
      <InputGroupAddon>
        {busy ? <Spinner aria-hidden /> : <SearchIcon aria-hidden />}
      </InputGroupAddon>
      {/* Native search inputs clear on Escape even during IME composition. */}
      <InputGroupInput
        ref={inputRef}
        type="text"
        role="searchbox"
        value={draft ?? value}
        onFocus={() => setDraft(value)}
        onBlur={() => setDraft(null)}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          onChange(event.currentTarget.value);
          if ((event.nativeEvent as InputEvent).inputType === "insertFromPaste") {
            submit(event.currentTarget.value);
          }
        }}
        onKeyDown={(event) => {
          const composing = event.nativeEvent.isComposing || event.keyCode === 229;
          if (event.key === "Enter" && !composing) submit(event.currentTarget.value);
          if (event.key !== "Escape" || event.defaultPrevented) return;
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          if (!composing && !event.currentTarget.value) return;
          // The pull requests page leaves on an Escape that reaches it.
          event.stopPropagation();
          if (composing) return;
          setDraft("");
          onChange("");
        }}
        placeholder={placeholder}
        aria-label={label}
      />
      {(draft ?? value).length > 0 ? (
        <InputGroupAddon align="inline-end">
          <Button
            size="icon-micro"
            variant="ghost"
            aria-label={gt`Clear pull request search`}
            onClick={() => {
              inputRef.current?.focus();
              setDraft("");
              onChange("");
              onSubmit("");
            }}
          >
            <XIcon aria-hidden />
          </Button>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
}

const ALL_PROJECTS_VALUE = "all";
const ALL_SERVERS_VALUE = "";
const UNFILTERED_VALUE = "all";
/** Project ids are unique only within an environment. */
export const pullRequestProjectKey = (project: {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
}) => JSON.stringify([project.environmentId, project.id]);

const DRAFT_OPTIONS = [
  {
    value: UNFILTERED_VALUE,
    label: msg({ context: "pull request filter" })`All`,
    Icon: LayersIcon,
  },
  { value: "only", label: msg("Drafts only"), Icon: PullRequestGlyph.draft },
  { value: "hide", label: msg("Hide drafts"), Icon: EyeOffIcon },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<string>>>;

const REVIEW_OPTIONS = [
  {
    value: UNFILTERED_VALUE,
    label: msg({ context: "pull request filter" })`All`,
    Icon: LayersIcon,
  },
  {
    value: "approved",
    label: msg({ context: "review decision" })`Approved`,
    Icon: CircleCheckIcon,
  },
  { value: "changes-requested", label: msg("Changes requested"), Icon: CircleXIcon },
  { value: "review-required", label: msg("Review required"), Icon: CircleDashedIcon },
  { value: "none", label: msg("No reviews"), Icon: CircleSlashIcon },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<string>>>;

const CHECKS_OPTIONS = [
  {
    value: UNFILTERED_VALUE,
    label: msg({ context: "pull request filter" })`All`,
    Icon: LayersIcon,
  },
  { value: "passing", label: msg({ context: "checks filter" })`Passing`, Icon: CircleCheckIcon },
  { value: "failing", label: msg({ context: "checks filter" })`Failing`, Icon: CircleXIcon },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<string>>>;

function PullRequestFilterRadioGroup<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: Value;
  options: ReadonlyArray<PullRequestFilterOption<Value>>;
  onChange: (value: Value) => void;
}) {
  const gt = useGT();
  return (
    <MenuRadioGroup
      value={value}
      onValueChange={(next) => {
        if (next !== value) onChange(next as Value);
      }}
    >
      <MenuGroupLabel>{label}</MenuGroupLabel>
      {options.map((option) => {
        const item = (
          <MenuRadioItem
            key={option.value}
            value={option.value}
            className={option.unavailable ? "data-disabled:pointer-events-auto" : undefined}
            disabled={option.unavailable !== undefined}
          >
            <span className="flex min-w-0 items-center gap-2">
              <PullRequestFilterOptionIcon option={option} />
              <span className="min-w-0 flex-1 truncate">{option.label}</span>
              {option.unavailable ? (
                <span className="shrink-0">{gt({ context: "filter option" })`Unavailable`}</span>
              ) : null}
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
        );
        if (!option.unavailable) return item;
        return (
          <SharedTooltipTrigger
            key={option.value}
            render={item}
            label={option.unavailable}
            disabled={false}
          />
        );
      })}
    </MenuRadioGroup>
  );
}

export function PullRequestFilterRadioSubmenu<Value extends string>({
  label,
  icon: Icon,
  value,
  options,
  onChange,
}: {
  label: string;
  /** The category's own glyph, so the menu reads the same whatever each filter is set to. */
  icon: ElementType<{ className?: string }>;
  value: Value;
  options: ReadonlyArray<PullRequestFilterOption<Value>>;
  onChange: (value: Value) => void;
}) {
  const current = options.find((option) => option.value === value) ?? options[0];
  if (!current) return null;
  return (
    <MenuSub>
      <MenuSubTrigger>
        <Icon aria-hidden className="size-3.5" />
        <span className="flex-1">{label}</span>
        <span className="min-w-0 max-w-32 truncate text-xs font-normal text-muted-foreground">
          {current.label}
        </span>
      </MenuSubTrigger>
      <MenuSubPopup>
        <PullRequestFilterRadioGroup
          label={label}
          value={value}
          options={options}
          onChange={onChange}
        />
      </MenuSubPopup>
    </MenuSub>
  );
}

/** The listing's own scope, which the pickers search the host within. */
export type PullRequestFilterOptionScope = EnvironmentQueryTarget<
  Omit<PullRequestFilterOptionsInput, "kind" | "query">
>;

const OPTION_SEARCH_DEBOUNCE_MS = 250;

function useHostedFilterOptions(
  scope: ReadonlyArray<PullRequestFilterOptionScope>,
  kind: PullRequestFilterOptionsInput["kind"],
  query: string,
) {
  const typed = query.trim().slice(0, 100);
  const sent = useDebouncedValue(typed, OPTION_SEARCH_DEBOUNCE_MS);
  const hosted = usePullRequestFilterOptions(
    scope.map(({ environmentId, input }) => ({
      environmentId,
      input: { ...input, kind, ...(sent ? { query: sent } : {}) },
    })),
  );
  // Until the search catches up with the typing, the host's answers are for older text.
  return sent === typed ? hosted : { labels: [], authors: [], error: null, isPending: true };
}

function PullRequestAuthorChoices({
  value,
  options,
  scope,
  onChange,
}: {
  value: string | undefined;
  options: ReadonlyArray<PullRequestAuthorFacet>;
  scope: ReadonlyArray<PullRequestFilterOptionScope>;
  onChange: (author: string | undefined) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const hosted = useHostedFilterOptions(scope, "authors", query);
  const [seen, setSeen] = useState<ReadonlyArray<PullRequestActor>>([]);
  const remembered = rememberPullRequestAuthors(seen, hosted.authors);
  if (remembered !== seen) setSeen(remembered);
  const login = value?.toLowerCase() ?? "";
  const selected = selectedPullRequestAuthor(options, remembered, value);
  const visible = [
    ...(selected ? [selected] : []),
    ...pullRequestAuthorChoices(options, hosted.authors, query).filter(
      (option) => option.actor.login.toLowerCase() !== login,
    ),
  ].slice(0, 30);
  const select = (next: string) => next.toLowerCase() !== login && onChange(next || undefined);
  return (
    <>
      <MenuSearchInput
        autoFocus
        render={<MenuPrimitive.Input />}
        busy={hosted.isPending}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder={gt`Search authors`}
        aria-label={gt`Search authors`}
      />
      <MenuPrimitive.List>
        <MenuRadioGroup value={selected?.actor.login ?? value ?? ""} onValueChange={select}>
          <MenuRadioItem value="">
            <span className="flex min-w-0 items-center gap-2">
              <UsersRoundIcon aria-hidden className="size-3.5" />
              <T>Anyone</T>
            </span>
          </MenuRadioItem>
          {visible.map((option) => (
            <MenuRadioItem key={option.actor.login.toLowerCase()} value={option.actor.login}>
              <span className="flex min-w-0 items-center gap-2">
                <PullRequestActorAvatar actor={option.actor} />
                <span className="min-w-0 flex-1 truncate">{option.actor.login}</span>
                {option.mergedCount > 0 ? (
                  <span className="shrink-0 text-meta text-muted-foreground tabular-nums">
                    {gt`${plural(
                      { count: option.mergedCount },
                      {
                        one: part`${{ count: option.mergedCount }} merge loaded`,
                        other: part`${{ count: option.mergedCount }} merges loaded`,
                      },
                    )}`}
                  </span>
                ) : null}
              </span>
            </MenuRadioItem>
          ))}
          {visible.length === 0 && !hosted.isPending ? (
            <MenuItem disabled>
              {hosted.error === null
                ? gt`No authors found`
                : gt`Couldn't search authors on the host`}
            </MenuItem>
          ) : null}
        </MenuRadioGroup>
      </MenuPrimitive.List>
    </>
  );
}

function PullRequestAuthorFilter({
  value,
  options,
  scope,
  onChange,
}: {
  value: string | undefined;
  options: ReadonlyArray<PullRequestAuthorFacet>;
  scope: ReadonlyArray<PullRequestFilterOptionScope>;
  onChange: (author: string | undefined) => void;
}) {
  const gt = useGT();
  return (
    <MenuPrimitive.FilterProvider filter={null}>
      <MenuSub>
        <MenuSubTrigger>
          <UserRoundIcon aria-hidden className="size-3.5" />
          <span className="flex-1">
            <T>Author</T>
          </span>
          <span className="min-w-0 max-w-32 truncate text-xs font-normal text-muted-foreground">
            {value ?? gt`Anyone`}
          </span>
        </MenuSubTrigger>
        <MenuSubPopup className="w-65">
          <PullRequestAuthorChoices
            value={value}
            options={options}
            scope={scope}
            onChange={onChange}
          />
        </MenuSubPopup>
      </MenuSub>
    </MenuPrimitive.FilterProvider>
  );
}

function PullRequestLabelChoices({
  value,
  options,
  scope,
  onChange,
}: {
  value: ReadonlyArray<string>;
  options: ReadonlyArray<PullRequestLabelFacet>;
  scope: ReadonlyArray<PullRequestFilterOptionScope>;
  onChange: (labels: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const hosted = useHostedFilterOptions(scope, "labels", query);
  const [seen, setSeen] = useState<ReadonlyArray<PullRequestLabel>>([]);
  const remembered = rememberPullRequestLabels(seen, hosted.labels);
  if (remembered !== seen) setSeen(remembered);
  const selected = new Set(value.map((name) => name.toLowerCase()));
  const choices = pullRequestLabelChoices(options, hosted.labels, query);
  const visible = [
    ...selectedPullRequestLabels(options, remembered, value).filter(
      (label) => !choices.some((option) => option.name.toLowerCase() === label.name.toLowerCase()),
    ),
    ...choices,
  ];
  return (
    <>
      <MenuSearchInput
        autoFocus
        render={<MenuPrimitive.Input />}
        busy={hosted.isPending}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder={gt`Search labels`}
        aria-label={gt`Search labels`}
      />
      <MenuPrimitive.List>
        {visible.length === 0 && !hosted.isPending ? (
          <MenuItem disabled>
            {hosted.error === null ? gt`No labels found` : gt`Couldn't search labels on the host`}
          </MenuItem>
        ) : null}
        {visible.map((option) => {
          const key = option.name.toLowerCase();
          const dot = pullRequestLabelColor(option.color);
          return (
            <MenuCheckboxItem
              key={key}
              checked={selected.has(key)}
              onCheckedChange={(next) =>
                onChange(
                  next
                    ? [...value, option.name]
                    : value.filter((name) => name.toLowerCase() !== option.name.toLowerCase()),
                )
              }
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-full bg-muted-foreground"
                  {...(dot ? { style: { backgroundColor: dot } } : {})}
                />
                <span className="min-w-0 flex-1 truncate">{option.name}</span>
                {option.count > 0 ? (
                  <span className="shrink-0 text-meta text-muted-foreground tabular-nums">
                    {option.count}
                  </span>
                ) : null}
              </span>
            </MenuCheckboxItem>
          );
        })}
      </MenuPrimitive.List>
    </>
  );
}

function PullRequestLabelFilter({
  value,
  options,
  scope,
  onChange,
}: {
  value: ReadonlyArray<string>;
  options: ReadonlyArray<PullRequestLabelFacet>;
  scope: ReadonlyArray<PullRequestFilterOptionScope>;
  onChange: (labels: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  return (
    <MenuPrimitive.FilterProvider filter={null}>
      <MenuSub>
        <MenuSubTrigger>
          <TagIcon aria-hidden className="size-3.5" />
          <span className="flex-1">
            <T>Labels</T>
          </span>
          <span className="text-xs font-normal text-muted-foreground">
            {value.length === 0
              ? gt({ context: "no label filter" })`Any`
              : gt`${plural(
                  { count: value.length },
                  {
                    one: part`${{ count: value.length }} selected`,
                    other: part`${{ count: value.length }} selected`,
                  },
                )}`}
          </span>
        </MenuSubTrigger>
        <MenuSubPopup>
          <PullRequestLabelChoices
            value={value}
            options={options}
            scope={scope}
            onChange={onChange}
          />
        </MenuSubPopup>
      </MenuSub>
    </MenuPrimitive.FilterProvider>
  );
}

export function PullRequestFiltersMenu({
  state,
  stateOptions,
  onState,
  onOpenChange,
  involvement,
  involvementOptions,
  onInvolvement,
  filters,
  onFilters,
  authorOptions = [],
  labelOptions = [],
  optionScope,
  server,
  serverOptions,
  onServer,
  projects,
  projectId,
  projectEnvironmentId,
  unavailable,
  onProject,
}: {
  state: PullRequestListState;
  stateOptions: ReadonlyArray<PullRequestFilterOption<PullRequestListState>>;
  onState: (state: PullRequestListState) => void;
  onOpenChange?: (open: boolean) => void;
  involvement: PullRequestInvolvement;
  involvementOptions: ReadonlyArray<PullRequestFilterOption<PullRequestInvolvement>>;
  onInvolvement: (involvement: PullRequestInvolvement) => void;
  filters: PullRequestListFilters;
  onFilters: (filters: PullRequestListFilters) => void;
  authorOptions?: ReadonlyArray<PullRequestAuthorFacet>;
  labelOptions?: ReadonlyArray<PullRequestLabelFacet>;
  optionScope: ReadonlyArray<PullRequestFilterOptionScope>;
  server: EnvironmentId | undefined;
  serverOptions: ReadonlyArray<PullRequestFilterOption<string>>;
  onServer: (server: EnvironmentId | undefined) => void;
  projects: ReadonlyArray<
    ProjectFaviconProject & {
      readonly id: ProjectId;
      readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
    }
  >;
  projectId: ProjectId | undefined;
  projectEnvironmentId: EnvironmentId | undefined;
  unavailable: ReadonlyMap<string, string>;
  onProject: (projectId: ProjectId | undefined, environmentId: EnvironmentId | undefined) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const selectedLabels = (filters.labels ?? []).flatMap((group) => group);
  const showsServerFilter = serverOptions.length > 2;
  const filterCount = [
    state !== "open",
    involvement !== "all",
    showsServerFilter && server,
    projectId,
    filters.draft,
    filters.review,
    filters.checks,
    filters.author,
    ...selectedLabels,
  ].filter(Boolean).length;
  const updateFilters = (next: Partial<PullRequestListFilters>) =>
    onFilters(
      Object.fromEntries(
        Object.entries({ ...filters, ...next }).filter(([, value]) => value !== undefined),
      ) as PullRequestListFilters,
    );
  const updateFilter = (key: keyof PullRequestListFilters, value: string) =>
    updateFilters({
      [key]: value === UNFILTERED_VALUE ? undefined : value,
    } as Partial<PullRequestListFilters>);
  const projectValue =
    projectId === undefined || projectEnvironmentId === undefined
      ? ALL_PROJECTS_VALUE
      : pullRequestProjectKey({ id: projectId, environmentId: projectEnvironmentId });
  const unavailableReason = (project: (typeof projects)[number]) =>
    project.memberProjectRefs.every((ref) =>
      unavailable.has(
        pullRequestProjectKey({ id: ref.projectId, environmentId: ref.environmentId }),
      ),
    )
      ? unavailable.get(pullRequestProjectKey(project))
      : undefined;
  const projectOptions: ReadonlyArray<PullRequestFilterOption<string>> = [
    { value: ALL_PROJECTS_VALUE, label: gt`All projects`, Icon: LayersIcon },
    ...projects
      .toSorted(
        (left, right) =>
          Number(unavailableReason(left) !== undefined) -
          Number(unavailableReason(right) !== undefined),
      )
      .map((project) => ({
        value: pullRequestProjectKey(project),
        label: project.title,
        Icon: FolderGit2Icon,
        project,
        ...(unavailableReason(project) !== undefined
          ? { unavailable: unavailableReason(project) }
          : {}),
      })),
  ];
  return (
    <Menu onOpenChange={onOpenChange}>
      <MenuTrigger
        aria-label={
          filterCount > 0
            ? gt`${plural(
                { count: filterCount },
                {
                  one: part`Filters, ${{ count: filterCount }} active`,
                  other: part`Filters, ${{ count: filterCount }} active`,
                },
              )}`
            : gt`Filters`
        }
        render={<Button variant="secondary" />}
      >
        <ListFilterIcon aria-hidden className="size-4" />
        <T>Filters</T>
        {filterCount > 0 ? (
          <span className="rounded-full surface-selected-soft px-1.5 text-xs text-muted-foreground tabular-nums">
            {filterCount}
          </span>
        ) : null}
        <ChevronDownIcon aria-hidden className="size-3 text-dim-foreground" />
      </MenuTrigger>
      <MenuPopup align="end" side="bottom" className="w-62">
        <PullRequestFilterRadioSubmenu
          label={gt({ context: "pull request filter" })`State`}
          icon={PullRequestGlyph.pullRequest}
          value={state}
          options={stateOptions}
          onChange={onState}
        />
        <PullRequestFilterRadioSubmenu
          label={gt`Involvement`}
          icon={UsersRoundIcon}
          value={involvement}
          options={involvementOptions}
          onChange={onInvolvement}
        />
        <MenuSeparator />
        <PullRequestAuthorFilter
          value={filters.author}
          options={authorOptions}
          scope={optionScope}
          onChange={(author) => updateFilters({ author })}
        />
        <PullRequestLabelFilter
          value={selectedLabels}
          options={labelOptions}
          scope={optionScope}
          onChange={(labels) =>
            updateFilters({
              labels: labels.length === 0 ? undefined : labels.slice(0, 10).map((label) => [label]),
            })
          }
        />
        <PullRequestFilterRadioSubmenu
          label={gt({ context: "pull request filter" })`Draft`}
          icon={PullRequestGlyph.draft}
          value={filters.draft ?? UNFILTERED_VALUE}
          options={resolveFilterOptions(DRAFT_OPTIONS, resolve)}
          onChange={(draft) => updateFilter("draft", draft)}
        />
        <PullRequestFilterRadioSubmenu
          label={gt({ context: "pull request filter" })`Review`}
          icon={CircleCheckIcon}
          value={filters.review ?? UNFILTERED_VALUE}
          options={resolveFilterOptions(REVIEW_OPTIONS, resolve)}
          onChange={(review) => updateFilter("review", review)}
        />
        <PullRequestFilterRadioSubmenu
          label={gt({ context: "pull request filter" })`Checks`}
          icon={CircleDotIcon}
          value={filters.checks ?? UNFILTERED_VALUE}
          options={resolveFilterOptions(CHECKS_OPTIONS, resolve)}
          onChange={(checks) => updateFilter("checks", checks)}
        />
        {showsServerFilter ? (
          <>
            <MenuSeparator />
            <PullRequestFilterRadioSubmenu
              label={gt({ context: "pull request filter" })`Server`}
              icon={ServerIcon}
              value={server ?? ALL_SERVERS_VALUE}
              options={serverOptions}
              onChange={(next) =>
                onServer(next === ALL_SERVERS_VALUE ? undefined : (next as EnvironmentId))
              }
            />
          </>
        ) : null}
        <MenuSeparator />
        <PullRequestFilterRadioSubmenu
          label={gt({ context: "pull request filter" })`Project`}
          icon={FolderIcon}
          value={projectValue}
          options={projectOptions}
          onChange={(next) => {
            const project = projects.find((candidate) => pullRequestProjectKey(candidate) === next);
            if (project) onProject(project.id, project.environmentId);
            else if (projectId !== undefined) onProject(undefined, undefined);
          }}
        />
      </MenuPopup>
    </Menu>
  );
}

const REVIEW_CLAUSES = {
  approved: msg("Review is approved."),
  "changes-requested": msg("Changes are requested."),
  "review-required": msg("Review is required."),
  none: msg("There are no reviews."),
} as const satisfies Record<NonNullable<PullRequestListFilters["review"]>, string>;

/**
 * The active narrowings, one sentence each, for the empty list: "Author is theo. Checks are
 * failing." Null when nothing narrows the list.
 */
export function describePullRequestListFilters(
  {
    state,
    involvement,
    filters,
    hostLabel,
    serverLabel,
    projectLabel,
  }: {
    state: PullRequestListState;
    involvement: PullRequestInvolvement;
    filters: PullRequestListFilters;
    hostLabel?: string | undefined;
    serverLabel?: string | undefined;
    projectLabel?: string | undefined;
  },
  resolve: MessageResolver = m,
): string | null {
  const labels = (filters.labels ?? []).flat();
  const clauses = [
    state === "open"
      ? null
      : state === "all"
        ? resolve(msg("Any state is shown."))
        : resolve(
            msg`${gtSelect(
              { state },
              {
                closed: "State is closed.",
                other: "State is merged.",
              },
            )}`,
          ),
    involvement === "authored"
      ? resolve(msg("Only yours are shown."))
      : involvement === "reviewing"
        ? resolve(msg("Review is requested from you."))
        : null,
    filters.author ? resolve(msg`Author is ${{ author: filters.author }}.`) : null,
    labels.length === 0
      ? null
      : resolve(
          msg`${plural(
            { count: labels.length },
            {
              one: part`Label is ${{ labels: labels.join(", ") }}.`,
              other: part`Labels are ${{ labels: labels.join(", ") }}.`,
            },
          )}`,
        ),
    filters.draft === "only"
      ? resolve(msg("Only drafts are shown."))
      : filters.draft === "hide"
        ? resolve(msg("Drafts are hidden."))
        : null,
    filters.review ? resolve(REVIEW_CLAUSES[filters.review]) : null,
    filters.checks
      ? resolve(
          msg`${gtSelect(
            { checks: filters.checks },
            {
              passing: "Checks are passing.",
              other: "Checks are failing.",
            },
          )}`,
        )
      : null,
    hostLabel ? resolve(msg`Host is ${{ host: hostLabel }}.`) : null,
    serverLabel ? resolve(msg`Server is ${{ server: serverLabel }}.`) : null,
    projectLabel ? resolve(msg`Project is ${{ project: projectLabel }}.`) : null,
  ].filter((clause) => clause !== null);
  return clauses.length === 0 ? null : clauses.join(" ");
}
