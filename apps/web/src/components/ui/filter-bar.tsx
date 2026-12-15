/**
 * FilterBar: a search box, filter pickers, removable chips for the active filters, a clear
 * action and a saved-views picker for a filterable list. It is fully controlled; the saved-view
 * model in `saved-view-model.ts` holds the pure logic. All copy comes in through `labels`.
 */
import { BookmarkIcon, ChevronDownIcon, FilterIcon, SearchIcon, XIcon } from "lucide-react";
import { useId, useState, type FormEvent } from "react";

import { Badge } from "./badge";
import { Button } from "./button";
import { Input } from "./input";
import { Menu, MenuCheckboxItem, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "./menu";
import {
  validateViewName,
  type SavedView,
  type SavedViewFilters,
  type SavedViewNameError,
} from "./saved-view-model";

export interface FilterOption {
  readonly value: string;
  readonly label: string;
}

export interface FilterDefinition {
  readonly id: string;
  readonly label: string;
  readonly options: ReadonlyArray<FilterOption>;
  /** Allow several values at once. Single-value filters replace their value. */
  readonly multiple?: boolean;
}

export interface FilterBarLabels {
  readonly searchPlaceholder: string;
  readonly searchLabel: string;
  readonly clear: string;
  /** Accessible name of a chip's remove button, e.g. "Remove Status: Open". */
  readonly removeFilter: (filterLabel: string, optionLabel: string) => string;
  readonly views: string;
  readonly saveView: string;
  readonly viewName: string;
  readonly save: string;
  readonly cancel: string;
  readonly noViews: string;
  /** Shown next to the active view when the current state differs from it. */
  readonly modified: string;
  readonly nameErrors: Record<SavedViewNameError, string>;
}

export interface FilterBarSavedViews {
  readonly views: ReadonlyArray<SavedView>;
  readonly activeViewId?: string | null;
  readonly dirty?: boolean;
  /** Called with the chosen view id. */
  readonly onSelect: (viewId: string) => void;
  /** Called with a validated, trimmed name. */
  readonly onSave: (name: string) => void;
}

export interface FilterBarProps {
  readonly filters: ReadonlyArray<FilterDefinition>;
  readonly value: SavedViewFilters;
  readonly onValueChange: (value: SavedViewFilters) => void;
  readonly search: string;
  readonly onSearchChange: (search: string) => void;
  readonly labels: FilterBarLabels;
  readonly savedViews?: FilterBarSavedViews;
}

const valuesOf = (value: SavedViewFilters, id: string): string[] => {
  const entry = value[id];
  if (entry === undefined || entry === "") return [];
  return Array.isArray(entry) ? entry : [entry];
};

function withValues(
  value: SavedViewFilters,
  definition: FilterDefinition,
  values: string[],
): SavedViewFilters {
  const { [definition.id]: _removed, ...rest } = value;
  if (values.length === 0) return rest;
  return { ...rest, [definition.id]: definition.multiple ? values : (values[0] ?? "") };
}

function FilterPicker({
  definition,
  value,
  onValueChange,
}: {
  definition: FilterDefinition;
  value: SavedViewFilters;
  onValueChange: (value: SavedViewFilters) => void;
}) {
  const selected = valuesOf(value, definition.id);
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button variant="outline" size="compact">
            <FilterIcon aria-hidden />
            {definition.label}
            {selected.length > 0 ? (
              <Badge size="sm" variant="secondary">
                {selected.length}
              </Badge>
            ) : null}
            <ChevronDownIcon aria-hidden />
          </Button>
        }
      />
      <MenuPopup align="start">
        {definition.options.map((option) => (
          <MenuCheckboxItem
            key={option.value}
            checked={selected.includes(option.value)}
            onCheckedChange={(checked) => {
              const next = definition.multiple
                ? checked
                  ? [...selected, option.value]
                  : selected.filter((entry) => entry !== option.value)
                : checked
                  ? [option.value]
                  : [];
              onValueChange(withValues(value, definition, next));
            }}
          >
            {option.label}
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function SavedViewsPicker({
  savedViews,
  labels,
}: {
  savedViews: FilterBarSavedViews;
  labels: FilterBarLabels;
}) {
  const { views, activeViewId, dirty, onSelect, onSave } = savedViews;
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const inputId = useId();
  const errorId = useId();
  const error = saving && name !== "" ? validateViewName(name, views) : null;
  const activeView = views.find((view) => view.id === activeViewId);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (validateViewName(name, views) !== null) return;
    onSave(name.trim());
    setName("");
    setSaving(false);
  };

  return (
    <div data-slot="filter-bar-views" className="flex items-center gap-1">
      <Menu>
        <MenuTrigger
          render={
            <Button variant="outline" size="compact">
              <BookmarkIcon aria-hidden />
              {activeView?.name ?? labels.views}
              {dirty && activeView ? (
                <Badge size="sm" variant="warning">
                  {labels.modified}
                </Badge>
              ) : null}
              <ChevronDownIcon aria-hidden />
            </Button>
          }
        />
        <MenuPopup align="end">
          {views.length === 0 ? (
            <div className="px-2 py-1.5 text-2xs text-muted-foreground">{labels.noViews}</div>
          ) : (
            views.map((view) => (
              <MenuCheckboxItem
                key={view.id}
                checked={view.id === activeViewId}
                onCheckedChange={() => onSelect(view.id)}
              >
                {view.name}
              </MenuCheckboxItem>
            ))
          )}
          <MenuSeparator />
          <MenuItem onClick={() => setSaving(true)}>{labels.saveView}</MenuItem>
        </MenuPopup>
      </Menu>
      {saving ? (
        <form onSubmit={submit} className="flex items-center gap-1">
          <label htmlFor={inputId} className="sr-only">
            {labels.viewName}
          </label>
          <Input
            id={inputId}
            size="compact"
            value={name}
            autoFocus
            placeholder={labels.viewName}
            aria-invalid={error !== null}
            aria-describedby={error ? errorId : undefined}
            onChange={(event) => setName(event.target.value)}
          />
          <Button type="submit" size="compact" disabled={validateViewName(name, views) !== null}>
            {labels.save}
          </Button>
          <Button
            type="button"
            size="compact"
            variant="ghost"
            onClick={() => {
              setSaving(false);
              setName("");
            }}
          >
            {labels.cancel}
          </Button>
          {error ? (
            <span id={errorId} role="alert" className="text-2xs text-destructive-foreground">
              {labels.nameErrors[error]}
            </span>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}

export function FilterBar({
  filters,
  value,
  onValueChange,
  search,
  onSearchChange,
  labels,
  savedViews,
}: FilterBarProps) {
  const chips = filters.flatMap((definition) =>
    valuesOf(value, definition.id).map((optionValue) => ({
      definition,
      optionValue,
      optionLabel:
        definition.options.find((option) => option.value === optionValue)?.label ?? optionValue,
    })),
  );
  const hasActive = chips.length > 0 || search !== "";

  return (
    <div data-slot="filter-bar" className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <div className="relative min-w-40 max-w-64 flex-1">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute start-2 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            size="compact"
            className="[&_input]:ps-7"
            value={search}
            placeholder={labels.searchPlaceholder}
            aria-label={labels.searchLabel}
            onChange={(event) => onSearchChange(event.target.value)}
          />
        </div>
        {filters.map((definition) => (
          <FilterPicker
            key={definition.id}
            definition={definition}
            value={value}
            onValueChange={onValueChange}
          />
        ))}
        {savedViews ? (
          <div className="ms-auto">
            <SavedViewsPicker savedViews={savedViews} labels={labels} />
          </div>
        ) : null}
      </div>
      {hasActive ? (
        <div data-slot="filter-bar-chips" className="flex flex-wrap items-center gap-1">
          {chips.map(({ definition, optionValue, optionLabel }) => (
            <Badge key={`${definition.id}:${optionValue}`} variant="outline" size="control">
              <span className="text-muted-foreground">{definition.label}:</span>
              {optionLabel}
              <Button
                variant="ghost-muted"
                size="icon-micro"
                aria-label={labels.removeFilter(definition.label, optionLabel)}
                onClick={() =>
                  onValueChange(
                    withValues(
                      value,
                      definition,
                      valuesOf(value, definition.id).filter((entry) => entry !== optionValue),
                    ),
                  )
                }
              >
                <XIcon aria-hidden />
              </Button>
            </Badge>
          ))}
          <Button
            variant="ghost-muted"
            size="compact"
            onClick={() => {
              onValueChange({});
              onSearchChange("");
            }}
          >
            {labels.clear}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
