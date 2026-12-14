import { useState, type ComponentProps } from "react";

import {
  Autocomplete,
  AutocompleteInput,
  AutocompleteItem,
  AutocompletePopup,
} from "../ui/autocomplete";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";

function nameParts(model: string) {
  return model
    .slice(model.lastIndexOf("/") + 1)
    .toLowerCase()
    .split(/[-_.\s]+/);
}

function relatedModels(models: readonly string[], source: string) {
  if (!source) return models;
  const parts = nameParts(source);
  return models
    .filter((model) => model !== source)
    .map((model) => {
      const candidate = nameParts(model);
      let shared = 0;
      while (shared < parts.length && parts[shared] === candidate[shared]) shared++;
      return { model, shared, length: candidate.length };
    })
    .sort((a, b) => b.shared - a.shared || (a.shared ? a.length - b.length : 0))
    .map(({ model }) => model);
}

export function UsageModelInput({
  models,
  source,
  value,
  onValueChange,
  disabled,
  ...input
}: Pick<
  ComponentProps<typeof AutocompleteInput>,
  "aria-label" | "aria-invalid" | "placeholder" | "disabled" | "ref"
> & {
  readonly models: readonly string[];
  readonly source?: string;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const combobox = useVirtualizedCombobox();
  const ranked = open ? relatedModels(models, source?.trim() ?? "") : [];
  const terms = query.toLowerCase().split(/\s+/);
  const matches = query
    ? ranked.filter((model) => {
        const name = model.toLowerCase();
        return terms.every((term) => name.includes(term));
      })
    : ranked;

  return (
    <Autocomplete
      mode="none"
      virtualized
      onItemHighlighted={(model, details) => combobox.onItemHighlighted(open, model, details)}
      openOnInputClick
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          combobox.clearHighlight();
          setQuery("");
        }
      }}
      items={matches}
      disabled={disabled}
      value={value}
      onValueChange={(next, details) => {
        if (details.reason === "input-change") setQuery(next);
        onValueChange(next);
      }}
    >
      <AutocompleteInput
        {...input}
        size="compact"
        showTrigger
        autoComplete="off"
        spellCheck={false}
      />
      {matches.length > 0 ? (
        <AutocompletePopup className="w-80" collisionAvoidance={{ side: "none", align: "shift" }}>
          <div className="flex min-h-0 max-h-60 flex-col">
            <VirtualizedComboboxList
              items={matches}
              controller={combobox}
              searchQuery={query}
              estimatedItemSize={28}
              renderItem={(model, index) => (
                <AutocompleteItem key={model} index={index} value={model}>
                  <span className="font-mono text-xs whitespace-normal break-all">{model}</span>
                </AutocompleteItem>
              )}
            />
          </div>
        </AutocompletePopup>
      ) : null}
    </Autocomplete>
  );
}
