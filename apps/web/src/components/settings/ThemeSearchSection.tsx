import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { Globe2Icon, PaletteIcon, SearchIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  FEATURED_OPEN_VSX_THEMES,
  type FeaturedOpenVsxTheme,
} from "@t3tools/shared/featuredOpenVsxThemes";
import {
  importOpenVsxThemeExtension,
  loadOpenVsxTheme,
  openVsxCollectionId,
  searchOpenVsxThemes,
  type OpenVsxThemeExtension,
  type OpenVsxThemeSort,
} from "@t3tools/shared/openVsxThemes";
import {
  getCustomThemes,
  getStoredCustomThemeCollection,
  replaceCustomThemeCollection,
  type ThemeDefinition,
} from "../../themePalette";
import { sourceControlIcon } from "../../sourceControlPresentation";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsListIntro } from "./SettingsListIntro";
import { SettingsNote } from "./SettingsNote";
import { ThemePreviewCircle } from "./ThemePreviewCircles";
import { getMessages, msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { useFormattingLocale } from "../../i18n/I18nProvider";

const SORT_OPTIONS: ReadonlyArray<{ value: OpenVsxThemeSort; label: string }> = [
  { value: "downloadCount", label: msg("Most downloaded") },
  { value: "rating", label: msg("Best rated") },
  { value: "timestamp", label: msg("Newest") },
  { value: "relevance", label: msg("Most relevant") },
];
const SEARCH_DEBOUNCE_MS = 350;

function sourceHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function sourceLinkIcon(url: string): ReactNode {
  const host = sourceHost(url);
  const definition = host === null ? undefined : sourceControlClients.findByPublicDomain(host);
  const Icon = definition ? sourceControlIcon(definition) : Globe2Icon;
  return <Icon className="size-3.5" />;
}

function ThemeExtensionIcon({ extension }: { extension: OpenVsxThemeExtension }) {
  const [failed, setFailed] = useState(false);

  return (
    <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground">
      {extension.iconUrl && !failed ? (
        <img
          alt=""
          className="size-full object-cover"
          loading="lazy"
          referrerPolicy="no-referrer"
          src={extension.iconUrl}
          onError={() => setFailed(true)}
        />
      ) : (
        <PaletteIcon className="size-4" />
      )}
    </div>
  );
}

export interface ThemeSearchView {
  readonly setResults: (results: ReadonlyArray<OpenVsxThemeExtension> | null) => void;
  readonly setError: (error: string | null) => void;
  readonly setIsSearching: (isSearching: boolean) => void;
}

type SearchThemes = typeof searchOpenVsxThemes;

/**
 * Owns one dialog session's Open VSX traffic: the input debounce, the request in
 * flight, and which key the shown results belong to. Aborting `signal` (the
 * dialog closing) cancels all of it, including an install.
 */
export function createThemeSearch(
  view: ThemeSearchView,
  signal: AbortSignal,
  search: SearchThemes = async (query, options) =>
    searchOpenVsxThemes(query, { ...options, resolve: await getMessages() }),
) {
  let query = "";
  let sortBy: OpenVsxThemeSort = "downloadCount";
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let request: AbortController | null = null;
  let install: AbortController | null = null;
  // Record successful searches only; rerun after install only for changed query/sort to preserve install
  // errors.
  let shownKey: string | null = null;
  let handledKey: string | null = null;
  let interrupted = false;

  const keyOf = () => `${query}\u0000${sortBy}`;
  const abortRequest = () => {
    request?.abort();
    request = null;
  };
  const cancelDebounce = () => {
    if (debounce !== null) clearTimeout(debounce);
    debounce = null;
  };

  const fetchResults = () => {
    abortRequest();
    const controller = new AbortController();
    request = controller;
    const key = keyOf();
    void search(query, { signal: controller.signal, sortBy })
      .then(
        (results) => {
          if (controller.signal.aborted) return;
          view.setResults(results);
          shownKey = key;
        },
        async (cause: unknown) => {
          const m = await getMessages();
          if (controller.signal.aborted) return;
          view.setResults(null);
          shownKey = null;
          view.setError(
            cause instanceof Error
              ? (thrownErrorMessage(cause, m) ?? cause.message)
              : m(msg("Open VSX search failed.")),
          );
        },
      )
      .then(() => {
        if (request !== controller) return;
        request = null;
        view.setIsSearching(false);
      });
  };

  const clear = () => {
    cancelDebounce();
    abortRequest();
    shownKey = null;
    handledKey = null;
    view.setResults(null);
    view.setIsSearching(false);
  };

  const settle = () => {
    if (install !== null || signal.aborted || query === "") return;
    const key = keyOf();
    const keyChanged = handledKey !== key;
    if (!keyChanged && !interrupted) return;
    handledKey = key;
    interrupted = false;
    const shouldFetch = shownKey !== key;
    if (shouldFetch || keyChanged) view.setError(null);
    view.setIsSearching(shouldFetch);
    if (shouldFetch) fetchResults();
    else abortRequest();
  };

  signal.addEventListener(
    "abort",
    () => {
      cancelDebounce();
      abortRequest();
      install?.abort();
    },
    { once: true },
  );

  return {
    /** An unsettled query would hit Open VSX for text that is no longer visible, so typing waits. */
    setQuery(nextQuery: string) {
      const trimmed = nextQuery.trim();
      if (trimmed === query) return;
      query = trimmed;
      cancelDebounce();
      if (trimmed === "") {
        if (install === null) {
          clear();
          view.setError(null);
        }
        return;
      }
      debounce = setTimeout(() => {
        debounce = null;
        settle();
      }, SEARCH_DEBOUNCE_MS);
    },
    setSortBy(nextSort: OpenVsxThemeSort) {
      sortBy = nextSort;
      if (debounce === null) settle();
    },
    /** Enter or re-picking the current suggestion searches again even for the shown key. */
    searchNow() {
      if (install !== null || signal.aborted || query === "") return;
      // A pending debounce for the same key would otherwise restart this search.
      cancelDebounce();
      handledKey = keyOf();
      interrupted = false;
      view.setError(null);
      view.setIsSearching(true);
      fetchResults();
    },
    beginInstall(): AbortSignal {
      abortRequest();
      install?.abort();
      install = new AbortController();
      interrupted = true;
      view.setIsSearching(false);
      return install.signal;
    },
    endInstall(installSignal: AbortSignal): boolean {
      if (install?.signal !== installSignal) return false;
      install = null;
      if (query === "") clear();
      else if (debounce === null) settle();
      return true;
    },
  };
}

interface ThemeToInstall {
  readonly id: string;
  readonly collectionId: string;
  readonly name: string;
  /** Missing for a featured theme, whose current version is read first. */
  readonly details?: OpenVsxThemeExtension;
}

function InstallButton({
  name,
  installing,
  installed,
  disabled,
  onClick,
}: {
  readonly name: string;
  readonly installing: boolean;
  readonly installed: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  return (
    <Button
      aria-label={
        installed
          ? installing
            ? gt`Updating ${{ name }}`
            : gt`Update ${{ name }}`
          : installing
            ? gt`Installing ${{ name }}`
            : gt`Install ${{ name }}`
      }
      disabled={disabled}
      size="sm"
      variant="outline"
      onClick={onClick}
    >
      {installing ? <Spinner /> : null}
      {installed ? gt`Update` : gt`Install`}
    </Button>
  );
}

function FeaturedThemeCircles({ theme }: { readonly theme: FeaturedOpenVsxTheme }) {
  return (
    <span className="flex w-14 shrink-0 justify-center -space-x-3">
      {(["light", "dark"] as const).map((mode) => {
        const colors = theme.previews[mode];
        return colors ? (
          <ThemePreviewCircle key={mode} className="size-9" colors={colors} mode={mode} />
        ) : null;
      })}
    </span>
  );
}

const isInstalledCollection = (collectionId: string) =>
  getCustomThemes().some((theme) => theme.collection?.id === collectionId);

export function ThemeSearchSection({
  signal,
  onInstalled,
}: {
  signal: AbortSignal;
  onInstalled: (themes: ReadonlyArray<ThemeDefinition>, context: { updated: boolean }) => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const downloadFormat = new Intl.NumberFormat(useFormattingLocale(), {
    notation: "compact",
    maximumFractionDigits: 1,
  });
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<OpenVsxThemeSort>("downloadCount");
  const [results, setResults] = useState<ReadonlyArray<OpenVsxThemeExtension> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [pendingUpdate, setPendingUpdate] = useState<ThemeToInstall | null>(null);
  const [themeSearch] = useState(() =>
    createThemeSearch({ setResults, setError, setIsSearching }, signal),
  );

  const changeQuery = (nextQuery: string) => {
    setQuery(nextQuery);
    themeSearch.setQuery(nextQuery);
  };

  const handleSortChange = (value: OpenVsxThemeSort | null) => {
    const nextSort = SORT_OPTIONS.find((option) => option.value === value)?.value;
    if (!nextSort) return;
    setSortBy(nextSort);
    themeSearch.setSortBy(nextSort);
  };

  const handleInstall = async (extension: ThemeToInstall, allowUpdate: boolean) => {
    setError(null);
    let installedCollection: ReadonlyArray<ThemeDefinition>;
    try {
      installedCollection = getStoredCustomThemeCollection(extension.collectionId);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? (thrownErrorMessage(cause, messages) ?? cause.message)
          : gt`Installed themes could not be read.`,
      );
      return;
    }
    const updated = installedCollection.length > 0;
    if (updated && !allowUpdate) {
      setPendingUpdate(extension);
      return;
    }

    const installSignal = themeSearch.beginInstall();
    setInstallingId(extension.id);
    try {
      const themes = await importOpenVsxThemeExtension(
        extension.details ?? (await loadOpenVsxTheme(extension.id, installSignal, messages)),
        installSignal,
        messages,
      );
      if (!installSignal.aborted) {
        const imported = replaceCustomThemeCollection(extension.collectionId, themes, {
          expectedCollection: installedCollection,
        });
        onInstalled(imported, { updated });
      }
    } catch (cause) {
      const m = await getMessages();
      if (!installSignal.aborted) {
        setError(
          cause instanceof Error
            ? (thrownErrorMessage(cause, m) ?? cause.message)
            : m(msg("That theme could not be added.")),
        );
      }
    }
    if (themeSearch.endInstall(installSignal)) setInstallingId(null);
  };

  const showsFeatured = results === null && !isSearching && (query.trim() === "" || error === null);

  return (
    <section className="space-y-3" aria-labelledby="theme-search-heading">
      <h3 className="sr-only" id="theme-search-heading">
        <T>Open VSX library</T>
      </h3>
      <SettingsListIntro
        icon={<PaletteIcon />}
        title={gt`Find a theme you like`}
        description={gt`Pick a popular one, or search every VS Code theme on Open VSX.`}
      />
      <InputGroup>
        <InputGroupAddon>
          {isSearching ? <Spinner aria-hidden /> : <SearchIcon aria-hidden />}
        </InputGroupAddon>
        {/* Native search inputs clear on Escape even during IME composition. */}
        <InputGroupInput
          aria-label={gt`Search Open VSX themes`}
          autoFocus
          onChange={(event) => changeQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape" && (query || event.repeat)) {
              event.preventDefault();
              event.stopPropagation();
              changeQuery("");
            }
            if (event.key === "Enter" && !isSearching && installingId === null)
              themeSearch.searchNow();
          }}
          placeholder={gt`Search themes`}
          role="searchbox"
          type="text"
          value={query}
        />
      </InputGroup>

      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-medium text-muted-foreground">
          {showsFeatured ? gt`Popular themes` : gt`Search results`}
        </h4>
        {results && results.length > 0 ? (
          <Select disabled={installingId !== null} value={sortBy} onValueChange={handleSortChange}>
            <SelectTrigger size="xs" variant="ghost" aria-label={gt`Sort themes`}>
              <SelectValue>
                {messages(SORT_OPTIONS.find((option) => option.value === sortBy)?.label ?? "")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {SORT_OPTIONS.map((option) => (
                <SelectItem key={option.value} hideIndicator value={option.value}>
                  {messages(option.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </div>

      <div className="sr-only" role="status">
        {isSearching
          ? gt`Searching themes…`
          : results
            ? gt`${plural(
                { count: results.length },
                {
                  one: part`${{ count: results.length }} supported theme found.`,
                  other: part`${{ count: results.length }} supported themes found.`,
                },
              )}`
            : ""}
      </div>

      {error ? <SettingsNote tone="danger">{error}</SettingsNote> : null}

      {showsFeatured ? (
        <ul className="grid gap-x-8 sm:grid-cols-2">
          {FEATURED_OPEN_VSX_THEMES.map((theme) => {
            const collectionId = openVsxCollectionId(theme.id);
            return (
              <li key={theme.id} className="flex min-w-0 items-center gap-3 py-2">
                <FeaturedThemeCircles theme={theme} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{theme.name}</p>
                  <p className="line-clamp-2 text-xs text-muted-foreground">
                    {messages(theme.description)}
                  </p>
                </div>
                <InstallButton
                  name={theme.name}
                  installing={installingId === theme.id}
                  installed={isInstalledCollection(collectionId)}
                  disabled={installingId !== null}
                  onClick={() =>
                    void handleInstall({ id: theme.id, collectionId, name: theme.name }, false)
                  }
                />
              </li>
            );
          })}
        </ul>
      ) : null}

      {isSearching && results === null ? (
        <div aria-hidden className="divide-y divide-border/60">
          {[0, 1, 2, 3].map((row) => (
            <div className="flex items-center gap-3 py-2.5" key={row}>
              <Skeleton className="size-10" shape="card" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-3.5 w-40" />
                <Skeleton className="h-3 w-64 max-w-full" />
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {results?.length === 0 ? (
        <SettingsEmpty>
          <T>No themes found. Try a broader search.</T>
        </SettingsEmpty>
      ) : null}

      {results && results.length > 0 ? (
        <div className="divide-y divide-border/60">
          {results.map((extension) => {
            return (
              <article className="flex min-w-0 items-center gap-3 py-2.5" key={extension.id}>
                <ThemeExtensionIcon key={extension.iconUrl} extension={extension} />
                <div className="min-w-0 flex-1">
                  <h4 dir="auto" className="truncate text-sm font-medium">
                    {extension.name}
                  </h4>
                  <p className="truncate text-xs text-muted-foreground">
                    {extension.publisher},{" "}
                    {gt`${plural(
                      { count: extension.downloadCount },
                      {
                        one: part`${{ formatted: downloadFormat.format(extension.downloadCount) }} download`,
                        other: part`${{ formatted: downloadFormat.format(extension.downloadCount) }} downloads`,
                      },
                    )}`}
                  </p>
                  {extension.description ? (
                    <p dir="auto" className="line-clamp-2 text-xs text-muted-foreground">
                      {extension.description}
                    </p>
                  ) : null}
                </div>
                {extension.sourceUrl ? (
                  <Button
                    aria-label={gt`View source for ${{ name: extension.name }}`}
                    render={<a href={extension.sourceUrl} rel="noreferrer" target="_blank" />}
                    size="icon-sm"
                    variant="ghost-muted"
                  >
                    {sourceLinkIcon(extension.sourceUrl)}
                  </Button>
                ) : null}
                <InstallButton
                  name={extension.name}
                  installing={installingId === extension.id}
                  installed={isInstalledCollection(extension.collectionId)}
                  disabled={installingId !== null}
                  onClick={() => void handleInstall({ ...extension, details: extension }, false)}
                />
              </article>
            );
          })}
        </div>
      ) : null}

      <AlertDialog
        open={pendingUpdate !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPendingUpdate(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Update “<Var>{pendingUpdate?.name}</Var>”?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This replaces its installed variants, including any local edits. Variants no longer
                in the extension will be removed.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              onClick={() => {
                const extension = pendingUpdate;
                setPendingUpdate(null);
                if (extension) void handleInstall(extension, true);
              }}
            >
              <T>Update theme</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}
