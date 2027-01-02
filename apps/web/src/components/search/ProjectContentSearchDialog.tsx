import { Spinner } from "~/components/ui/spinner";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { ProjectContentMatch } from "@t3tools/contracts/project";

import { plural, T, useGT, useMessages } from "gt-react";
import { memo, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createStore, useStore } from "zustand";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useActiveProjectTarget, type ActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useRenderedAppearance, useTheme } from "~/hooks/useTheme";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { closeMobileSidebar } from "~/mobileSidebar";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjectContentSearch } from "~/state/queries";
import {
  contentSearchFileCount,
  groupContentMatches,
} from "@t3tools/client-runtime/project-content-search";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { readEnvironmentScope } from "~/state/session";

import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { CommandPaletteContent, type CommandPaletteInitialInput } from "../CommandPaletteContent";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle } from "../ui/toggle";
import { HighlightedSearchLine } from "./HighlightedSearchLine";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ProjectContentSearchDialogProps {
  readonly initialInput?: CommandPaletteInitialInput | undefined;
  readonly onOpenChange: (open: boolean) => void;
}

// Sizes in --spacing units, matching the h-8 header, h-7 row and pb-2 group classes below.
const LIST_PADDING = 2;
const GROUP_HEADER_HEIGHT = 8;
const GROUP_PADDING = 2;
const ROW_HEIGHT = 7;
/** Rendered rows follow the scroll position in these steps, with at least one step spare each way. */
const WINDOW_STEP = 4 * ROW_HEIGHT;
/** What the h-105 palette leaves for the list, until it is measured before the first paint. */
const INITIAL_VIEWPORT_HEIGHT = 73;

const spacing = (units: number) => `calc(var(--spacing) * ${units})`;

function SearchOptionButton(props: {
  readonly active: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          aria-label={props.label}
          disabled={props.disabled}
          pressed={props.active}
          size="segmented"
          variant="segmented"
          onMouseDown={(event) => event.preventDefault()}
          onClick={props.onClick}
        />
      }
      label={props.label}
    >
      <span className="font-mono">{props.children}</span>
    </SharedTooltipTrigger>
  );
}

function EmptyContentSearchDialog() {
  const gt = useGT();
  return (
    <CommandPaletteContent
      aria-label={gt`Search project contents`}
      escapeLabel={gt`Back`}
      footerActionLabel={gt`Open file`}
      inputProps={{ disabled: true, placeholder: gt`Search project contents…` }}
      mode="none"
      panelSize="fill"
      testId="project-content-search"
      value=""
    >
      <p className="m-auto px-6 text-center text-muted-foreground text-sm">
        <T>Open a project to search its files.</T>
      </p>
    </CommandPaletteContent>
  );
}

const scrollSelectedRowIntoView = (row: HTMLElement | null) => {
  row?.scrollIntoView({ block: "nearest" });
};

/** Kept outside React state so moving the selection renders two rows, not the whole dialog. */
const createSearchSelection = () => createStore(() => ({ index: 0, scrollIntoView: true }));

type SearchSelection = ReturnType<typeof createSearchSelection>;

/** One answer: its selection, and the place of each group and row in the full list. */
function createSearchResults(matches: ReadonlyArray<ProjectContentMatch>) {
  const rowTops: number[] = [];
  let height = LIST_PADDING;
  const groups = groupContentMatches(matches).map((group) => {
    const top = height;
    const lineCounts = new Map<number, number>();
    const rows = group.matches.map(({ match, resultIndex }, position) => {
      const occurrence = lineCounts.get(match.lineNumber) ?? 0;
      lineCounts.set(match.lineNumber, occurrence + 1);
      const topInGroup = GROUP_HEADER_HEIGHT + position * ROW_HEIGHT;
      rowTops[resultIndex] = top + topInGroup;
      return { key: `${match.lineNumber}:${occurrence}`, match, resultIndex, topInGroup };
    });
    const groupHeight = GROUP_HEADER_HEIGHT + rows.length * ROW_HEIGHT + GROUP_PADDING;
    height += groupHeight;
    return { ...group, rows, top, height: groupHeight };
  });
  return {
    matches,
    selection: createSearchSelection(),
    groups,
    rowTops,
    height: height + LIST_PADDING,
    // Widen the line number column past five digits so numbers from 100,000 up stay inside it.
    lineNumberWidth: `max(2.5rem, ${Math.max(0, ...matches.map((match) => String(match.lineNumber).length))}ch)`,
  };
}

const resultElementId = (resultsId: string, resultIndex: number) => `${resultsId}-${resultIndex}`;

/** The part of the input that follows the highlighted result. */
function ContentSearchInput({
  selection,
  resultsId,
  hasResults,
  ...props
}: ComponentProps<typeof Input> & {
  readonly selection: SearchSelection;
  readonly resultsId: string;
  readonly hasResults: boolean;
}) {
  const selectedIndex = useStore(selection, ({ index }) => index);
  return (
    <Input
      {...props}
      nativeInput
      size="lg"
      aria-controls={hasResults ? resultsId : undefined}
      aria-activedescendant={hasResults ? resultElementId(resultsId, selectedIndex) : undefined}
    />
  );
}

const ContentSearchMatchRow = memo(function ContentSearchMatchRow(props: {
  readonly match: ProjectContentMatch;
  readonly resultIndex: number;
  readonly resultCount: number;
  readonly topInGroup: number;
  readonly groupPath: string;
  readonly lineNumberWidth: string;
  readonly theme: ReturnType<typeof useRenderedAppearance>;
  readonly canOpenMatches: boolean;
  readonly selection: SearchSelection;
  readonly resultId: string;
  readonly onOpenMatch: (match: ProjectContentMatch) => void;
}) {
  const isSelected = useStore(props.selection, ({ index }) => index === props.resultIndex);
  const shouldScroll = useStore(
    props.selection,
    ({ index, scrollIntoView }) => scrollIntoView && index === props.resultIndex,
  );
  return (
    <button
      type="button"
      id={props.resultId}
      role="option"
      aria-selected={isSelected}
      aria-posinset={props.resultIndex + 1}
      aria-setsize={props.resultCount}
      tabIndex={-1}
      ref={shouldScroll ? scrollSelectedRowIntoView : undefined}
      className={cn(
        "absolute inset-x-0 flex h-7 w-full min-w-0 scroll-mt-2 items-center gap-3 px-3 text-left font-mono text-xs hover:bg-accent/60 disabled:pointer-events-none",
        isSelected &&
          "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
      )}
      style={{ top: spacing(props.topInGroup) }}
      disabled={!props.canOpenMatches}
      onMouseEnter={() => {
        props.selection.setState({ index: props.resultIndex, scrollIntoView: false });
      }}
      onClick={() => props.onOpenMatch(props.match)}
    >
      <span
        className="shrink-0 text-right tabular-nums text-muted-foreground/70"
        style={{ width: props.lineNumberWidth }}
      >
        {props.match.lineNumber}
      </span>
      <span dir="ltr" className="min-w-0 flex-1 truncate whitespace-pre">
        <HighlightedSearchLine match={props.match} path={props.groupPath} theme={props.theme} />
      </span>
    </button>
  );
});

/** The full height of the list, holding only the rows near the viewport and the selected one. */
function ContentSearchResultList(props: {
  readonly results: ReturnType<typeof createSearchResults>;
  readonly resultsId: string;
  readonly canOpenMatches: boolean;
  readonly onOpenMatch: (match: ProjectContentMatch) => void;
}) {
  const { results, resultsId } = props;
  const { selection } = results;
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const renderedAppearance = useRenderedAppearance();
  const [viewport, setViewport] = useState({ selection, top: 0, height: INITIAL_VIEWPORT_HEIGHT });
  // Each answer brings its own selection and starts at the top.
  const viewportTop = viewport.selection === selection ? viewport.top : 0;
  const isNearViewport = (top: number, size: number) =>
    top < viewportTop + viewport.height + 2 * WINDOW_STEP && top + size > viewportTop - WINDOW_STEP;
  // The input points at the selected row, so it stays mounted when scrolled away.
  const pinnedIndex = useStore(selection, ({ index }) =>
    isNearViewport(results.rowTops[index] ?? 0, ROW_HEIGHT) ? null : index,
  );

  const shownSelection = useRef<SearchSelection | null>(null);
  const followViewport = (list: HTMLElement | null) => {
    const scroller = list?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!list || !scroller) return;
    if (shownSelection.current !== selection) {
      shownSelection.current = selection;
      scroller.scrollTop = 0;
    }
    const update = () => {
      const unit = list.offsetHeight / results.height;
      if (unit === 0) return;
      const next = {
        selection,
        top: Math.floor(scroller.scrollTop / unit / WINDOW_STEP) * WINDOW_STEP,
        height: Math.ceil(scroller.clientHeight / unit),
      };
      setViewport((current) =>
        (current.selection === selection ? current.top : 0) === next.top &&
        current.height === next.height
          ? current
          : next,
      );
    };
    // Flushed so a long jump paints its rows in the same frame.
    const onScroll = () => flushSync(update);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const stopObserving = observeResize([scroller, list], update);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      stopObserving();
    };
  };

  return (
    <div
      ref={followViewport}
      id={resultsId}
      role="listbox"
      aria-label={gt`Search project contents`}
      className="relative"
      style={{ height: spacing(results.height) }}
    >
      {results.groups.map((group) => {
        const rows = group.rows.filter(
          ({ resultIndex, topInGroup }) =>
            resultIndex === pinnedIndex || isNearViewport(group.top + topInGroup, ROW_HEIGHT),
        );
        if (rows.length === 0 && !isNearViewport(group.top, group.height)) return null;
        return (
          <section
            role="group"
            aria-label={group.path}
            className="absolute inset-x-0 pb-2"
            key={group.path}
            style={{ top: spacing(group.top), height: spacing(group.height) }}
          >
            <div className="sticky top-0 z-10 flex h-8 items-center gap-2 bg-popover/95 px-3 text-xs backdrop-blur-sm">
              <PierreEntryIcon
                pathValue={group.path}
                kind="file"
                theme={resolvedTheme}
                className="size-3.5"
              />
              <span className="font-medium text-foreground">{group.name}</span>
              {group.directory ? (
                <span dir="ltr" className="min-w-0 truncate text-muted-foreground">
                  {group.directory}
                </span>
              ) : null}
              <span className="ml-auto rounded-full bg-muted px-1.5 py-0.5 tabular-nums text-3xs text-muted-foreground">
                {group.matches.length}
              </span>
            </div>
            {rows.map(({ key, match, resultIndex, topInGroup }) => (
              <ContentSearchMatchRow
                resultId={resultElementId(resultsId, resultIndex)}
                key={key}
                match={match}
                resultIndex={resultIndex}
                resultCount={results.matches.length}
                topInGroup={topInGroup}
                groupPath={group.path}
                lineNumberWidth={results.lineNumberWidth}
                theme={renderedAppearance}
                canOpenMatches={props.canOpenMatches}
                selection={selection}
                onOpenMatch={props.onOpenMatch}
              />
            ))}
          </section>
        );
      })}
    </div>
  );
}

function OpenContentSearchDialog(props: {
  readonly initialInput?: CommandPaletteInitialInput | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly target: ActiveProjectTarget;
}) {
  const { target } = props;
  const gt = useGT();
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const messages = useMessages();
  const resultsId = useId();
  const [query, setQuery] = useState(props.initialInput?.query ?? "");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);

  const search = useProjectContentSearch(
    {
      environmentId: target.environmentId,
      cwd: target.cwd,
      query,
      caseSensitive,
      wholeWord,
      useRegex,
    },
    messages,
  );
  const canOpenMatches = search.canReadFiles && !search.isPending && search.error === null;
  const matches = search.matches;
  const [results, setResults] = useState(() => createSearchResults(matches));
  if (results.matches !== matches) {
    setResults(createSearchResults(matches));
  }
  const { selection } = results;

  const openMatch = (match: ProjectContentMatch) => {
    if (!canOpenMatches || !readEnvironmentScope(target.environmentId, AuthFilesystemReadScope)) {
      return;
    }
    props.onOpenChange(false);
    closeMobileSidebar();
    useRightPanelStore
      .getState()
      .openFile(target.threadRef, projectPanelPath(match.path), match.lineNumber);
  };
  const selectWithKeyboard = (index: number) => {
    selection.setState({ index, scrollIntoView: true });
  };
  const fileCount = contentSearchFileCount(matches);
  const showSearchStatus =
    search.canReadFiles &&
    (search.hasQuery || search.isPending || search.error !== null || search.invalidRegex);

  return (
    <CommandPaletteContent
      aria-label={gt`Search file contents in ${{ project: target.projectName }}`}
      escapeLabel={gt`Back`}
      footerActionLabel={gt`Open file`}
      inputAccessory={
        <div className="absolute inset-e-2.5 top-1/2 flex shrink-0 -translate-y-1/2 items-center gap-0.5 rounded-lg border bg-muted/30 p-0.5">
          <SearchOptionButton
            active={caseSensitive}
            disabled={!search.canReadFiles}
            label={gt`Match case`}
            onClick={() => setCaseSensitive((current) => !current)}
          >
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- match-case glyph; the label carries the meaning */}
            {"Aa"}
          </SearchOptionButton>
          <SearchOptionButton
            active={wholeWord}
            disabled={!search.canReadFiles}
            label={gt`Match whole word`}
            onClick={() => setWholeWord((current) => !current)}
          >
            <span className="underline decoration-2 underline-offset-2">ab</span>
          </SearchOptionButton>
          <SearchOptionButton
            active={useRegex}
            disabled={!search.canReadFiles}
            label={gt`Use regular expression`}
            onClick={() => setUseRegex((current) => !current)}
          >
            .*
          </SearchOptionButton>
        </div>
      }
      inputProps={{
        render: (
          <ContentSearchInput
            selection={selection}
            resultsId={resultsId}
            hasResults={matches.length > 0}
          />
        ),
        className: "pe-30",
        disabled: !search.canReadFiles,
        placeholder: gt`Search in ${{ project: target.projectName }}`,
        onKeyDown: (event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
            event.preventBaseUIHandler();
            return;
          }
          const { index } = selection.getState();
          if (event.key === "ArrowDown" && matches.length > 0) {
            event.preventDefault();
            selectWithKeyboard((index + 1) % matches.length);
          } else if (event.key === "ArrowUp" && matches.length > 0) {
            event.preventDefault();
            selectWithKeyboard((index - 1 + matches.length) % matches.length);
          } else if (event.key === "Enter") {
            if (!canOpenMatches) {
              event.preventDefault();
              return;
            }
            const match = matches[index];
            if (match) {
              event.preventDefault();
              openMatch(match);
            }
          }
        },
      }}
      mode="none"
      onValueChange={setQuery}
      panelSize="fill"
      testId="project-content-search"
      pendingSelectionRef={props.initialInput?.selectionRef}
      value={query}
    >
      {showSearchStatus ? (
        <div
          aria-live="polite"
          className="flex h-9 shrink-0 items-center border-b px-3 text-xs text-muted-foreground"
        >
          {search.isPending ? (
            <span className="flex items-center gap-2">
              <Spinner size="sm" /> <T>Searching…</T>
            </span>
          ) : search.error ? (
            <span className="text-destructive">{search.error}</span>
          ) : search.invalidRegex ? (
            <span className="text-destructive">
              <T>Invalid regular expression</T>
            </span>
          ) : search.truncated ? (
            gt`${{ results: formatCount(matches.length) }}+ results in ${{ files: formatCount(fileCount) }} ${plural({ fileCount }, { one: "file", other: "files" })}`
          ) : (
            gt`${{ results: formatCount(matches.length) }} ${plural({ resultCount: matches.length }, { one: "result", other: "results" })} in ${{ files: formatCount(fileCount) }} ${plural({ fileCount }, { one: "file", other: "files" })}`
          )}
        </div>
      ) : null}

      {matches.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
          {search.isCheckingAccess
            ? gt`Checking file access…`
            : !search.canReadFiles
              ? search.error
              : !search.hasQuery
                ? gt`Type to search across your project.`
                : !search.isPending && !search.error && !search.invalidRegex
                  ? gt`No results found.`
                  : null}
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1" observeContent scrollFade>
          <ContentSearchResultList
            results={results}
            resultsId={resultsId}
            canOpenMatches={canOpenMatches}
            onOpenMatch={openMatch}
          />
        </ScrollArea>
      )}
    </CommandPaletteContent>
  );
}

export function ProjectContentSearchDialog(props: ProjectContentSearchDialogProps) {
  const target = useActiveProjectTarget();

  return target ? (
    <OpenContentSearchDialog
      key={`${target.environmentId}:${target.cwd}`}
      onOpenChange={props.onOpenChange}
      initialInput={props.initialInput}
      target={target}
    />
  ) : (
    <EmptyContentSearchDialog />
  );
}
