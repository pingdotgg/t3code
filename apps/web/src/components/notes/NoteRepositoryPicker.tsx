import { useGT } from "gt-react";
import { ChevronDownIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";

const GitHubMark = getSourceControlPresentationForKind("github").Icon;
const REPOSITORY_MAX = 512;

type Choice =
  | { readonly kind: "repository"; readonly name: string }
  | { readonly kind: "typed"; readonly name: string }
  | { readonly kind: "clear" };

function choiceKey(choice: Choice) {
  return choice.kind === "clear" ? "clear" : `${choice.kind}:${choice.name}`;
}

export function NoteRepositoryPicker(props: {
  readonly value: string | null;
  readonly options: ReadonlyArray<string>;
  readonly onChange: (repository: string | null) => void;
  readonly variant: "inline" | "chip";
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const typed = query.trim().slice(0, REPOSITORY_MAX);
  const needle = typed.toLowerCase();
  const matches = props.options.filter((name) => name.toLowerCase().includes(needle));
  const choices: ReadonlyArray<Choice> = [
    ...matches.map((name): Choice => ({ kind: "repository", name })),
    ...(typed.length > 0 && !props.options.some((name) => name.toLowerCase() === needle)
      ? [{ kind: "typed", name: typed } as const]
      : []),
    ...(props.value === null ? [] : [{ kind: "clear" } as const]),
  ];
  const keys = choices.map(choiceKey);
  const label = gt("Repository");
  const shown = props.value ?? gt("No repository");

  return (
    <Combobox
      items={keys}
      filteredItems={keys}
      filter={null}
      autoHighlight
      value={null}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
      onValueChange={(key) => {
        const choice = choices.find((entry) => choiceKey(entry) === key);
        if (choice === undefined) return;
        const next = choice.kind === "clear" ? null : choice.name;
        if (next !== props.value) props.onChange(next);
        setOpen(false);
        setQuery("");
      }}
    >
      <ComboboxTrigger
        render={
          <Button
            size="xs"
            variant={props.variant === "chip" ? "outline" : "ghost-muted"}
            aria-label={gt("Repository: {repository}", { repository: shown })}
          >
            <GitHubMark aria-hidden className="size-3.5" />
            <span className="max-w-48 truncate">{shown}</span>
            {props.variant === "chip" ? <ChevronDownIcon aria-hidden /> : null}
          </Button>
        }
      />
      <ComboboxPopup align="start" side="bottom" className="w-72">
        <ComboboxSearchInput
          aria-label={label}
          placeholder={gt("owner/name")}
          value={query}
          maxLength={REPOSITORY_MAX}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxList scrollAreaClassName="max-h-72">
          {choices.length === 0 ? (
            <p className="p-2 text-xs text-muted-foreground">
              {gt("Type owner/name to add a repository.")}
            </p>
          ) : (
            choices.map((choice, index) => (
              <ComboboxItem key={keys[index]} hideIndicator index={index} value={keys[index]}>
                {choice.kind === "clear" ? (
                  <>
                    <XIcon aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{gt("No repository")}</span>
                  </>
                ) : (
                  <>
                    <GitHubMark aria-hidden className="size-3.5" />
                    <span className="min-w-0 flex-1 truncate">
                      {choice.kind === "typed"
                        ? gt("Use ''{repository}''", { repository: choice.name })
                        : choice.name}
                    </span>
                  </>
                )}
              </ComboboxItem>
            ))
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
