import { manualIssueTrackerScope } from "@t3tools/client-runtime/state/issue-trackers";
import { MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES, type IssueTrackerScope } from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";

const NO_KEYS: ReadonlyArray<string> = [];

/** One open picker: the keys held at the top of the list, and the ticks not yet saved. */
interface PickerSession {
  readonly pinned: ReadonlyArray<string>;
  readonly draft: ReadonlyArray<string>;
}

/**
 * The tracker scopes one project reads: a searchable list to tick, plus a button above it that
 * adds a key the tracker did not list. Ticks are saved together when the list closes, because
 * each save re-reads the tracker and holds every picker until it returns.
 */
export function IssueTrackerScopePicker({
  scopes,
  scopeNames,
  value,
  disabled,
  label,
  onChange,
}: {
  readonly scopes: ReadonlyArray<IssueTrackerScope>;
  readonly scopeNames: ReadonlyMap<string, string>;
  readonly value: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly label: string;
  readonly onChange: (scopes: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [session, setSession] = useState<PickerSession | null>(null);
  const [query, setQuery] = useState("");
  const combobox = useVirtualizedCombobox();
  const searchRef = useRef<HTMLInputElement>(null);
  // Closing one picker starts a save that disables the rest, one of which the same click may open.
  if (open && disabled) setOpen(false);

  const nameOf = (key: string) => scopeNames.get(key) ?? key;
  const picked = session?.draft ?? value;
  const pickedSet = new Set(picked);
  const full = picked.length > MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES;

  // Picks lead the list and hold their place while it is open, so a tick never moves a row.
  const pinned = session?.pinned ?? NO_KEYS;
  const pinnedSet = new Set(pinned);
  const keys: ReadonlyArray<string> =
    session === null
      ? value
      : [...pinned, ...scopes.map((scope) => scope.key).filter((key) => !pinnedSet.has(key))];
  const needle = foldSearchText(query.trim());
  const matches =
    needle === ""
      ? keys
      : keys.filter((key) => foldSearchText(`${nameOf(key)} ${key}`).includes(needle));
  const manualKey = session === null || full ? null : manualIssueTrackerScope(keys, query);

  const addManualKey = () => {
    if (session === null || manualKey === null) return;
    setSession({
      pinned: [...session.pinned, manualKey],
      draft: [...session.draft, manualKey],
    });
    setQuery("");
    searchRef.current?.focus();
  };

  const close = () => {
    setOpen(false);
    setQuery("");
    combobox.clearHighlight();
    if (session === null) return;
    // Order counts: the first pick is where agents file, and a re-ticked pick moves last.
    const changed =
      session.draft.length !== value.length ||
      session.draft.some((key, index) => key !== value[index]);
    if (changed) onChange(session.draft);
  };

  return (
    <Combobox<string, true>
      multiple
      items={keys}
      filteredItems={matches}
      filter={null}
      autoHighlight
      virtualized
      disabled={disabled}
      open={open}
      itemToStringLabel={nameOf}
      value={[...picked]}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(open, key, eventDetails);
      }}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          close();
          return;
        }
        setSession({ pinned: value, draft: value });
        setOpen(true);
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setSession(null);
      }}
      onValueChange={(next) => {
        if (session !== null) setSession({ ...session, draft: next });
      }}
    >
      <ComboboxTrigger
        aria-label={label}
        render={<Button variant="outline" size="sm" />}
        className="w-full justify-between @min-[32rem]/settings-row:w-56"
      >
        <span className="min-w-0 flex-1 truncate text-start">
          {picked.length === 0 ? gt`Not bound` : picked.map(nameOf).join(", ")}
        </span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </ComboboxTrigger>
      <ComboboxPopup align="end" className="w-80 overflow-hidden">
        <ComboboxSearchInput
          ref={searchRef}
          placeholder={gt`Search or enter a key...`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            // Enter ticks the highlighted match. With none it would close the list, so it adds
            // the typed key instead, unless that Enter is confirming an input method's text.
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            if (matches.length > 0 || manualKey === null) return;
            event.preventBaseUIHandler();
            addManualKey();
          }}
        />
        {manualKey === null ? null : (
          <div className="flex px-1 pt-1">
            <Button
              variant="ghost"
              size="sm"
              className="min-w-0 flex-1 justify-start"
              // Keeps the caret in the search field, so typing carries on after a click.
              onMouseDown={(event) => event.preventDefault()}
              onClick={addManualKey}
            >
              <PlusIcon aria-hidden />
              <span className="min-w-0 truncate">{gt`Add ${{ key: manualKey }} by key`}</span>
            </Button>
          </div>
        )}
        <ComboboxEmpty>
          <T>No matches found.</T>
        </ComboboxEmpty>
        <VirtualizedComboboxList
          items={matches}
          controller={combobox}
          extraData={{ picked, full }}
          searchQuery={query}
          aria-multiselectable
          renderItem={(key, index) => (
            <ComboboxItem
              key={key}
              index={index}
              aria-posinset={index + 1}
              aria-setsize={matches.length}
              selectedFill={false}
              value={key}
              disabled={full && !pickedSet.has(key)}
            >
              <CheckboxMark checked={pickedSet.has(key)} />
              <span className="min-w-0 flex-1 truncate">{nameOf(key)}</span>
              {scopeNames.has(key) ? (
                <span className="shrink-0 text-xs text-muted-foreground">{key}</span>
              ) : null}
            </ComboboxItem>
          )}
        />
      </ComboboxPopup>
    </Combobox>
  );
}
