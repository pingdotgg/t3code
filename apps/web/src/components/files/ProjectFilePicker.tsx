import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react";
import type { LegendListRef } from "@legendapp/list/react";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import type { MessageResolver } from "~/i18n/messages";

import { useActiveProjectTarget, type ActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useDelayedStatus } from "~/hooks/useDelayedStatus";
import { useTheme } from "~/hooks/useTheme";
import { useRightPanelStore } from "~/rightPanelStore";
import { primaryServerKeybindingsAtom } from "~/state/server";

import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { Spinner } from "../ui/spinner";
import { CommandPaletteContent } from "../CommandPaletteContent";
import {
  buildCommandPaletteRows,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "../CommandPalette.logic";
import {
  CommandPaletteVirtualizedResults,
  scrollCommandPaletteRowIntoView,
} from "../CommandPaletteResults";
import {
  getProjectFilePickerMatches,
  groupMatchRanges,
  PROJECT_FILE_PICKER_RESULT_LIMIT,
} from "./ProjectFilePicker.logic";
import { useProjectFilePickerQuery } from "./projectFilesQueryState";

interface ProjectFilePickerProps {
  readonly setOpen: (open: boolean) => void;
}

function HighlightedFuzzyText(props: {
  readonly active: boolean;
  readonly indices: ReadonlyArray<number>;
  readonly value: string;
}) {
  if (!props.active) return props.value;

  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of groupMatchRanges(props.indices)) {
    if (cursor < start) parts.push(props.value.slice(cursor, start));
    parts.push(
      <strong className="font-semibold text-foreground" key={start}>
        {props.value.slice(start, end)}
      </strong>,
    );
    cursor = end;
  }
  if (cursor < props.value.length) parts.push(props.value.slice(cursor));

  return <span className="text-muted-foreground">{parts}</span>;
}

function getPendingMessage(query: string, resolve: MessageResolver): string {
  return query.trim().length > 0
    ? resolve(msg("Searching workspace files…"))
    : resolve(msg("Indexing workspace files…"));
}

function getEmptyStateMessage(
  query: string,
  error: string | null,
  isPending: boolean,
  resolve: MessageResolver,
): string {
  if (error) return error;
  if (isPending) return getPendingMessage(query, resolve);
  return query.trim().length > 0
    ? resolve(msg("No matching files."))
    : resolve(msg("No files found."));
}

function EmptyProjectFilePicker() {
  const gt = useGT();
  return (
    <CommandPaletteContent
      aria-label={gt`File picker`}
      escapeLabel={gt({ context: "button, leaves the file picker" })`Back`}
      footerActionLabel={gt`Open file`}
      inputProps={{ disabled: true, placeholder: gt`Search files…` }}
      mode="none"
      testId="project-file-picker"
      value=""
    >
      <div className="py-10 text-center text-sm text-muted-foreground">
        <T>Open a project to search its files.</T>
      </div>
    </CommandPaletteContent>
  );
}

function useFileItems(target: ActiveProjectTarget, query: string, messages: MessageResolver) {
  const result = useProjectFilePickerQuery(
    target.environmentId,
    target.cwd,
    query,
    PROJECT_FILE_PICKER_RESULT_LIMIT,
    undefined,
    messages,
  );
  const { resolvedTheme } = useTheme();
  const matches = getProjectFilePickerMatches(result.entries, result.matchedQuery);
  const hasMatchedQuery = /\S/.test(result.matchedQuery);
  const items: CommandPaletteActionItem[] = matches.map((match) => ({
    kind: "action",
    value: `file:${match.path}`,
    searchTerms: [match.name, match.path],
    title: (
      <HighlightedFuzzyText
        active={hasMatchedQuery}
        value={match.name}
        indices={match.nameMatchIndices}
      />
    ),
    description: (
      <HighlightedFuzzyText
        active={hasMatchedQuery}
        value={match.path}
        indices={match.pathMatchIndices}
      />
    ),
    icon: <PierreEntryIcon pathValue={match.path} kind="file" theme={resolvedTheme} />,
    run: async () => {
      useRightPanelStore.getState().openFile(target.threadRef, match.path);
    },
  }));
  return { result, items };
}

function OpenProjectFilePicker(props: ProjectFilePickerProps & { target: ActiveProjectTarget }) {
  const { target } = props;
  const gt = useGT();
  const messages = useMessages();
  const [query, setQuery] = useState("");
  const [highlightedItemValue, setHighlightedItemValue] = useState<string | null>(null);
  const listRef = useRef<LegendListRef | null>(null);
  // Kept in its own hook so the compiler reuses the rows while only the highlight or status changes.
  const { result, items } = useFileItems(target, query, messages);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const resultRows = buildCommandPaletteRows(
    items.length > 0 ? [{ value: "project-files", label: target.projectName, items }] : [],
  );

  const hasPendingKeptRows = result.isPending && items.length > 0;
  const shownPendingKeptRows = useDelayedStatus(
    "project-file-picker",
    hasPendingKeptRows ? true : null,
    150,
  );
  const isSearchingKeptRows = hasPendingKeptRows && shownPendingKeptRows !== null;
  // Kept rows never re-trigger the primitive's auto-highlight event, so default to the first row.
  const activeItemValue = isSearchingKeptRows
    ? null
    : items.some((item) => item.value === highlightedItemValue)
      ? highlightedItemValue
      : (items[0]?.value ?? null);

  const emptyStateMessage = getEmptyStateMessage(query, result.error, result.isPending, messages);

  // Kept rows answer the earlier query, so nothing opens until the new results arrive.
  function executeItem(item: CommandPaletteActionItem | CommandPaletteSubmenuItem | null) {
    if (item?.kind !== "action" || result.isPending) return;
    props.setOpen(false);
    void item.run();
  }

  // Virtualization may unmount the highlighted row; handle Enter here instead of Base UI's click.
  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Base UI ignores modified Enter too.
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
    // Confirming an IME candidate must not open a file.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    executeItem(items.find((item) => item.value === activeItemValue) ?? null);
  }

  return (
    <CommandPaletteContent
      aria-label={gt`File picker`}
      autoHighlight="always"
      escapeLabel={gt({ context: "button, leaves the file picker" })`Back`}
      footerActionLabel={isSearchingKeptRows ? undefined : gt`Open file`}
      footerTrailing={
        isSearchingKeptRows ? (
          <span className="flex items-center gap-1.5 text-xs">
            <Spinner size="xs" tone="muted" />
            {getPendingMessage(query, messages)}
          </span>
        ) : null
      }
      inputProps={{ placeholder: gt`Search files…`, onKeyDown: handleKeyDown }}
      mode="none"
      items={resultRows.itemValues}
      virtualized
      onItemHighlighted={(value, eventDetails) => {
        setHighlightedItemValue(typeof value === "string" ? value : null);
        const rowIndex = resultRows.rowIndexByItemIndex[eventDetails.index];
        if (eventDetails.reason !== "pointer" && rowIndex !== undefined) {
          scrollCommandPaletteRowIntoView(listRef.current, rowIndex, eventDetails.index === 0);
        }
      }}
      onValueChange={(value) => {
        setHighlightedItemValue(null);
        setQuery(value);
        scrollCommandPaletteRowIntoView(listRef.current, 0, true);
      }}
      panelSize="tall-list"
      testId="project-file-picker"
      value={query}
    >
      <CommandPaletteVirtualizedResults
        rows={resultRows.rows}
        listRef={listRef}
        highlightedItemValue={activeItemValue}
        isActionsOnly={false}
        keybindings={keybindings}
        onExecuteItem={executeItem}
        emptyStateMessage={emptyStateMessage}
      />
    </CommandPaletteContent>
  );
}

export function ProjectFilePicker(props: ProjectFilePickerProps) {
  const target = useActiveProjectTarget();

  if (!target) {
    return <EmptyProjectFilePicker />;
  }

  return <OpenProjectFilePicker setOpen={props.setOpen} target={target} />;
}
