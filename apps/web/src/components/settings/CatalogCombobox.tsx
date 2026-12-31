import { foldSearchText } from "@t3tools/shared/path";
import { type ReactNode, useState } from "react";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  useComboboxFilter,
  useComboboxFilteredItems,
} from "../ui/combobox";
import {
  useVirtualizedCombobox,
  type VirtualizedComboboxController,
  VirtualizedComboboxList,
} from "../VirtualizedComboboxList";

// Linux speech engines list every language in every voice variant, over 13,000 entries, and
// rendering them all freezes the window. Shorter lists keep a popup as wide as their longest name.
const VIRTUALIZE_ABOVE = 500;

type CatalogEntry = { readonly id: string; readonly name: string };

function VirtualizedCatalogList({
  controller,
  searchQuery,
  selectedIndex,
  renderItem,
}: {
  controller: VirtualizedComboboxController;
  searchQuery: string;
  selectedIndex: number;
  renderItem: (entryId: string, index: number) => ReactNode;
}) {
  return (
    <VirtualizedComboboxList
      items={useComboboxFilteredItems<string>()}
      controller={controller}
      searchQuery={searchQuery}
      initialSelectedIndex={selectedIndex}
      renderItem={renderItem}
    />
  );
}

/** Searchable pick from a provider catalog, such as its models or voices, by name or id. */
export function CatalogCombobox<Entry extends CatalogEntry>({
  items,
  value,
  onChange,
  disabled = false,
  id,
  label,
  placeholder,
  empty,
  showIds = true,
}: {
  items: ReadonlyArray<Entry>;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  id?: string;
  label: string;
  placeholder: string;
  empty: ReactNode;
  /** Shows each entry's id under its name, for ids people search by, such as model slugs. */
  showIds?: boolean;
}) {
  const { contains } = useComboboxFilter();
  // Base UI resets a typed query whenever `value` changes identity, so it gets primitive ids.
  const names = new Map(items.map((entry) => [entry.id, entry.name]));
  const nameOf = (entryId: string) => names.get(entryId) ?? entryId;
  const ids = [...names.keys()];
  const virtualized = ids.length > VIRTUALIZE_ABOVE;
  const [searchQuery, setSearchQuery] = useState("");
  const controller = useVirtualizedCombobox();
  const renderItem = (entryId: string, index: number) => (
    <ComboboxItem key={entryId} value={entryId} {...(virtualized ? { index } : {})}>
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{nameOf(entryId)}</span>
        {showIds && entryId && entryId !== nameOf(entryId) && (
          <span className="truncate text-xs text-muted-foreground">{entryId}</span>
        )}
      </span>
    </ComboboxItem>
  );
  return (
    <Combobox
      items={ids}
      virtualized={virtualized}
      onInputValueChange={virtualized ? setSearchQuery : undefined}
      onItemHighlighted={(entryId, details) => {
        if (virtualized) controller.onItemHighlighted(true, entryId, details);
      }}
      itemToStringLabel={nameOf}
      filter={(entryId: string, query) => {
        // The matcher compares in the system language, where Turkish keeps I and i apart.
        const needle = foldSearchText(query);
        return (
          contains(foldSearchText(nameOf(entryId)), needle) ||
          contains(foldSearchText(entryId), needle)
        );
      }}
      value={names.has(value) ? value : null}
      onValueChange={(entryId) => onChange(entryId ?? "")}
      autoHighlight
      disabled={disabled}
    >
      <ComboboxInput id={id} aria-label={label} placeholder={placeholder} size="sm" />
      <ComboboxPopup className={virtualized ? "w-80 overflow-hidden" : undefined}>
        <ComboboxEmpty>{empty}</ComboboxEmpty>
        {virtualized ? (
          <VirtualizedCatalogList
            controller={controller}
            searchQuery={searchQuery}
            selectedIndex={ids.indexOf(value)}
            renderItem={renderItem}
          />
        ) : (
          <ComboboxList scrollAreaClassName="max-h-64">{renderItem}</ComboboxList>
        )}
      </ComboboxPopup>
    </Combobox>
  );
}
