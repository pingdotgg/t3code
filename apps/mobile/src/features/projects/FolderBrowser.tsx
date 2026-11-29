import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  getAddProjectInitialQuery,
  getCloneDestinationBrowsePath,
  getCloneDestinationPath,
} from "@t3tools/client-runtime/operations/projects";
import {
  canPreloadBrowsePath,
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  resolveFilesystemReadAccess,
} from "@t3tools/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
  isWindowsPlatform,
} from "@t3tools/client-runtime/state/projects";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  type EnvironmentId,
  type FilesystemPlace,
  type FilesystemPlaceKind,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Keyboard, Platform, ScrollView, View, type ScrollViewInstance } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { m, type MessageResolver } from "../../i18n/messages";
import { useHardwareBack } from "../../lib/backHandler";
import { cn } from "../../lib/cn";
import { useProjects } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession, readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import { isMissingBrowsePathFailure, willCreateBrowsedFolder } from "./AddProjectScreen.logic";
import {
  Crumb,
  CrumbSeparator,
  FolderNote,
  FolderRow,
  FolderSearchBar,
  PlaceChip,
  PlaceList,
  ProjectPathInput,
  ToolbarIconButton,
  type FolderPathField,
  type PlaceItem,
  type PlaceSection,
} from "./FolderBrowserParts";
import {
  deriveFolderBreadcrumbs,
  deriveRecentFolders,
  describeFolderSearch,
  folderSearchRequest,
  folderSearchRequestKey,
  isFilesystemRootPath,
  parseFolderSearchRequestKey,
  projectRootsByRecency,
  rememberVisitedFolder,
  resolveActivePlaceId,
  revealScrollOffset,
  type FolderCrumb,
} from "./FolderBrowser.logic";

/**
 * The browser's own width, not the window's: a sheet or split column can be narrow anywhere.
 * 430 lets an unfolded Pixel Fold (~445dp), a Z Fold in landscape (~433dp) and an 11" iPad in
 * portrait (~500pt) show the sidebar; phones in portrait stay below it.
 */
export const SPLIT_LAYOUT_MIN_WIDTH = 430;
/** Keep in step with the sidebar's `w-[152px]`. */
const SIDEBAR_WIDTH = 152;
/** Below this the folder pane names New folder with its icon alone, leaving the title its room. */
const LABELED_NEW_FOLDER_MIN_PANE_WIDTH = 400;
const FOLDER_SEARCH_DEBOUNCE_MS = 250;
/** Room kept beside a chip scrolled into view, past the rail's fading edge. */
const CHIP_REVEAL_MARGIN = 24;
/**
 * Vertical room inside the horizontal rails, cancelled by a negative margin: a scroll view clips
 * its children's hit slop, so without it their touch targets stop at the drawn controls.
 */
const RAIL_TOUCH_PADDING = 8;

interface ChipRail {
  scrollX: number;
  viewportWidth: number;
  contentWidth: number;
  readonly chips: Map<string, { readonly x: number; readonly width: number }>;
}

function revealRailChip(
  scrollView: ScrollViewInstance | null,
  rail: ChipRail,
  chipId: string | null,
  animated: boolean,
) {
  const chip = chipId === null ? undefined : rail.chips.get(chipId);
  if (chip === undefined) return;
  const offset = revealScrollOffset({
    itemX: chip.x,
    itemWidth: chip.width,
    scrollX: rail.scrollX,
    viewportWidth: rail.viewportWidth,
    contentWidth: rail.contentWidth,
    margin: CHIP_REVEAL_MARGIN,
  });
  if (offset === null) return;
  rail.scrollX = offset;
  scrollView?.scrollTo({ x: offset, animated });
}

export interface FolderBrowserEnvironment {
  readonly environmentId: EnvironmentId;
  readonly platform: string;
  readonly baseDirectory: string | null;
  /** Older servers have no filesystem.createDirectory RPC. */
  readonly supportsCreateDirectory: boolean;
  /** Older servers have no filesystem.places RPC, so the raw path field stays the way in. */
  readonly supportsPlaces: boolean;
  /** Older servers have no filesystem.searchDirectories RPC; search then filters one folder. */
  readonly supportsSearchDirectories: boolean;
}

const HOME_LABEL = msg("Home", { $context: "the user's home folder" });
const PLACE_LABELS = {
  home: HOME_LABEL,
  desktop: msg("Desktop", { $context: "the Desktop folder" }),
  documents: msg("Documents", { $context: "the Documents folder" }),
  downloads: msg("Downloads", { $context: "the Downloads folder" }),
  movies: msg("Movies", { $context: "the macOS Movies folder" }),
  pictures: msg("Pictures", { $context: "the Pictures folder" }),
  music: msg("Music", { $context: "the Music folder" }),
  applications: msg("Applications", { $context: "the Applications folder" }),
} satisfies Record<Exclude<FilesystemPlaceKind, "volume">, string>;
// Linux and Windows call the movies folder Videos.
const VIDEOS_LABEL = msg("Videos", { $context: "the Videos folder" });

const PLACE_ICONS = {
  home: "house",
  desktop: "desktopcomputer",
  documents: "doc",
  downloads: "arrow.down.circle",
  movies: "film",
  pictures: "photo",
  music: "music.note",
  applications: "square.grid.2x2",
} satisfies Record<Exclude<FilesystemPlaceKind, "volume">, AppSymbolName>;

const driveIcon = (path: string): AppSymbolName =>
  isFilesystemRootPath(path) ? "internaldrive" : "externaldrive";

function placeLabel(place: FilesystemPlace, platform: string, resolve: MessageResolver): string {
  // Volume names are the host's own, like Finder's "Macintosh HD"; they stay as they are.
  if (place.kind === "volume") return place.label;
  if (place.kind === "movies" && platform !== "MacIntel") return resolve(VIDEOS_LABEL);
  return resolve(PLACE_LABELS[place.kind]);
}

function crumbLabel(crumb: FolderCrumb, resolve: MessageResolver): string {
  return crumb.kind === "home" ? resolve(HOME_LABEL) : crumb.label;
}

function createFolderErrorMessage(error: unknown): string {
  return error instanceof Error && errorDisplayMessage(error, m) !== null
    ? (errorDisplayMessage(error, m) ?? error.message)
    : m(msg("An error occurred."));
}

// Folders browsed last for the app session, per host, so a folder opened while adding one
// project is a tap away when cloning the next.
const NO_VISITED_FOLDERS: ReadonlyArray<string> = [];
const visitedFoldersByHost = new Map<EnvironmentId, ReadonlyArray<string>>();
const visitedFolderListeners = new Set<() => void>();

function subscribeVisitedFolders(listener: () => void) {
  visitedFolderListeners.add(listener);
  return () => {
    visitedFolderListeners.delete(listener);
  };
}

function recordVisitedFolder(environmentId: EnvironmentId, path: string) {
  visitedFoldersByHost.set(
    environmentId,
    rememberVisitedFolder(visitedFoldersByHost.get(environmentId) ?? NO_VISITED_FOLDERS, path),
  );
  for (const listener of visitedFolderListeners) listener();
}

function useVisitedFolders(environmentId: EnvironmentId): ReadonlyArray<string> {
  return useSyncExternalStore(
    subscribeVisitedFolders,
    () => visitedFoldersByHost.get(environmentId) ?? NO_VISITED_FOLDERS,
  );
}

export function useBrowsePathInput(
  environment: Pick<
    FolderBrowserEnvironment,
    "environmentId" | "platform" | "baseDirectory"
  > | null,
  options: {
    readonly pinnedDirectoryName?: string;
    readonly cloneDirectoryPath?: string;
    /** Shown until a path is typed, in place of the host's add-project folder. */
    readonly defaultDirectoryPath?: string | null;
  } = {},
) {
  const pinnedDirectoryName = options.pinnedDirectoryName ?? "";
  const environmentId = environment?.environmentId ?? null;
  const environmentBaseDirectory = environment?.baseDirectory ?? null;
  const clonePathCaseSensitive = !isWindowsPlatform(environment?.platform ?? "");
  const seedPath = getCloneDestinationPath(
    options.defaultDirectoryPath ?? getAddProjectInitialQuery(environmentBaseDirectory),
    options.cloneDirectoryPath ?? pinnedDirectoryName,
  );
  // Each host keeps the path last typed or browsed for it, and shows its own default until then,
  // so switching hosts and back loses nothing. With no host selected (one dropping out briefly),
  // the field keeps the last path typed anywhere.
  const [paths, setPaths] = useState<{
    readonly byHost: ReadonlyMap<EnvironmentId, string>;
    readonly last: string;
  }>(() => ({ byHost: new Map(), last: seedPath }));
  const pathInput =
    environmentId === null ? paths.last : (paths.byHost.get(environmentId) ?? seedPath);
  const commitPathInput = (path: string) =>
    setPaths((current) => {
      const byHost = new Map(current.byHost);
      if (environmentId !== null) {
        byHost.set(environmentId, path);
      }
      return { byHost, last: path };
    });
  const environmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const loadBrowsePath = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });
  const [browseNavigation] = useState(createBrowseNavigationCoordinator);
  const [navigatingEnvironmentId, setNavigatingEnvironmentId] = useState<
    EnvironmentId | null | undefined
  >(undefined);
  const isBrowseNavigating = navigatingEnvironmentId === environmentId;
  // Bumped by every edit, reset, tap, and host change as it starts, before the path itself
  // updates, so work begun earlier (a folder create) can tell a newer interaction took over.
  const interactionRef = useRef({ generation: 0, environmentId });
  const readBrowseInteractionGeneration = () => interactionRef.current.generation;
  const bumpInteraction = () => {
    interactionRef.current = {
      ...interactionRef.current,
      generation: interactionRef.current.generation + 1,
    };
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a host change supersedes work started on the previous host
  useLayoutEffect(() => {
    if (interactionRef.current.environmentId !== environmentId) {
      interactionRef.current = { generation: interactionRef.current.generation + 1, environmentId };
    }
  });
  const setPathInput = (path: string) => {
    bumpInteraction();
    browseNavigation.invalidate();
    setNavigatingEnvironmentId(undefined);
    commitPathInput(path);
  };
  const resetPathInput = () => {
    bumpInteraction();
    browseNavigation.invalidate();
    setNavigatingEnvironmentId(undefined);
    setPaths((current) => {
      const byHost = new Map(current.byHost);
      if (environmentId !== null) {
        byHost.delete(environmentId);
      }
      return { byHost, last: seedPath };
    });
  };
  const navigateToBrowsePath = async (input: {
    readonly browseDirectoryPath: string;
    readonly selectedDirectoryName?: string;
  }) => {
    const selectedDirectoryPath = input.selectedDirectoryName
      ? appendBrowsePathSegment(input.browseDirectoryPath, input.selectedDirectoryName)
      : input.browseDirectoryPath;
    const nextPathInput =
      pinnedDirectoryName && input.selectedDirectoryName
        ? getCloneDestinationBrowsePath({
            browseDirectoryPath: input.browseDirectoryPath,
            selectedDirectoryName: input.selectedDirectoryName,
            cloneDirectoryName: pinnedDirectoryName,
            caseSensitive: clonePathCaseSensitive,
          })
        : getCloneDestinationPath(selectedDirectoryPath, pinnedDirectoryName);
    bumpInteraction();
    setNavigatingEnvironmentId(environmentId);
    const committed = await browseNavigation.run(
      async () => {
        if (
          environment &&
          readEnvironmentScope(environment.environmentId, AuthFilesystemReadScope) &&
          canPreloadBrowsePath(environmentRuntime?.connectionState)
        ) {
          await loadBrowsePath({
            environmentId: environment.environmentId,
            input: { partialPath: selectedDirectoryPath },
          });
        }
      },
      () => commitPathInput(nextPathInput),
    );
    if (committed) {
      setNavigatingEnvironmentId(undefined);
    }
    return committed;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates the browse navigation coordinator on unmount so in-flight browses do not commit
  useEffect(
    () => () => {
      browseNavigation.invalidate();
    },
    [browseNavigation],
  );

  // Registered roots are absolute and `~` expands on the host, so ask the host for its home.
  const resolveHomePath = async (path: string): Promise<string> => {
    if (
      !/^~(?:[\\/]|$)/.test(path) ||
      !environment ||
      !readEnvironmentScope(environment.environmentId, AuthFilesystemReadScope) ||
      !canPreloadBrowsePath(environmentRuntime?.connectionState)
    ) {
      return path;
    }
    const home = await loadBrowsePath({
      environmentId: environment.environmentId,
      input: { partialPath: "~" },
    });
    return AsyncResult.isSuccess(home) && home.value
      ? `${home.value.parentPath.replace(/[\\/]+$/, "")}${path.slice(1)}`
      : path;
  };

  return {
    isBrowseNavigating,
    pathInput,
    setPathInput,
    resetPathInput,
    navigateToBrowsePath,
    readBrowseInteractionGeneration,
    resolveHomePath,
  };
}

/** The folder listing behind a typed path; screens read it to label what submitting will do. */
export function useFolderBrowse(
  environment: FolderBrowserEnvironment | null,
  pathInput: string,
  options: {
    readonly pinnedDirectoryName?: string;
    /** False while the browser is closed, so its folder is not listed for nothing. */
    readonly lists?: boolean;
  } = {},
) {
  const pinnedDirectoryName = options.pinnedDirectoryName ?? "";
  const messages = useMessages();
  const environmentId = environment?.environmentId ?? null;
  const platform = environment?.platform ?? "";
  const browsePath = getFilesystemBrowsePath(pathInput, platform, environmentId !== null);
  const fileAccessSession = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const fileEnvironment = useEnvironmentPresentation(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const lists = environmentId !== null && options.lists !== false && fileAccess.canReadFiles;
  const browseState = useEnvironmentQuery(
    !lists || browsePath.directoryPath.length === 0
      ? null
      : filesystemEnvironment.browse({
          environmentId,
          input: { partialPath: browsePath.directoryPath },
        }),
  );
  const placesState = useEnvironmentQuery(
    !lists || environment?.supportsPlaces !== true
      ? null
      : filesystemEnvironment.places({ environmentId, input: {} }),
  );
  const pinnedDirectoryMatches = isWindowsPlatform(platform)
    ? browsePath.filterQuery.toLowerCase() === pinnedDirectoryName.toLowerCase()
    : browsePath.filterQuery === pinnedDirectoryName;
  const filterQuery = pinnedDirectoryMatches ? "" : browsePath.filterQuery;
  const entries = browseState.data?.entries ?? null;
  const { visibleEntries } = filterFilesystemBrowseEntries(entries ?? [], filterQuery);
  const places = placesState.data;
  const breadcrumbs = deriveFolderBreadcrumbs({
    directoryPath: browsePath.directoryPath,
    homePath: places?.homePath ?? null,
    places: places?.places ?? [],
  });
  const currentCrumb = breadcrumbs.at(-1);

  return {
    browsePath,
    fileAccess,
    canWriteFiles,
    browseState,
    filterQuery,
    visibleEntries,
    places,
    breadcrumbs,
    /**
     * Places, breadcrumbs and search lead, with the raw path a tap away; without places, or
     * without access to list folders, typing the path is the way in.
     */
    finderMode:
      environment?.supportsPlaces === true && (fileAccess.canReadFiles || fileAccess.isPending),
    /** The folder submitting acts on, as the browser names it. */
    folderName:
      filterQuery.length > 0
        ? filterQuery
        : currentCrumb === undefined
          ? null
          : crumbLabel(currentCrumb, messages),
    willCreateFolder: willCreateBrowsedFolder({
      isPending: fileAccess.isPending || browseState.isPending,
      failure: browseState.failure,
      entryNames: entries?.map((entry) => entry.name) ?? null,
      filterQuery,
      caseSensitive: platform === "Linux",
    }),
  };
}

type FolderBrowse = ReturnType<typeof useFolderBrowse>;

interface CreateFolderContext {
  readonly environmentId: EnvironmentId;
  readonly directoryPath: string;
  readonly interactionGeneration: number;
}

/**
 * A Finder-style folder picker: places, a breadcrumb trail, search and the folder list, with the
 * raw path behind Edit path. Its own width picks a sidebar split or a phone's chip rail.
 */
export function FolderBrowser(props: {
  readonly environment: FolderBrowserEnvironment;
  readonly browse: FolderBrowse;
  readonly pathField: FolderPathField;
  /** Keeps the raw path field open, such as while the typed path has an error to fix. */
  readonly revealsPathField?: boolean;
  readonly navigateToBrowsePath: (input: {
    readonly browseDirectoryPath: string;
    readonly selectedDirectoryName?: string;
  }) => Promise<boolean>;
  /** Moves on with every path edit, tap, or host change, even before the path updates. */
  readonly readBrowseInteractionGeneration: () => number;
  readonly isBrowseNavigating: boolean;
  /** Replaces the browse error when the typed folder is one that submitting will create. */
  readonly missingFolderHint?: string | null;
  /** Lets the screen hold its submit while a folder is being created. */
  readonly onCreatingFolderChange?: (creating: boolean) => void;
  /** Each folder the browser moves into, so the screen can bring its top back into view. */
  readonly onFolderNavigated?: () => void;
}) {
  const { browsePath, browseState, fileAccess, filterQuery, visibleEntries, finderMode } =
    props.browse;
  const { canReadFiles } = fileAccess;
  const environmentId = props.environment.environmentId;
  const createDirectory = useAtomCommand(filesystemEnvironment.createDirectory, {
    reportFailure: false,
  });
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  // State lags a render behind, so a double confirm could start a second create.
  const creatingFolderRef = useRef(false);
  const mountedRef = useRef(true);
  // A create that finishes after the host or folder changed must not navigate the new one.
  const activeRef = useRef({
    environmentId,
    directoryPath: browsePath.directoryPath,
    onCreatingFolderChange: props.onCreatingFolderChange,
  });
  const [createFolderFailure, setCreateFolderFailure] = useState<{
    readonly environmentId: EnvironmentId;
    readonly directoryPath: string;
    readonly message: string;
  } | null>(null);
  // Null until the first layout, so a wide screen does not flash the phone layout first.
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [placesOpen, setPlacesOpen] = useState(false);
  const [editingPath, setEditingPath] = useState(false);
  // A search belongs to the folder it was typed in; browsing anywhere else starts afresh.
  const [search, setSearch] = useState<{
    readonly environmentId: EnvironmentId;
    readonly directoryPath: string;
    readonly query: string;
  } | null>(null);
  const chipScrollRef = useRef<ScrollViewInstance>(null);
  const chipRailRef = useRef<ChipRail>({
    scrollX: 0,
    viewportWidth: 0,
    contentWidth: 0,
    chips: new Map(),
  });
  const crumbScrollRef = useRef<ScrollViewInstance>(null);
  const crumbMetricsRef = useRef({ contentWidth: 0, viewportWidth: 0 });
  const scrollCrumbsToEnd = () => {
    const { contentWidth, viewportWidth } = crumbMetricsRef.current;
    crumbScrollRef.current?.scrollTo({
      x: Math.max(0, contentWidth - viewportWidth),
      animated: false,
    });
  };
  const gt = useGT();
  const messages = useMessages();

  const isMissingFolder = isMissingBrowsePathFailure(browseState.failure);
  const canCreateFolder =
    props.environment.supportsCreateDirectory &&
    canReadFiles &&
    props.browse.canWriteFiles &&
    browsePath.directoryPath.length > 0 &&
    browseState.data !== null &&
    browseState.error === null &&
    !isMissingFolder;
  // The failure belongs to the folder it happened in; browsing elsewhere leaves it behind.
  const createFolderError =
    createFolderFailure?.environmentId === environmentId &&
    createFolderFailure.directoryPath === browsePath.directoryPath
      ? createFolderFailure.message
      : null;
  const isLoading = fileAccess.isPending || (browseState.isPending && browseState.data === null);
  const hidesBrowseError = Boolean(props.missingFolderHint) && isMissingFolder;
  // A path the browser cannot follow, such as a relative one, can only be fixed by typing.
  const showsPathField =
    !finderMode ||
    editingPath ||
    props.revealsPathField === true ||
    browsePath.directoryPath.length === 0;
  const parentPath = browsePath.canBrowseUp ? browsePath.parentPath : null;

  const searchQuery =
    search?.environmentId === environmentId && search.directoryPath === browsePath.directoryPath
      ? search.query
      : "";
  const trimmedSearchQuery = searchQuery.trim();
  const isSearchActive = trimmedSearchQuery.length > 0;
  const searchedEntries = isSearchActive
    ? filterFilesystemBrowseEntries(visibleEntries, trimmedSearchQuery).visibleEntries
    : visibleEntries;
  const requestedSearch =
    props.environment.supportsSearchDirectories && canReadFiles
      ? folderSearchRequest(browsePath.directoryPath, searchQuery)
      : null;
  // Debounced by value: the request is rebuilt every render.
  const settledSearch = parseFolderSearchRequestKey(
    useDebouncedValue(folderSearchRequestKey(requestedSearch), FOLDER_SEARCH_DEBOUNCE_MS),
  );
  const searchState = useEnvironmentQuery(
    requestedSearch === null || settledSearch === null
      ? null
      : filesystemEnvironment.searchDirectories({ environmentId, input: settledSearch }),
  );
  const folderSearch = describeFolderSearch({
    requested: requestedSearch,
    settled: settledSearch,
    isPending: searchState.isPending,
    result: searchState.data,
    error: searchState.error,
    localPaths: searchedEntries.map((entry) => entry.fullPath),
  });
  // The hint already says the typed folder is new; a second "nothing here" line would repeat it.
  const isEmpty =
    canReadFiles &&
    !isLoading &&
    !props.missingFolderHint &&
    browseState.data !== null &&
    searchedEntries.length === 0 &&
    (!isSearchActive || (folderSearch.noMatches && folderSearch.error === null));

  const visitedFolders = useVisitedFolders(environmentId);
  const projects = useProjects();
  const placesResult = props.browse.places;
  const placeSections: ReadonlyArray<PlaceSection> = (() => {
    if (!finderMode || placesResult === null) return [];
    const toItem = (place: FilesystemPlace): PlaceItem => ({
      id: place.id,
      label: placeLabel(place, props.environment.platform, messages),
      path: place.path,
      icon: place.kind === "volume" ? driveIcon(place.path) : PLACE_ICONS[place.kind],
    });
    const recent = deriveRecentFolders({
      visitedPaths: visitedFolders,
      projectRoots: projectRootsByRecency(projects, environmentId),
      homePath: placesResult.homePath,
      placePaths: placesResult.places.map((place) => place.path),
    });
    return [
      {
        id: "favorites" as const,
        title: gt("Favorites"),
        places: placesResult.places.filter((place) => place.group === "favorites").map(toItem),
      },
      {
        id: "recent" as const,
        title: gt("Recent", { $context: "folders browsed or used lately" }),
        places: recent.map((folder) => ({ ...folder, icon: "clock" as const })),
      },
      {
        id: "locations" as const,
        title: gt("Locations", { $context: "drives and mounted volumes" }),
        places: placesResult.places.filter((place) => place.group === "locations").map(toItem),
      },
    ].filter((section) => section.places.length > 0);
  })();
  const activePlaceId = resolveActivePlaceId({
    directoryPath: browsePath.directoryPath,
    homePath: placesResult?.homePath ?? null,
    places: placeSections.flatMap((section) => section.places),
  });
  // The rail leaves Recent out, so a folder under one of its places lights that place instead.
  const railPlaces = placeSections
    .filter((section) => section.id !== "recent")
    .flatMap((section) => section.places);
  const activeChipId = resolveActivePlaceId({
    directoryPath: browsePath.directoryPath,
    homePath: placesResult?.homePath ?? null,
    places: railPlaces,
  });
  const hasPlaces = placeSections.length > 0;
  const isMeasured = containerWidth !== null;
  const split = hasPlaces && containerWidth !== null && containerWidth >= SPLIT_LAYOUT_MIN_WIDTH;
  const paneWidth =
    containerWidth === null ? 0 : containerWidth - (split && sidebarOpen ? SIDEBAR_WIDTH : 0);
  // A phone's Finder drops the title row: the last crumb and the submit button already name it.
  const showsTitleRow = !finderMode || split;
  // Android's button has no compact size, so its Finder keeps the round icon button.
  const labelsNewFolder =
    !finderMode ||
    (Platform.OS !== "android" && split && paneWidth >= LABELED_NEW_FOLDER_MIN_PANE_WIDTH);
  // An error keeps the path field open, so Edit path cannot fold it away.
  const pathFieldForced = props.revealsPathField === true || browsePath.directoryPath.length === 0;
  const crumbs = props.browse.breadcrumbs;
  const currentCrumb = crumbs.at(-1);
  const title =
    finderMode && currentCrumb !== undefined
      ? crumbLabel(currentCrumb, messages)
      : gt("Browse folders");
  const closesPlaces = !split && placesOpen;
  const closesPathField = finderMode && editingPath && !pathFieldForced;

  // Back folds the open places list, then the path field, before it leaves the screen.
  useHardwareBack(closesPlaces || closesPathField, () => {
    if (closesPlaces) {
      setPlacesOpen(false);
      return true;
    }
    if (closesPathField) {
      setEditingPath(false);
      return true;
    }
    return false;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the chip rail to the place being browsed when it changes
  useEffect(() => {
    revealRailChip(chipScrollRef.current, chipRailRef.current, activeChipId, true);
  }, [activeChipId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed host and folder so a finishing create can tell it is stale
  useLayoutEffect(() => {
    activeRef.current = {
      environmentId,
      directoryPath: browsePath.directoryPath,
      onCreatingFolderChange: props.onCreatingFolderChange,
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the screen's submit when the browser unmounts mid-create
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (creatingFolderRef.current) activeRef.current.onCreatingFolderChange?.(false);
    };
  }, []);

  const browseTo = async (input: {
    readonly browseDirectoryPath: string;
    readonly selectedDirectoryName?: string;
  }) => {
    const committed = await props.navigateToBrowsePath(input);
    if (committed) {
      props.onFolderNavigated?.();
      recordVisitedFolder(
        environmentId,
        input.selectedDirectoryName
          ? appendBrowsePathSegment(input.browseDirectoryPath, input.selectedDirectoryName)
          : input.browseDirectoryPath,
      );
    }
    return committed;
  };
  // Each tap that moves to another folder drops the keyboard, so the new folder is in view.
  const leaveFolder = (input: {
    readonly browseDirectoryPath: string;
    readonly selectedDirectoryName?: string;
  }) => {
    Keyboard.dismiss();
    setSearch(null);
    void browseTo(input);
  };
  const openDirectory = (path: string) =>
    leaveFolder({ browseDirectoryPath: ensureBrowseDirectoryPath(path) });
  // A deep match opens as a name under its parent, as a listed folder does, so a clone into a
  // match already named after the repository stays that folder instead of becoming repo/repo.
  const openSearchMatch = (entry: { readonly fullPath: string; readonly name: string }) => {
    const parentDirectoryPath = getBrowseParentPath(entry.fullPath);
    if (parentDirectoryPath === null) {
      openDirectory(entry.fullPath);
      return;
    }
    leaveFolder({ browseDirectoryPath: parentDirectoryPath, selectedDirectoryName: entry.name });
  };
  const openPlace = (place: PlaceItem) => {
    setPlacesOpen(false);
    openDirectory(place.path);
  };

  // A tapped folder is still loading when the path has not moved yet; the generation catches it.
  const isActiveContext = (context: CreateFolderContext) =>
    activeRef.current.environmentId === context.environmentId &&
    activeRef.current.directoryPath === context.directoryPath &&
    props.readBrowseInteractionGeneration() === context.interactionGeneration;

  const createFolder = async (name: string, context: CreateFolderContext) => {
    const trimmedName = name.trim();
    if (trimmedName.length === 0 || creatingFolderRef.current || !isActiveContext(context)) {
      return;
    }
    creatingFolderRef.current = true;
    setIsCreatingFolder(true);
    props.onCreatingFolderChange?.(true);
    setCreateFolderFailure(null);
    const result = await createDirectory({
      environmentId: context.environmentId,
      input: { parentPath: context.directoryPath, name: trimmedName },
    });
    creatingFolderRef.current = false;
    if (!mountedRef.current) return;
    setIsCreatingFolder(false);
    activeRef.current.onCreatingFolderChange?.(false);
    if (!isActiveContext(context)) return;
    if (AsyncResult.isFailure(result)) {
      setCreateFolderFailure({
        environmentId: context.environmentId,
        directoryPath: context.directoryPath,
        message: createFolderErrorMessage(Cause.squash(result.cause)),
      });
      return;
    }
    // Land inside the new folder: it can be added, cloned into, or used as a parent right away.
    await browseTo({
      browseDirectoryPath: context.directoryPath,
      selectedDirectoryName: result.value.name,
    });
  };

  const promptNewFolder = () => {
    const context: CreateFolderContext = {
      environmentId,
      directoryPath: browsePath.directoryPath,
      interactionGeneration: props.readBrowseInteractionGeneration(),
    };
    Dialog.prompt({
      title: gt("New folder"),
      message: gt("Create a folder in {path}", { path: context.directoryPath }),
      placeholder: gt("Folder name"),
      initialValue: "",
      confirmText: gt("Create", { $context: "verb, creates a new folder" }),
      onConfirm: (name) => void createFolder(name, context),
    });
  };

  const searchRows = folderSearch.entries.map((entry, index) => (
    <FolderRow
      key={entry.fullPath}
      name={entry.name}
      subtitle={entry.relativePath}
      isFirst={searchedEntries.length === 0 && index === 0}
      onPress={() => openSearchMatch(entry)}
    />
  ));
  const notes = [
    isSearchActive ? folderSearch.error : null,
    isEmpty
      ? isSearchActive && folderSearch.incomplete
        ? gt("No matches in searched folders. Try a more specific search or open a subfolder.")
        : isSearchActive || filterQuery.length > 0
          ? gt("No matching folders")
          : gt("No subfolders")
      : null,
    isSearchActive && folderSearch.truncated
      ? gt("Showing top matches. Refine search to narrow results.")
      : null,
  ].filter((note) => note !== null);
  const hasListRows =
    isLoading ||
    searchedEntries.length > 0 ||
    (isSearchActive && (searchRows.length > 0 || folderSearch.isSearching)) ||
    notes.length > 0;

  const newFolderAction = !canCreateFolder ? null : labelsNewFolder ? (
    <Button
      label={gt("New folder")}
      icon="folder.badge.plus"
      size="compact"
      loading={isCreatingFolder}
      disabled={isCreatingFolder || props.isBrowseNavigating}
      onPress={promptNewFolder}
    />
  ) : (
    <ToolbarIconButton
      icon="folder.badge.plus"
      label={gt("New folder")}
      loading={isCreatingFolder}
      disabled={isCreatingFolder || props.isBrowseNavigating}
      onPress={promptNewFolder}
    />
  );

  const pane = (
    <>
      {showsTitleRow ? (
        <View className="min-h-8 flex-row items-center gap-2">
          {split ? (
            <ToolbarIconButton
              icon="sidebar.left"
              label={sidebarOpen ? gt("Hide sidebar") : gt("Show sidebar")}
              selected={sidebarOpen}
              onPress={() => setSidebarOpen((open) => !open)}
            />
          ) : null}
          <Text
            accessibilityRole="header"
            className={
              finderMode
                ? "min-w-0 flex-1 text-base leading-snug font-t3-bold"
                : "min-w-0 flex-1 px-1 text-sm font-t3-medium text-foreground-muted android:px-4"
            }
            numberOfLines={1}
          >
            {title}
          </Text>
          {newFolderAction}
        </View>
      ) : null}
      {hasPlaces && !split ? (
        <>
          <View className="flex-row items-center gap-2">
            <PlaceChip
              icon="sidebar.left"
              label={gt("Places")}
              trailingIcon={placesOpen ? "chevron.up" : "chevron.down"}
              tone="toggle"
              expanded={placesOpen}
              onPress={() => {
                // The list opens over the keyboard's room, so search and folders stay in view.
                if (!placesOpen) Keyboard.dismiss();
                setPlacesOpen(!placesOpen);
              }}
            />
            <ScrollView
              ref={chipScrollRef}
              horizontal
              fadingEdgeLength={20}
              keyboardShouldPersistTaps="handled"
              showsHorizontalScrollIndicator={false}
              className="min-w-0 flex-1"
              style={{ marginVertical: -RAIL_TOUCH_PADDING }}
              contentContainerStyle={{ gap: 8, paddingVertical: RAIL_TOUCH_PADDING }}
              scrollEventThrottle={32}
              onScroll={(event) => {
                chipRailRef.current.scrollX = event.nativeEvent.contentOffset.x;
              }}
              onLayout={(event) => {
                chipRailRef.current.viewportWidth = event.nativeEvent.layout.width;
                revealRailChip(chipScrollRef.current, chipRailRef.current, activeChipId, false);
              }}
              onContentSizeChange={(contentWidth) => {
                chipRailRef.current.contentWidth = contentWidth;
                revealRailChip(chipScrollRef.current, chipRailRef.current, activeChipId, false);
              }}
            >
              {railPlaces.map((place) => (
                <PlaceChip
                  key={place.id}
                  icon={place.icon}
                  label={place.label}
                  tone={place.id === activeChipId ? "active" : "idle"}
                  onPress={() => openPlace(place)}
                  onLayout={(event) => {
                    const { x, width } = event.nativeEvent.layout;
                    chipRailRef.current.chips.set(place.id, { x, width });
                    if (place.id === activeChipId) {
                      revealRailChip(chipScrollRef.current, chipRailRef.current, place.id, false);
                    }
                  }}
                />
              ))}
            </ScrollView>
          </View>
          {placesOpen ? (
            <View className="overflow-hidden rounded-[24px] bg-grouped-card px-2 py-3">
              <PlaceList
                sections={placeSections}
                activeId={activePlaceId}
                onSelect={openPlace}
                columns={2}
              />
            </View>
          ) : null}
        </>
      ) : null}
      {crumbs.length > 0 || (!showsTitleRow && newFolderAction !== null) ? (
        <View className="min-h-8 flex-row items-center gap-1.5">
          {parentPath !== null ? (
            <ToolbarIconButton
              icon="chevron.left"
              label={gt("Enclosing folder")}
              onPress={() => openDirectory(parentPath)}
            />
          ) : null}
          <ScrollView
            ref={crumbScrollRef}
            horizontal
            fadingEdgeLength={20}
            keyboardShouldPersistTaps="handled"
            showsHorizontalScrollIndicator={false}
            className="min-w-0 flex-1"
            style={{ marginVertical: -RAIL_TOUCH_PADDING }}
            contentContainerStyle={{
              alignItems: "center",
              paddingRight: 4,
              paddingVertical: RAIL_TOUCH_PADDING,
            }}
            // Deep trails keep the folder being browsed in view; Android needs a frame after measure.
            onLayout={(event) => {
              crumbMetricsRef.current.viewportWidth = event.nativeEvent.layout.width;
              scrollCrumbsToEnd();
            }}
            onContentSizeChange={(contentWidth) => {
              crumbMetricsRef.current.contentWidth = contentWidth;
              scrollCrumbsToEnd();
              requestAnimationFrame(scrollCrumbsToEnd);
            }}
          >
            {crumbs.map((crumb, index) => {
              const isCurrent = index === crumbs.length - 1 && filterQuery.length === 0;
              return (
                <View key={crumb.path} className="flex-row items-center">
                  {index > 0 ? <CrumbSeparator /> : null}
                  <Crumb
                    label={crumbLabel(crumb, messages)}
                    icon={
                      index === 0
                        ? crumb.kind === "home"
                          ? "house"
                          : driveIcon(crumb.path)
                        : undefined
                    }
                    tone={isCurrent ? "current" : "ancestor"}
                    disabled={isCurrent && (!finderMode || pathFieldForced)}
                    accessibilityHint={
                      isCurrent && finderMode && !pathFieldForced
                        ? gt("Edits the folder path")
                        : undefined
                    }
                    onPress={() => (isCurrent ? setEditingPath(true) : openDirectory(crumb.path))}
                  />
                </View>
              );
            })}
            {filterQuery.length > 0 ? (
              <View className="flex-row items-center">
                <CrumbSeparator />
                <Crumb
                  label={filterQuery}
                  tone="pending"
                  disabled={!finderMode || pathFieldForced}
                  accessibilityHint={
                    finderMode && !pathFieldForced ? gt("Edits the folder path") : undefined
                  }
                  onPress={() => setEditingPath(true)}
                />
              </View>
            ) : null}
          </ScrollView>
          {finderMode ? (
            <ToolbarIconButton
              icon="pencil"
              label={gt("Edit path")}
              selected={showsPathField}
              disabled={pathFieldForced}
              onPress={() => setEditingPath((editing) => !editing)}
            />
          ) : null}
          {/* Apart from Edit path, so neither round button crowds the other's touch target. */}
          {showsTitleRow || newFolderAction === null ? null : (
            <View className="ml-1">{newFolderAction}</View>
          )}
        </View>
      ) : null}
      {showsPathField ? (
        <ProjectPathInput {...props.pathField} autoFocus={finderMode && editingPath} />
      ) : null}
      {canReadFiles && browsePath.directoryPath.length > 0 ? (
        <FolderSearchBar
          value={searchQuery}
          isSearching={isSearchActive && folderSearch.isSearching}
          onChangeText={(query) =>
            setSearch({ environmentId, directoryPath: browsePath.directoryPath, query })
          }
        />
      ) : null}
      {!canReadFiles && !fileAccess.isPending ? (
        <ErrorBanner
          message={fileAccess.error ?? gt("This connection cannot browse host folders.")}
        />
      ) : null}
      {createFolderError ? <ErrorBanner message={createFolderError} /> : null}
      {props.missingFolderHint ? (
        <Text className="px-1 text-sm leading-snug text-foreground-muted android:px-4">
          {props.missingFolderHint}
        </Text>
      ) : null}
      {browseState.error !== null && !hidesBrowseError ? (
        <ErrorBanner message={browseState.error} />
      ) : null}
      {hasListRows ? (
        <View
          className={cn(
            split
              ? "overflow-hidden rounded-2xl border border-border-subtle"
              : "overflow-hidden rounded-[24px] bg-grouped-card",
            // A slow host answers late; the tap still shows it landed.
            props.isBrowseNavigating && "opacity-60",
          )}
        >
          {isLoading ? (
            <View className="items-center py-5">
              <AppActivityIndicator colorClassName="accent-icon-muted" />
            </View>
          ) : null}
          {searchedEntries.map((entry, index) => (
            <FolderRow
              key={entry.fullPath}
              name={entry.name}
              isFirst={index === 0}
              onPress={() =>
                leaveFolder({
                  browseDirectoryPath: browsePath.directoryPath,
                  selectedDirectoryName: entry.name,
                })
              }
            />
          ))}
          {isSearchActive ? searchRows : null}
          {isSearchActive && folderSearch.isSearching && folderSearch.entries.length === 0 ? (
            <View
              className={cn(
                "items-center py-4",
                searchedEntries.length > 0 && "border-t border-border-subtle",
              )}
            >
              <AppActivityIndicator colorClassName="accent-icon-muted" />
            </View>
          ) : null}
          {notes.map((note, index) => (
            <FolderNote
              key={note}
              isFirst={
                index === 0 &&
                searchedEntries.length === 0 &&
                (!isSearchActive || searchRows.length === 0)
              }
            >
              {note}
            </FolderNote>
          ))}
        </View>
      ) : null}
    </>
  );

  return (
    <View
      // Hidden, not absent, until measured: the first frame then never shows the wrong layout.
      className={cn("gap-2.5 android:gap-3", !isMeasured && "opacity-0")}
      onLayout={(event) => {
        const width = Math.round(event.nativeEvent.layout.width);
        setContainerWidth((current) => (current === width ? current : width));
      }}
    >
      {/* One tree for both layouts: folding or unfolding keeps the fields, their focus and IME. */}
      <View
        className={split ? "flex-row overflow-hidden rounded-[24px] bg-grouped-card" : undefined}
      >
        {split && sidebarOpen ? (
          <View className="w-[152px] border-r border-border bg-subtle-strong px-2 py-3">
            <PlaceList sections={placeSections} activeId={activePlaceId} onSelect={openPlace} />
          </View>
        ) : null}
        <View className={split ? "min-w-0 flex-1 gap-2.5 p-3.5" : "gap-2.5 android:gap-3"}>
          {pane}
        </View>
      </View>
    </View>
  );
}
