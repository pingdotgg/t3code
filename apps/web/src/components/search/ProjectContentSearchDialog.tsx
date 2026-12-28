import { Spinner } from "~/components/ui/spinner";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { ProjectContentMatch } from "@t3tools/contracts/project";

import { plural, T, useGT, useMessages } from "gt-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createStore, useStore } from "zustand";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useActiveProjectTarget, type ActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useRenderedAppearance, useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjectContentSearch } from "~/state/queries";
import {
  contentSearchFileCount,
  groupContentMatches,
} from "@t3tools/client-runtime/project-content-search";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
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

/** Syntax-highlighting all 500 result rows at once stalls the UI. */
const VISIBLE_MATCH_WINDOW = 100;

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

function ContentSearchMatchRow(props: {
  readonly match: ProjectContentMatch;
  readonly resultIndex: number;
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
      tabIndex={-1}
      ref={shouldScroll ? scrollSelectedRowIntoView : undefined}
      className={cn(
        "flex h-7 w-full min-w-0 scroll-mt-2 items-center gap-3 px-3 text-left font-mono text-xs hover:bg-accent/60 disabled:pointer-events-none",
        isSelected &&
          "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
      )}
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
}

function OpenContentSearchDialog(props: {
  readonly onOpenChange: (open: boolean) => void;
  readonly target: ActiveProjectTarget;
}) {
  const { target } = props;
  const gt = useGT();
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const messages = useMessages();
  const resultsId = useId();
  const inputId = useId();
  const resultsRef = useRef<HTMLDivElement>(null);
  const { resolvedTheme } = useTheme();
  const renderedAppearance = useRenderedAppearance();
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);

  const [visibleCount, setVisibleCount] = useState(VISIBLE_MATCH_WINDOW);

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
  const [results, setResults] = useState(() => ({ matches, selection: createSearchSelection() }));
  if (results.matches !== matches) {
    // An updater, because React Compiler caches a call without arguments made during render.
    setResults(() => ({ matches, selection: createSearchSelection() }));
    setVisibleCount(VISIBLE_MATCH_WINDOW);
  }
  const { selection } = results;
  const selectedIndex = selection.getState().index;
  const visibleMatches = matches.slice(0, visibleCount);
  const groups = groupContentMatches(visibleMatches);
  // Widen the line number column past five digits so numbers from 100,000 up stay inside it.
  const lineNumberWidth = `max(2.5rem, ${Math.max(0, ...visibleMatches.map((match) => String(match.lineNumber).length))}ch)`;
  const matchCounts = new Map<string, number>();
  for (const { path } of matches) {
    matchCounts.set(path, (matchCounts.get(path) ?? 0) + 1);
  }

  const observeLoadMoreSentinel = (sentinel: HTMLElement | null) => {
    if (!sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisibleCount((current) => current + VISIBLE_MATCH_WINDOW);
      }
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  };

  const openMatch = (match: ProjectContentMatch) => {
    if (!canOpenMatches || !readEnvironmentScope(target.environmentId, AuthFilesystemReadScope)) {
      return;
    }
    props.onOpenChange(false);
    useRightPanelStore
      .getState()
      .openFile(target.threadRef, projectPanelPath(match.path), match.lineNumber);
  };
  const selectWithKeyboard = (index: number) => {
    if (index >= visibleCount) setVisibleCount(index + VISIBLE_MATCH_WINDOW);
    selection.setState({ index, scrollIntoView: true });
  };
  const resultElementId = (resultIndex: number) => `${resultsId}-${resultIndex}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the combobox's DOM active descendant in sync with the external selection store without rerendering the dialog
  useEffect(() => {
    const input = resultsRef.current?.ownerDocument.getElementById(inputId);
    if (!input) return;
    const updateActiveDescendant = ({ index }: { readonly index: number }) => {
      const result = matches[index];
      if (result) {
        input.setAttribute("aria-activedescendant", `${resultsId}-${index}`);
      } else {
        input.removeAttribute("aria-activedescendant");
      }
    };
    updateActiveDescendant(selection.getState());
    return selection.subscribe(updateActiveDescendant);
  }, [inputId, matches, resultsId, selection]);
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
        id: inputId,
        "aria-activedescendant": matches[selectedIndex]
          ? resultElementId(selectedIndex)
          : undefined,
        "aria-controls": matches.length > 0 ? resultsId : undefined,
        className: "pe-30",
        disabled: !search.canReadFiles,
        placeholder: gt`Search in ${{ project: target.projectName }}`,
        onKeyDown: (event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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
          <div
            ref={resultsRef}
            id={resultsId}
            role="listbox"
            aria-label={gt`Search project contents`}
            className="py-2"
          >
            {groups.map((group) => (
              <section role="group" aria-label={group.path} className="pb-2" key={group.path}>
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
                    {matchCounts.get(group.path)}
                  </span>
                </div>
                {group.matches.map(({ match, resultIndex }) => (
                  <ContentSearchMatchRow
                    resultId={resultElementId(resultIndex)}
                    key={`${match.path}:${match.lineNumber}:${resultIndex}`}
                    match={match}
                    resultIndex={resultIndex}
                    groupPath={group.path}
                    lineNumberWidth={lineNumberWidth}
                    theme={renderedAppearance}
                    canOpenMatches={canOpenMatches}
                    selection={selection}
                    onOpenMatch={openMatch}
                  />
                ))}
              </section>
            ))}
            {matches.length > visibleCount ? (
              <div ref={observeLoadMoreSentinel} className="h-8" aria-hidden="true" />
            ) : null}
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
