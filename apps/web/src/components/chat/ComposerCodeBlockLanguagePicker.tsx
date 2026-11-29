import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import {
  CODE_BLOCK_LANGUAGES,
  type CodeBlockLanguage,
  codeLanguageEntry,
  codeLanguageLabel,
} from "~/composer-code-languages";
import { syntheticFileNameForLanguageId } from "~/pierre-icons";

import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { PierreEntryIcon } from "./PierreEntryIcon";

function LanguageIcon(props: { language: string; theme: "light" | "dark" }) {
  const fileName = props.language ? syntheticFileNameForLanguageId(props.language) : "file.txt";
  return (
    <PierreEntryIcon pathValue={fileName} kind="file" theme={props.theme} className="size-3.5" />
  );
}

export function ComposerCodeBlockLanguagePicker(props: {
  language: string;
  theme: "light" | "dark";
  disabled: boolean;
  onChange: (language: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [query, setQuery] = useState("");
  const current = codeLanguageEntry(props.language)?.id ?? props.language;
  const languages = CODE_BLOCK_LANGUAGES.map((entry) => ({
    ...entry,
    label: messages(entry.label),
  }));
  const items: CodeBlockLanguage[] = languages.some((entry) => entry.id === current)
    ? languages
    : [{ id: current, label: current }, ...languages];
  const needle = query.trim().toLowerCase();
  const aliasId = !needle || needle in Object.prototype ? undefined : codeLanguageEntry(needle)?.id;
  const filteredItems = needle
    ? items.filter(
        (entry) =>
          entry.id === aliasId ||
          entry.label.toLowerCase().includes(needle) ||
          entry.id.includes(needle),
      )
    : items;
  const aliasIndex =
    aliasId === undefined ? -1 : filteredItems.findIndex((entry) => entry.id === aliasId);
  if (aliasIndex > 0) filteredItems.unshift(...filteredItems.splice(aliasIndex, 1));
  const selected = items.find((entry) => entry.id === current) ?? null;

  return (
    <span className="-ml-1.5 flex min-w-0">
      <Combobox
        items={items}
        filteredItems={filteredItems}
        autoHighlight
        itemToStringLabel={(entry) => entry.label}
        isItemEqualToValue={(a, b) => a.id === b.id}
        value={selected}
        onOpenChange={(open) => {
          if (!open) setQuery("");
        }}
        onValueChange={(entry) => {
          if (entry && entry.id !== current) props.onChange(entry.id);
        }}
      >
        <ComboboxTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              disabled={props.disabled}
              aria-label={gt("Code language: {language}", {
                language: codeLanguageLabel(props.language, messages),
              })}
            />
          }
        >
          <LanguageIcon language={current} theme={props.theme} />
          <span className="max-w-40 truncate">{codeLanguageLabel(props.language, messages)}</span>
          <ChevronDownIcon className="opacity-60" />
        </ComboboxTrigger>
        <ComboboxPopup align="start" className="w-56">
          <ComboboxSearchInput
            aria-label={gt("Search languages")}
            placeholder={gt("Search languages")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <ComboboxEmpty>
            <T>No matching languages.</T>
          </ComboboxEmpty>
          <ComboboxList>
            {(entry: CodeBlockLanguage) => (
              <ComboboxItem key={entry.id || "plain"} value={entry}>
                <LanguageIcon language={entry.id} theme={props.theme} />
                <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                {entry.id === current ? <CheckIcon className="ml-auto" /> : null}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
    </span>
  );
}
