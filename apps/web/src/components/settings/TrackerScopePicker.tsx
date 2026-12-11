import { T, useGT } from "gt-react";

import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { CheckboxMark } from "../ui/checkbox";
import { SelectButton } from "../ui/select";

export interface TrackerScopeOption {
  readonly key: string;
  readonly name: string;
  readonly addable: boolean;
}

/**
 * A multi-select for a tracker's scopes that filters as the user types. Tracker instances can
 * offer thousands of project keys; filtering narrows the list instead of scrolling it.
 */
export function TrackerScopePicker({
  options,
  value,
  onValueChange,
  onQueryChange,
  query,
  disabled,
  searching,
  scopeNoun,
  ariaLabel,
}: {
  readonly options: ReadonlyArray<TrackerScopeOption>;
  readonly value: ReadonlyArray<string>;
  readonly onValueChange: (next: ReadonlyArray<string>) => void;
  /** Free text the parent feeds to the tracker's server-side search. */
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly disabled: boolean;
  /** The server-side search for the current query has not answered yet. */
  readonly searching?: boolean | undefined;
  /** What the tracker calls one entry, such as "project" on Jira or "team" on Linear. */
  readonly scopeNoun: string;
  readonly ariaLabel: string;
}) {
  const gt = useGT();
  const allKeys = options.map((scope) => scope.key);
  const query_ = query.trim().toLowerCase();
  const visible =
    query_.length === 0
      ? options
      : options.filter(
          (scope) =>
            scope.name.toLowerCase().includes(query_) || scope.key.toLowerCase().includes(query_),
        );
  const label =
    value.length === 0
      ? gt`Not bound`
      : value.map((key) => options.find((scope) => scope.key === key)?.name ?? key).join(", ");

  return (
    <Combobox
      multiple
      items={allKeys}
      filteredItems={visible.map((scope) => scope.key)}
      // Rendering every match is deliberate; filtering is the narrowing mechanism, not a cap.
      filter={null}
      autoHighlight
      value={[...value]}
      onValueChange={(next) => onValueChange(next)}
      disabled={disabled}
    >
      <ComboboxTrigger
        render={<SelectButton size="sm" className="w-full @min-[32rem]/settings-row:w-56" />}
        aria-label={ariaLabel}
      >
        {label}
      </ComboboxTrigger>
      <ComboboxPopup align="end" side="bottom" className="w-72">
        <ComboboxSearchInput
          aria-label={gt`Search ${{ scope: scopeNoun }}s`}
          placeholder={gt`Search ${{ scope: scopeNoun }}s…`}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
        />
        <ComboboxList scrollAreaClassName="max-h-72">
          {visible.length === 0 ? (
            <ComboboxEmpty>
              {searching === true ? <T>Searching…</T> : <T>No matches.</T>}
            </ComboboxEmpty>
          ) : (
            visible.map((scope) => {
              const selected = value.includes(scope.key);
              return (
                <ComboboxItem
                  key={scope.key}
                  value={scope.key}
                  hideIndicator
                  selectedFill={false}
                  // A scope that is no longer addable stays pickable only while it is picked.
                  disabled={!scope.addable && !selected}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <CheckboxMark checked={selected} />
                    <span className="min-w-0 truncate">
                      {scope.name} ({scope.key})
                    </span>
                  </span>
                </ComboboxItem>
              );
            })
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
