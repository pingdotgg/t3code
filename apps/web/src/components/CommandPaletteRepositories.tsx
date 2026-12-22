import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  filterRepositories,
  newRepositoryName,
  typedRepository,
} from "@t3tools/client-runtime/operations/repositories";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  SOURCE_CONTROL_REPOSITORY_LIST_LIMIT,
  SourceControlProviderKind,
  type EnvironmentId,
  type ScopedProjectRef,
  type SourceControlListedRepository,
  type SourceControlRepositoryVisibility,
} from "@t3tools/contracts";
import {
  ArrowLeftIcon,
  BookMarkedIcon,
  Building2Icon,
  CheckIcon,
  GlobeIcon,
  LinkIcon,
  LockIcon,
  PlusIcon,
  RotateCwIcon,
  SettingsIcon,
  UserIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { T, useGT, useMessages } from "gt-react";

import { type RepositoryProjectResult, useRepositoryProject } from "../hooks/useRepositoryProject";
import { useProjects } from "../state/entities";
import { useDebouncedValue } from "../state/queries";
import { useEnvironmentQuery } from "../state/query";
import { primaryServerKeybindingsAtom } from "../state/server";
import { sourceControlEnvironment } from "../state/sourceControl";
import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
} from "./CommandPalette.logic";
import { CommandPaletteSubmitButton } from "./CommandPaletteAddProject";
import { CommandPaletteContent } from "./CommandPaletteContent";
import { CommandPaletteResults } from "./CommandPaletteResults";
import { textDirection } from "~/textDirection";
import { Badge } from "./ui/badge";
import { PickerRowContent } from "./ui/picker-row-content";
import { Spinner } from "./ui/spinner";

const GITHUB = SourceControlProviderKind.make("github");
const RETRY_VALUE = "repositories:retry";

interface RepositoriesProps {
  readonly environmentId: EnvironmentId;
  readonly onBack: () => void;
  readonly onOpenSourceControlSettings: () => void;
}

/** Runs `add` and opens a new thread in the project it returns. */
type OpenWhenAdded = (add: () => Promise<ScopedProjectRef | null>) => Promise<void>;

function BackAddon(props: { readonly onBack: () => void }) {
  const gt = useGT();
  return (
    <button
      type="button"
      className="flex cursor-pointer items-center"
      aria-label={gt`Back`}
      onClick={props.onBack}
    >
      <ArrowLeftIcon />
    </button>
  );
}

function isComposing(event: KeyboardEvent<HTMLInputElement>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function preventRowPress(event: KeyboardEvent<HTMLInputElement>): void {
  (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
}

function Notice(props: { readonly role: "alert" | "status"; readonly children: ReactNode }) {
  return (
    <div
      role={props.role}
      className={
        props.role === "alert"
          ? "px-4 pt-3 pb-1 text-sm text-destructive-foreground"
          : "flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground"
      }
    >
      {props.children}
    </div>
  );
}

function useProjectByRepository(environmentId: EnvironmentId) {
  const byKey = new Map(
    useProjects().flatMap((project) =>
      project.environmentId === environmentId && project.repositoryIdentity
        ? [[project.repositoryIdentity.canonicalKey.toLowerCase(), project] as const]
        : [],
    ),
  );
  return (nameWithOwner: string) => byKey.get(`github.com/${nameWithOwner.toLowerCase()}`);
}

/** The signed-in account's repositories, newest first, or any other by name or URL. */
export function ChooseRepository(
  props: RepositoriesProps & {
    readonly query: string;
    readonly onQueryChange: (query: string) => void;
    /** Absent where a new project starts as a folder instead. */
    readonly onCreate?: (name: string) => void;
    /** For one that is already a project here. Absent where it can be cloned to a second folder. */
    readonly onOpenProject?: (projectRef: ScopedProjectRef) => Promise<void>;
    /** Both return what went wrong, to show under the field. */
    readonly onChoose: (repository: SourceControlListedRepository) => Promise<string | null>;
    readonly onChooseTyped: (typed: string) => Promise<string | null>;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, onCreate, query } = props;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = useEnvironmentQuery(
    sourceControlEnvironment.repositories({ environmentId, input: { provider: GITHUB } }),
  );
  const discovery = useEnvironmentQuery(
    sourceControlEnvironment.discovery({ environmentId, input: {} }),
  );
  const signedOut =
    discovery.data?.sourceControlProviders.find((provider) => provider.kind === GITHUB)?.auth
      .status === "unauthenticated";
  const typedQuery = query.trim();
  const typed = typedRepository(typedQuery);
  const listed = list.data?.repositories ?? [];
  // The first page has every repository of most accounts; only longer lists need GitHub to look.
  const searchQuery = useDebouncedValue(typed === null ? typedQuery : "", 250);
  const searches =
    listed.length >= SOURCE_CONTROL_REPOSITORY_LIST_LIMIT &&
    typedQuery.length > 1 &&
    typed === null;
  const found = useEnvironmentQuery(
    searches && searchQuery.length > 1
      ? sourceControlEnvironment.repositories({
          environmentId,
          input: { provider: GITHUB, query: searchQuery },
        })
      : null,
  );
  const isSearching = searches && (found.isPending || searchQuery !== typedQuery);
  const listedNames = new Set(listed.map((repository) => repository.nameWithOwner));
  const matches = filterRepositories(
    [
      ...listed,
      ...(searches ? (found.data?.repositories ?? []) : []).filter(
        (repository) => !listedNames.has(repository.nameWithOwner),
      ),
    ],
    typedQuery,
  );
  const projectByRepository = useProjectByRepository(environmentId);

  const press = async (value: string, run: () => Promise<string | null>) => {
    if (pending !== null) return;
    setPending(value);
    setError(null);
    const message = await run();
    setPending(null);
    setError(message);
  };

  const repositoryItems = matches.map((repository): CommandPaletteActionItem => {
    const { nameWithOwner } = repository;
    const project = projectByRepository(nameWithOwner);
    const value = `repository:${nameWithOwner}`;
    return {
      kind: "action",
      value,
      searchTerms: [],
      title: nameWithOwner,
      ...(repository.description
        ? {
            description: (
              <span className="line-clamp-1" dir={textDirection(repository.description)}>
                {repository.description}
              </span>
            ),
            descriptionBelow: true,
          }
        : {}),
      icon: <BookMarkedIcon className={ITEM_ICON_CLASS} />,
      titleTrailingContent: (
        <span className="ms-auto flex shrink-0 items-center gap-1.5">
          {project ? (
            <Badge variant="secondary" size="sm">
              <T context="repository already added as a project">Added</T>
            </Badge>
          ) : null}
          {repository.isPrivate ? (
            <Badge variant="outline" size="sm">
              <T context="repository visibility">Private</T>
            </Badge>
          ) : null}
        </span>
      ),
      ...(repository.updatedAt
        ? { timestamp: formatRelativeTimeLabel(repository.updatedAt, m) }
        : {}),
      keepOpen: true,
      run: () =>
        press(value, async () => {
          if (!project || !props.onOpenProject) return await props.onChoose(repository);
          await props.onOpenProject(scopeProjectRef(environmentId, project.id));
          return null;
        }),
    };
  });

  const typedLabel =
    typed === null ? null : typed.kind === "github" ? typed.nameWithOwner : typed.label;
  const typedIsListed =
    typed?.kind === "github" &&
    matches.some(
      (repository) => repository.nameWithOwner.toLowerCase() === typed.nameWithOwner.toLowerCase(),
    );
  const typedItems: CommandPaletteActionItem[] =
    typedLabel === null || typedIsListed
      ? []
      : [
          {
            kind: "action",
            value: "repository:typed",
            searchTerms: [],
            title: gt`Add ${{ repository: typedLabel }}`,
            icon: <LinkIcon className={ITEM_ICON_CLASS} />,
            keepOpen: true,
            run: () => press("repository:typed", () => props.onChooseTyped(typedQuery)),
          },
        ];
  const createName = typed === null ? newRepositoryName(typedQuery) : "";
  const createItems: CommandPaletteActionItem[] =
    onCreate === undefined || typed !== null || signedOut
      ? []
      : [
          {
            kind: "action",
            value: "repository:create",
            searchTerms: [],
            title: createName
              ? gt`Create a new repository named ${{ name: createName }}`
              : gt`Create a new repository`,
            icon: <PlusIcon className={ITEM_ICON_CLASS} />,
            keepOpen: true,
            run: async () => onCreate(typedQuery),
          },
        ];
  const problemItems: CommandPaletteActionItem[] = signedOut
    ? [
        {
          kind: "action",
          value: "repositories:sign-in",
          searchTerms: [],
          title: gt`Sign in to GitHub`,
          description: gt`See your repositories here`,
          descriptionBelow: true,
          icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
          keepOpen: true,
          run: async () => props.onOpenSourceControlSettings(),
        },
      ]
    : list.error !== null && !list.isPending
      ? [
          {
            kind: "action",
            value: RETRY_VALUE,
            searchTerms: [],
            title: gt`Try again`,
            description: gt`Your repositories did not load`,
            descriptionBelow: true,
            icon: <RotateCwIcon className={ITEM_ICON_CLASS} />,
            keepOpen: true,
            run: async () => list.refresh(),
          },
        ]
      : [];
  const isLoading = !signedOut && list.data === null && list.isPending;
  const repositoriesGroup: CommandPaletteGroup[] =
    repositoryItems.length > 0
      ? [
          {
            value: "repositories",
            label: typedQuery ? gt`Repositories` : gt`Your GitHub repositories`,
            items: repositoryItems,
          },
        ]
      : [];
  const actionItems = [...typedItems, ...problemItems, ...createItems];
  const actionsGroup: CommandPaletteGroup[] =
    actionItems.length > 0 ? [{ value: "repository-actions", label: "", items: actionItems }] : [];
  // A typed name most likely means one of the matches; with nothing typed, both choices show.
  const groups =
    typedQuery && typedItems.length === 0
      ? [...repositoriesGroup, ...actionsGroup]
      : [...actionsGroup, ...repositoriesGroup];
  const values = groups.flatMap((group) => group.items.map((item) => item.value));
  const active = highlighted !== null && values.includes(highlighted) ? highlighted : values[0];

  return (
    <CommandPaletteContent
      aria-label={gt`Choose a GitHub repository`}
      autoHighlight="always"
      escapeLabel={gt`Back`}
      footerActionLabel={gt`Select`}
      footerTrailing={
        isSearching ? (
          <span className="flex items-center gap-1.5 text-xs">
            <Spinner size="xs" tone="muted" />
            <T>Searching GitHub…</T>
          </span>
        ) : null
      }
      inputProps={{
        placeholder: gt`Find a repository, or paste a URL`,
        startAddon: <BackAddon onBack={props.onBack} />,
        onKeyDown: (event) => {
          if (isComposing(event)) {
            if (event.key === "Enter") preventRowPress(event);
            return;
          }
          if (event.key === "Backspace" && query === "" && !event.repeat) {
            event.preventDefault();
            props.onBack();
          }
        },
      }}
      items={values}
      mode="none"
      onItemHighlighted={(value) => setHighlighted(typeof value === "string" ? value : null)}
      onValueChange={(value, { reason }) => {
        if (reason === "item-press") return;
        setHighlighted(null);
        setError(null);
        props.onQueryChange(value);
      }}
      showBackHint
      testId="command-palette-repositories"
      value={query}
    >
      {error !== null ? <Notice role="alert">{error}</Notice> : null}
      <div className="flex min-h-0 flex-1 flex-col">
        <CommandPaletteResults
          groups={groups}
          highlightedItemValue={active ?? null}
          isActionsOnly={false}
          keybindings={keybindings}
          onExecuteItem={(item) => {
            if (item.kind === "action") void item.run();
          }}
          pendingItemValue={pending}
          emptyStateMessage={gt`No repository matches. Paste its URL, or type owner/repository.`}
        />
        {isLoading ? (
          <Notice role="status">
            <Spinner size="sm" tone="muted" />
            <T>Loading your GitHub repositories…</T>
          </Notice>
        ) : signedOut || list.data === null || matches.length > 0 || isSearching ? null : (
          <Notice role="status">
            {typedQuery === "" ? (
              <T>You have no GitHub repositories yet.</T>
            ) : typed === null ? (
              <T>None of your repositories match. Paste a URL to use any other.</T>
            ) : null}
          </Notice>
        )}
      </div>
    </CommandPaletteContent>
  );
}

function CreateRepository(
  props: RepositoriesProps & {
    readonly name: string;
    readonly onNameChange: (name: string) => void;
    readonly create: (input: {
      readonly title: string;
      readonly nameWithOwner: string;
      readonly visibility: SourceControlRepositoryVisibility;
    }) => Promise<RepositoryProjectResult>;
    readonly onChooseExisting: () => void;
    readonly onOpenTaken: (nameWithOwner: string) => Promise<string | null>;
  },
) {
  const gt = useGT();
  const { environmentId, name } = props;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const list = useEnvironmentQuery(
    sourceControlEnvironment.repositories({ environmentId, input: { provider: GITHUB } }),
  );
  const [visibility, setVisibility] = useState<SourceControlRepositoryVisibility>("private");
  const [chosenOwner, setChosenOwner] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refusedName, setRefusedName] = useState<string | null>(null);
  // State lags a render behind, so a repeated Enter could start a second create.
  const creating = useRef(false);

  const owners = list.data?.owners ?? [];
  const owner = owners.find((candidate) => candidate.login === chosenOwner) ?? owners[0] ?? null;
  const repositoryName = newRepositoryName(name);
  const nameWithOwner = owner === null ? repositoryName : `${owner.login}/${repositoryName}`;
  const checkedName = useDebouncedValue(nameWithOwner, 300);
  const isListed =
    list.data?.repositories.some(
      (repository) => repository.nameWithOwner.toLowerCase() === nameWithOwner.toLowerCase(),
    ) ?? false;
  const existing = useEnvironmentQuery(
    owner !== null && repositoryName !== "" && !isListed && checkedName === nameWithOwner
      ? sourceControlEnvironment.repository({
          environmentId,
          input: { provider: GITHUB, repository: checkedName },
        })
      : null,
  );
  const isTaken =
    repositoryName !== "" &&
    !isCreating &&
    (isListed || refusedName === nameWithOwner || existing.isSuccess);
  const canCreate = repositoryName !== "" && !isTaken && !isCreating;

  const submit = async () => {
    if (!canCreate || creating.current) return;
    creating.current = true;
    setIsCreating(true);
    setError(null);
    const result = await props.create({ title: name.trim(), nameWithOwner, visibility });
    creating.current = false;
    setIsCreating(false);
    if (result.kind === "taken") setRefusedName(nameWithOwner);
    if (result.kind === "failed") setError(result.message);
  };

  const option = (input: {
    readonly value: string;
    readonly title: string;
    readonly description?: string;
    readonly icon: ReactNode;
    readonly checked: boolean;
    readonly select: () => void;
  }): CommandPaletteActionItem => ({
    kind: "action",
    value: input.value,
    searchTerms: [],
    title: input.title,
    ...(input.description === undefined ? {} : { description: input.description }),
    icon: input.icon,
    checked: input.checked,
    ...(input.checked
      ? { titleTrailingContent: <CheckIcon aria-hidden className="ms-auto size-4 shrink-0" /> }
      : {}),
    keepOpen: true,
    run: async () => input.select(),
  });
  const groups: CommandPaletteGroup[] = [
    ...(isTaken
      ? [
          {
            value: "taken",
            label: "",
            items: [
              {
                kind: "action" as const,
                value: "taken:open",
                searchTerms: [],
                title: gt`Use the existing ${{ repository: nameWithOwner }}`,
                icon: <BookMarkedIcon className={ITEM_ICON_CLASS} />,
                keepOpen: true,
                run: async () => {
                  setPending("taken:open");
                  setError(await props.onOpenTaken(nameWithOwner));
                  setPending(null);
                },
              },
            ],
          },
        ]
      : []),
    {
      value: "visibility",
      label: gt`Who can see it`,
      items: [
        option({
          value: "visibility:private",
          title: gt({ context: "repository visibility" })`Private`,
          description: gt({ context: "who can see a private repository" })`Invite only`,
          icon: <LockIcon className={ITEM_ICON_CLASS} />,
          checked: visibility === "private",
          select: () => setVisibility("private"),
        }),
        option({
          value: "visibility:public",
          title: gt({ context: "repository visibility" })`Public`,
          description: gt({ context: "who can see a public repository" })`Everyone`,
          icon: <GlobeIcon className={ITEM_ICON_CLASS} />,
          checked: visibility === "public",
          select: () => setVisibility("public"),
        }),
      ],
    },
    ...(owners.length > 1
      ? [
          {
            value: "owners",
            label: gt({ context: "GitHub account that owns a repository" })`Owner`,
            items: owners.map((candidate) =>
              option({
                value: `owner:${candidate.login}`,
                title: candidate.login,
                description: candidate.kind === "user" ? gt`Your account` : gt`Organization`,
                icon:
                  candidate.kind === "user" ? (
                    <UserIcon className={ITEM_ICON_CLASS} />
                  ) : (
                    <Building2Icon className={ITEM_ICON_CLASS} />
                  ),
                checked: candidate === owner,
                select: () => setChosenOwner(candidate.login),
              }),
            ),
          },
        ]
      : []),
    {
      value: "existing",
      label: "",
      items: [
        {
          kind: "action",
          value: "existing:choose",
          searchTerms: [],
          title: gt`Choose an existing repository`,
          icon: <BookMarkedIcon className={ITEM_ICON_CLASS} />,
          keepOpen: true,
          run: async () => props.onChooseExisting(),
        },
      ],
    },
  ];
  const items = groups.flatMap((group) => group.items);
  const highlightedItem = items.find((item) => item.value === highlighted);
  // Enter creates, also right after choosing an option with it; only another choice comes first.
  const enterSelects =
    highlightedItem !== undefined &&
    !(highlightedItem.kind === "action" && highlightedItem.checked === true);

  return (
    <CommandPaletteContent
      aria-label={gt`Create a new repository`}
      autoHighlight={false}
      escapeLabel={gt`Back`}
      footerActionLabel={enterSelects ? gt`Select` : gt`Create`}
      inputAccessory={
        <CommandPaletteSubmitButton
          id="create-repository-submit"
          label={isCreating ? gt`Creating…` : gt`Create`}
          shortcutLabel="Enter"
          ariaLabel={gt`Create repository`}
          tooltip={gt`Create repository`}
          disabled={!canCreate}
          onSubmit={() => void submit()}
        />
      }
      inputProps={{
        className: "*:data-[slot=autocomplete-input]:pr-32!",
        placeholder: gt`Repository name`,
        readOnly: isCreating,
        "aria-invalid": isTaken || undefined,
        "aria-describedby": "create-repository-summary",
        startAddon: <BackAddon onBack={props.onBack} />,
        onKeyDown: (event) => {
          if (isComposing(event)) {
            if (event.key === "Enter") preventRowPress(event);
            return;
          }
          if (event.key === "Enter" && !enterSelects) {
            preventRowPress(event);
            event.preventDefault();
            void submit();
          } else if (event.key === "Backspace" && name === "" && !event.repeat) {
            event.preventDefault();
            props.onBack();
          }
        },
      }}
      items={items.map((item) => item.value)}
      mode="none"
      onItemHighlighted={(value, { reason }) => {
        // Enter follows the keyboard; a pointer resting on a row must not take it over.
        setHighlighted(reason === "keyboard" && typeof value === "string" ? value : null);
      }}
      onValueChange={(value, { reason }) => {
        if (reason === "item-press") return;
        setHighlighted(null);
        setError(null);
        props.onNameChange(value);
      }}
      showBackHint
      testId="command-palette-create-repository"
      value={name}
    >
      <div id="create-repository-summary">
        {error !== null ? <Notice role="alert">{error}</Notice> : null}
        {isTaken ? (
          <Notice role="alert">
            {gt`${{ repository: nameWithOwner }} already exists on GitHub. Pick another name.`}
          </Notice>
        ) : (
          <div className="p-2 pb-0">
            <div className="flex min-h-8 items-center rounded-sm px-2 py-1.5">
              <PickerRowContent
                variant="palette"
                icon={
                  isCreating ? (
                    <Spinner size="md" />
                  ) : (
                    <BookMarkedIcon className={ITEM_ICON_CLASS} />
                  )
                }
                title={
                  <span className="truncate" dir="ltr">
                    {repositoryName === "" ? gt`New repository` : nameWithOwner}
                  </span>
                }
                description={
                  <span className="text-muted-foreground/85 text-xs">
                    {isCreating
                      ? gt`Creating it on GitHub…`
                      : visibility === "private"
                        ? gt`Creates a private repository on GitHub, then opens a new thread in it`
                        : gt`Creates a public repository on GitHub, then opens a new thread in it`}
                  </span>
                }
              />
            </div>
          </div>
        )}
      </div>
      <CommandPaletteResults
        groups={groups}
        highlightedItemValue={highlighted}
        isActionsOnly={false}
        keybindings={keybindings}
        onExecuteItem={(item) => {
          if (item.kind === "action" && !isCreating && pending === null) void item.run();
        }}
        pendingItemValue={pending}
      />
    </CommandPaletteContent>
  );
}

/** "Add project" where every project is a GitHub repository: choose one, or create one. */
export function CloudProjectView(
  props: RepositoriesProps & {
    readonly start: "choose" | "create";
    readonly projectsRoot: string;
    /** What Escape does here, since the palette handles that key. */
    readonly backRef: RefObject<(() => void) | null>;
    readonly openWhenAdded: OpenWhenAdded;
  },
) {
  const { environmentId, onBack, onOpenSourceControlSettings, openWhenAdded } = props;
  const [step, setStep] = useState(props.start);
  const [query, setQuery] = useState("");
  const project = useRepositoryProject(environmentId, props.projectsRoot);
  const projectByRepository = useProjectByRepository(environmentId);

  const open = async (add: () => Promise<RepositoryProjectResult>) => {
    let result: RepositoryProjectResult = { kind: "interrupted" };
    await openWhenAdded(async () => {
      result = await add();
      return result.kind === "added" ? result.projectRef : null;
    });
    return result as RepositoryProjectResult;
  };
  const openOrMessage = async (add: () => Promise<RepositoryProjectResult>) => {
    const result = await open(add);
    return result.kind === "failed" ? result.message : null;
  };
  const addTyped = (text: string) =>
    openOrMessage(async () => {
      const typed = typedRepository(text);
      if (typed === null) return { kind: "interrupted" };
      const existing = typed.kind === "github" ? projectByRepository(typed.nameWithOwner) : null;
      if (existing) {
        return { kind: "added", projectRef: scopeProjectRef(environmentId, existing.id) };
      }
      return typed.kind === "github"
        ? await project.addNamed(typed.nameWithOwner)
        : await project.add({
            name: typed.label.split("/").at(-1)!,
            remoteUrl: typed.remoteUrl,
          });
    });
  const goBack = () => {
    if (step === props.start) onBack();
    else setStep(props.start);
  };
  useImperativeHandle(props.backRef, () => goBack);

  return step === "create" ? (
    <CreateRepository
      environmentId={environmentId}
      name={query}
      onNameChange={setQuery}
      onBack={goBack}
      onOpenSourceControlSettings={onOpenSourceControlSettings}
      create={(input) => open(() => project.create(input))}
      onChooseExisting={() => {
        setQuery("");
        setStep("choose");
      }}
      onOpenTaken={addTyped}
    />
  ) : (
    <ChooseRepository
      environmentId={environmentId}
      query={query}
      onQueryChange={setQuery}
      onBack={goBack}
      onOpenSourceControlSettings={onOpenSourceControlSettings}
      onCreate={(name) => {
        setQuery(name);
        setStep("create");
      }}
      onOpenProject={(projectRef) => openWhenAdded(async () => projectRef)}
      onChoose={(repository) =>
        openOrMessage(() =>
          project.add({
            name: repository.nameWithOwner.split("/").at(-1)!,
            nameWithOwner: repository.nameWithOwner,
            remoteUrl: repository.url,
          }),
        )
      }
      onChooseTyped={addTyped}
    />
  );
}
