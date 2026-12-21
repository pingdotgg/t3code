import { Spinner } from "~/components/ui/spinner";
import { AuthFilesystemReadScope, type ProjectContentMatch } from "@t3tools/contracts";

import { plural, T, useGT, useMessages } from "gt-react";
import { memo, useRef, useState, type ReactNode } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useActiveProjectTarget, type ActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useRenderedAppearance, useTheme } from "~/hooks/useTheme";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjectContentSearch } from "~/state/queries";
import {
  contentSearchListLayout,
  groupContentMatches,
  type ContentSearchRowRange,
} from "@t3tools/client-runtime/project-content-search";
import { readEnvironmentScope } from "~/state/session";

import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle } from "../ui/toggle";
import { HighlightedSearchLine } from "./HighlightedSearchLine";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ProjectContentSearchDialogProps {
  readonly onOpenChange: (open: boolean) => void;
}

/**
 * Heights in spacing units of the list below: h-7 rows, h-8 headers, pb-2 under each file and py-2
 * around the list. Only rows near the viewport mount, since highlighting all 500 stalls the UI.
 */
const LIST_SIZES = { row: 7, header: 8, gap: 2, padding: 2 };
const ROW_SCROLL_MARGIN = 2;
const OVERSCAN = 3 * LIST_SIZES.row;
const EMPTY_RANGE: ContentSearchRowRange = { start: 0, end: 0 };

const spacing = (units: number) => ({ height: `calc(var(--spacing) * ${units})` });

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

/** The list's scroll position and size in spacing units, read from the rendered list. */
function measureList(list: HTMLElement) {
  const viewport = list.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  const unit = Number.parseFloat(getComputedStyle(list).paddingTop) / LIST_SIZES.padding;
  if (!viewport || !(unit > 0)) return null;
  const viewportStyle = getComputedStyle(viewport);
  return {
    viewport,
    scrollTop: viewport.scrollTop / unit,
    height: viewport.clientHeight / unit,
    insetTop: (Number.parseFloat(viewportStyle.scrollPaddingTop) || 0) / unit + ROW_SCROLL_MARGIN,
    insetBottom: (Number.parseFloat(viewportStyle.scrollPaddingBottom) || 0) / unit,
  };
}

const ContentSearchRow = memo(function ContentSearchRow(props: {
  readonly match: ProjectContentMatch;
  readonly resultIndex: number;
  readonly selected: boolean;
  readonly onSelectedAttach: (row: HTMLElement | null) => void;
  readonly disabled: boolean;
  readonly lineNumberWidth: string;
  readonly theme: "light" | "dark";
  readonly onHover: (resultIndex: number) => void;
  readonly onOpen: (match: ProjectContentMatch) => void;
}) {
  const { match, resultIndex } = props;
  return (
    <button
      type="button"
      ref={props.selected ? props.onSelectedAttach : undefined}
      className={cn(
        "flex h-7 w-full min-w-0 scroll-mt-2 items-center gap-3 px-3 text-left font-mono text-xs hover:bg-accent/60 disabled:pointer-events-none",
        props.selected &&
          "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
      )}
      disabled={props.disabled}
      onMouseEnter={() => props.onHover(resultIndex)}
      onClick={() => props.onOpen(match)}
    >
      <span
        className="shrink-0 text-right tabular-nums text-muted-foreground/70"
        style={{ width: props.lineNumberWidth }}
      >
        {match.lineNumber}
      </span>
      <span className="min-w-0 flex-1 truncate whitespace-pre">
        <HighlightedSearchLine match={match} path={match.path} theme={props.theme} />
      </span>
    </button>
  );
});

/** Groups and places each result array once, not on every selection change. */
function layoutResults(matches: ReadonlyArray<ProjectContentMatch>, id: number) {
  const groups = groupContentMatches(matches);
  return {
    id,
    matches,
    groups,
    layout: contentSearchListLayout(groups, LIST_SIZES),
    // Widen the line number column past five digits so numbers from 100,000 up stay inside it.
    lineNumberWidth: `max(2.5rem, ${Math.max(0, ...matches.map((match) => String(match.lineNumber).length))}ch)`,
  };
}

/** The file sections the rendered rows fall in, and the height of the sections around them. */
function groupsInRange(
  layout: ReturnType<typeof contentSearchListLayout>,
  range: ContentSearchRowRange,
) {
  const groupCount = layout.groupStarts.length - 1;
  if (range.end <= range.start) {
    return { indexes: [], before: layout.height - 2 * LIST_SIZES.padding, after: 0 };
  }
  const first = layout.groupOfPosition[range.start]!;
  const last = layout.groupOfPosition[range.end - 1]!;
  return {
    indexes: Array.from({ length: last - first + 1 }, (_, offset) => first + offset),
    before: layout.sectionTop(first) - LIST_SIZES.padding,
    after: layout.sectionTop(groupCount) - layout.sectionTop(last + 1),
  };
}

function OpenContentSearchDialog(props: {
  readonly onOpenChange: (open: boolean) => void;
  readonly target: ActiveProjectTarget;
}) {
  const { target } = props;
  const gt = useGT();
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const renderedAppearance = useRenderedAppearance();
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  // A keyboard step scrolls its row into view once; later remounts while scrolling stay put.
  const scrollPendingRef = useRef(false);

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
  const [results, setResults] = useState(() => layoutResults(matches, 0));
  const [range, setRange] = useState(EMPTY_RANGE);
  if (results.matches !== matches) {
    setResults(layoutResults(matches, results.id + 1));
    setSelectedIndex(0);
    setRange(EMPTY_RANGE);
  }
  const { groups, layout, lineNumberWidth } = results;
  const listRef = useRef<HTMLDivElement | null>(null);

  const showRange = (next: ContentSearchRowRange) => {
    if (next.start !== range.start || next.end !== range.end) setRange(next);
  };
  const showRowsInView = useStableCallback(() => {
    const measured = listRef.current ? measureList(listRef.current) : null;
    if (!measured) return;
    const { scrollTop, height } = measured;
    showRange(layout.rangeBetween(scrollTop - OVERSCAN, scrollTop + height + OVERSCAN));
  });
  // Stable, so selection renders keep one subscription; each result array mounts a new list.
  const observeList = useStableCallback((list: HTMLDivElement | null) => {
    listRef.current = list;
    const viewport = list ? measureList(list)?.viewport : undefined;
    if (!viewport) return;
    viewport.scrollTop = 0;
    showRowsInView();
    const stopObserving = observeResize(viewport, showRowsInView);
    viewport.addEventListener("scroll", showRowsInView, { passive: true });
    return () => {
      listRef.current = null;
      stopObserving();
      viewport.removeEventListener("scroll", showRowsInView);
    };
  });

  const selectFromKeyboard = (resultIndex: number) => {
    // An unchanged selection attaches no row, so it would leave the request pending.
    scrollPendingRef.current = resultIndex !== selectedIndex;
    setSelectedIndex(resultIndex);
    // Mount the rows where the selected row will scroll to, so it lands in one commit.
    const measured = listRef.current ? measureList(listRef.current) : null;
    const position = layout.positionOfResult[resultIndex];
    if (!measured || position === undefined) return;
    const scrollTop = layout.scrollTopFor(position, measured);
    const next = layout.rangeBetween(scrollTop - OVERSCAN, scrollTop + measured.height + OVERSCAN);
    showRange({
      start: Math.min(next.start, position),
      end: Math.max(next.end, position + 1),
    });
  };

  const openMatch = useStableCallback((match: ProjectContentMatch) => {
    if (!canOpenMatches || !readEnvironmentScope(target.environmentId, AuthFilesystemReadScope)) {
      return;
    }
    props.onOpenChange(false);
    useRightPanelStore.getState().openFile(target.threadRef, match.path, match.lineNumber);
  });
  const hoverMatch = useStableCallback((resultIndex: number) => {
    scrollPendingRef.current = false;
    setSelectedIndex(resultIndex);
  });
  const scrollSelectedRow = useStableCallback((row: HTMLElement | null) => {
    if (!row || !scrollPendingRef.current) return;
    scrollPendingRef.current = false;
    row.scrollIntoView({ block: "nearest" });
  });
  const fileCount = groups.length;
  const renderedGroups = groupsInRange(layout, range);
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
        className: "pe-30",
        disabled: !search.canReadFiles,
        placeholder: gt`Search in ${{ project: target.projectName }}`,
        onKeyDown: (event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "ArrowDown" && matches.length > 0) {
            event.preventDefault();
            selectFromKeyboard((selectedIndex + 1) % matches.length);
          } else if (event.key === "ArrowUp" && matches.length > 0) {
            event.preventDefault();
            selectFromKeyboard((selectedIndex - 1 + matches.length) % matches.length);
          } else if (event.key === "Enter") {
            if (!canOpenMatches) {
              event.preventDefault();
              return;
            }
            const match = matches[selectedIndex];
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
        <ScrollArea className="min-h-0 flex-1" scrollFade>
          <div className="py-2" key={results.id} ref={observeList}>
            {renderedGroups.before > 0 ? <div style={spacing(renderedGroups.before)} /> : null}
            {renderedGroups.indexes.map((groupIndex) => {
              const group = groups[groupIndex]!;
              const groupStart = layout.groupStarts[groupIndex]!;
              const from = Math.max(0, range.start - groupStart);
              const to = Math.min(group.matches.length, range.end - groupStart);
              return (
                <section className="pb-2" key={group.path}>
                  <div className="sticky top-0 z-10 flex h-8 items-center gap-2 bg-popover/95 px-3 text-xs backdrop-blur-sm">
                    <PierreEntryIcon
                      pathValue={group.path}
                      kind="file"
                      theme={resolvedTheme}
                      className="size-3.5"
                    />
                    <span className="font-medium text-foreground">{group.name}</span>
                    {group.directory ? (
                      <span className="min-w-0 truncate text-muted-foreground">
                        {group.directory}
                      </span>
                    ) : null}
                    <span className="ml-auto rounded-full bg-muted px-1.5 py-0.5 tabular-nums text-3xs text-muted-foreground">
                      {group.matches.length}
                    </span>
                  </div>
                  {from > 0 ? <div style={spacing(from * LIST_SIZES.row)} /> : null}
                  {group.matches.slice(from, to).map(({ match, resultIndex }) => (
                    <ContentSearchRow
                      key={`${match.path}:${match.lineNumber}:${resultIndex}`}
                      match={match}
                      resultIndex={resultIndex}
                      selected={resultIndex === selectedIndex}
                      onSelectedAttach={scrollSelectedRow}
                      disabled={!canOpenMatches}
                      lineNumberWidth={lineNumberWidth}
                      theme={renderedAppearance}
                      onHover={hoverMatch}
                      onOpen={openMatch}
                    />
                  ))}
                  {to < group.matches.length ? (
                    <div style={spacing((group.matches.length - to) * LIST_SIZES.row)} />
                  ) : null}
                </section>
              );
            })}
            {renderedGroups.after > 0 ? <div style={spacing(renderedGroups.after)} /> : null}
          </div>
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
      target={target}
    />
  ) : (
    <EmptyContentSearchDialog />
  );
}
