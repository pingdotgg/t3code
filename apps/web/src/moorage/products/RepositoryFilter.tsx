/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { RepositoryChoice } from "@t3tools/client-runtime/moorage-repositories";
import { BookMarkedIcon, EyeOffIcon, LayersIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import {
  MenuCheckboxItem,
  MenuItem,
  MenuSearchInput,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "~/components/ui/menu";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";
import { chooseRepositories } from "./repositoryChoice";
import { useListScope, type ListScope } from "./scope";

const SEARCH_THRESHOLD = 8;

const countOf = (count: number) => `${count} ${count === 1 ? "repository" : "repositories"}`;

const keysOf = (choices: ReadonlyArray<RepositoryChoice>) => choices.map((choice) => choice.key);

function RepositoryRows({ list }: { readonly list: ListScope }) {
  const [query, setQuery] = useState("");
  const { choices, hidden } = list;
  const fixed = list.scope?.projects.length === 1;
  const searchable = choices.length > SEARCH_THRESHOLD;
  const needle = query.trim().toLowerCase();
  const shown = choices.filter((choice) => choice.name.toLowerCase().includes(needle));
  const severalHosts = new Set(choices.map((choice) => choice.host)).size > 1;
  const rows = (
    <>
      {fixed ? null : (
        <>
          <MenuCheckboxItem
            checked={hidden.length === 0}
            onCheckedChange={(next) => chooseRepositories(keysOf(choices), next)}
          >
            <span className="flex min-w-0 items-center gap-2">
              <LayersIcon aria-hidden className="size-3.5" />
              <span className="min-w-0 flex-1 truncate">Show all</span>
            </span>
          </MenuCheckboxItem>
          <MenuSeparator />
        </>
      )}
      {shown.length === 0 ? <MenuItem disabled>No matching repositories.</MenuItem> : null}
      {shown.map((choice) => {
        const { Icon } = getSourceControlPresentationForKind(choice.provider ?? "unknown");
        const forkOf =
          choice.forks.length > 0 ? `The original of ${choice.forks.join(" and ")}` : null;
        return (
          <MenuCheckboxItem
            key={choice.key}
            checked={!hidden.includes(choice.key)}
            disabled={fixed}
            onCheckedChange={(next) => chooseRepositories([choice.key], next)}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Icon aria-hidden className="size-3.5" />
              <span className="min-w-0 flex-1">
                <span className="block truncate">
                  {severalHosts ? `${choice.host}/${choice.name}` : choice.name}
                </span>
                {forkOf ? (
                  <span className="block truncate text-xs text-muted-foreground">{forkOf}</span>
                ) : null}
              </span>
            </span>
          </MenuCheckboxItem>
        );
      })}
      {fixed ? (
        <>
          <MenuSeparator />
          <MenuItem disabled>Always shown: it is chosen at the top of the page.</MenuItem>
        </>
      ) : null}
    </>
  );
  if (!searchable) return rows;
  return (
    <>
      <MenuSearchInput
        autoFocus
        render={<MenuPrimitive.Input />}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder="Search repositories"
        aria-label="Search repositories"
      />
      <MenuPrimitive.List>{rows}</MenuPrimitive.List>
    </>
  );
}

/** Which repositories the Pull requests and Issues pages read: one choice for both pages. */
export function RepositoriesSubmenu() {
  const list = useListScope();
  if (list.choices.length === 0) return null;
  const submenu = (
    <MenuSub>
      <MenuSubTrigger>
        <BookMarkedIcon aria-hidden className="size-3.5" />
        <span className="flex-1">Repositories</span>
        <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
          {list.hidden.length === 0 ? "All" : `${list.hidden.length} hidden`}
        </span>
      </MenuSubTrigger>
      <MenuSubPopup>
        <RepositoryRows list={list} />
      </MenuSubPopup>
    </MenuSub>
  );
  // A searchable submenu needs its own filter scope, as T3 Code's other searchable filters have.
  return list.choices.length > SEARCH_THRESHOLD ? (
    <MenuPrimitive.FilterProvider filter={null}>{submenu}</MenuPrimitive.FilterProvider>
  ) : (
    submenu
  );
}

export const everyRepositoryHidden = ({ choices, hidden }: ListScope) =>
  choices.length > 0 && choices.every((choice) => hidden.includes(choice.key));

/** Stands in for a list with nothing left to read. */
export function EveryRepositoryHidden({ list }: { readonly list: ListScope }) {
  const defaults = list.choices.filter((choice) => choice.shownByDefault);
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <EyeOffIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>Every repository is hidden</EmptyTitle>
        <EmptyDescription>
          Choose the ones to show under Filters, Repositories, or bring them back here.
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          variant="outline"
          onClick={() =>
            chooseRepositories(keysOf(defaults.length > 0 ? defaults : list.choices), true)
          }
        >
          {defaults.length > 0 && defaults.length < list.choices.length
            ? `Show ${defaults.length === 1 ? defaults[0]!.name : countOf(defaults.length)}`
            : "Show all repositories"}
        </Button>
      </EmptyContent>
    </Empty>
  );
}

/** The quiet line under a list that leaves repositories out. */
export function HiddenRepositories({ list }: { readonly list: ListScope }) {
  const hidden = list.choices.filter((choice) => list.hidden.includes(choice.key));
  if (hidden.length === 0) return null;
  const names = hidden.slice(0, 3).map((choice) => choice.name);
  const more = hidden.length - names.length;
  return (
    <p className="flex flex-wrap items-center justify-center gap-x-1.5 px-3 pb-2 text-xs text-muted-foreground">
      <span className="min-w-0 text-center break-words">
        {countOf(hidden.length)} hidden: {names.join(", ")}
        {more > 0 ? ` and ${more} more` : null}
      </span>
      <Button
        size="xs"
        variant="ghost-muted"
        aria-label={`Show ${countOf(hidden.length)} hidden from this list`}
        onClick={() => chooseRepositories(keysOf(hidden), true)}
      >
        {hidden.length === 1 ? "Show" : "Show all"}
      </Button>
    </p>
  );
}
