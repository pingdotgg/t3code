import { msg, part, plural, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, FolderIcon } from "lucide-react";
import { type MouseEvent, useRef, useState } from "react";

import type { CommandPaletteSearchScope } from "./CommandPalette.logic";
import type { useSortedProjectGroups } from "./CommandPaletteLookups";
import { ProjectFavicon } from "./ProjectFavicon";
import { ProjectScopeRowIcon, ProjectScopeTriggerIcon } from "./ProjectScopeIcons";
import { Button } from "./ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "./ui/combobox";
import { Toggle, ToggleGroup } from "./ui/toggle-group";

/** With a query, "All projects" drops out and only matching projects stay. */
function filterProjectScopeItems<TItem extends { readonly value: string }>(input: {
  items: readonly TItem[];
  query: string;
  matches: (item: TItem, query: string) => boolean;
}): readonly TItem[] {
  const query = input.query.trim();
  if (query.length === 0) return input.items;
  return input.items.filter((item) => item.value !== "all" && input.matches(item, query));
}

type ProjectGroup = ReturnType<typeof useSortedProjectGroups>[number];

type ScopeKey = keyof CommandPaletteSearchScope;

const RESULT_KINDS = [
  { key: "threads", label: msg("Threads") },
  { key: "messages", label: msg("Messages") },
  { key: "actions", label: msg("Actions") },
] as const satisfies ReadonlyArray<{ key: ScopeKey; label: string }>;

const THREAD_STATES = [{ key: "settled", label: msg("Settled") }] as const satisfies ReadonlyArray<{
  key: ScopeKey;
  label: string;
}>;

// A click keeps focus in the search input, so typing and arrow keys still reach it.
const keepInputFocus = (event: MouseEvent) => event.preventDefault();

function ScopeToggleGroup(props: {
  readonly label: string;
  readonly options: ReadonlyArray<{ readonly key: ScopeKey; readonly label: string }>;
  readonly scope: CommandPaletteSearchScope;
  readonly onScopeChange: (scope: CommandPaletteSearchScope) => void;
}) {
  const m = useMessages();
  return (
    <ToggleGroup
      aria-label={props.label}
      multiple
      variant="segmented"
      value={props.options.flatMap((option) => (props.scope[option.key] ? [option.key] : []))}
      onValueChange={(pressed) =>
        props.onScopeChange({
          ...props.scope,
          ...Object.fromEntries(
            props.options.map((option) => [option.key, pressed.includes(option.key)]),
          ),
        })
      }
    >
      {props.options.map((option) => (
        <Toggle key={option.key} value={option.key} onMouseDown={keepInputFocus}>
          {m(option.label)}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

const ALL_PROJECTS = "all";

function ProjectFilter(props: {
  readonly groups: ReadonlyArray<ProjectGroup>;
  readonly selectedKeys: ReadonlyArray<string>;
  readonly onSelectedKeysChange: (keys: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const filter = useComboboxFilter();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const highlightedKeyRef = useRef<string | null>(null);
  const groupByKey = new Map(props.groups.map((group) => [group.projectKey, group] as const));
  const items = [
    { value: ALL_PROJECTS, label: gt`All projects` },
    ...props.groups.map((group) => ({ value: group.projectKey, label: group.displayName })),
  ];
  const chosen = props.selectedKeys.flatMap((key) => groupByKey.get(key) ?? []);
  const toggleKey = (key: string) =>
    props.onSelectedKeysChange(
      props.selectedKeys.includes(key)
        ? props.selectedKeys.filter((candidate) => candidate !== key)
        : [...props.selectedKeys, key],
    );
  return (
    <Combobox
      items={items}
      filteredItems={filterProjectScopeItems({
        items,
        query,
        matches: (item, itemQuery) =>
          filter.contains(item, itemQuery, (candidate) => candidate.label),
      })}
      autoHighlight
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(left, right) => left.value === right.value}
      value={
        props.selectedKeys.length > 1
          ? null
          : (items.find((item) => item.value === (props.selectedKeys[0] ?? ALL_PROJECTS)) ??
            items[0]!)
      }
      onItemHighlighted={(item) => {
        highlightedKeyRef.current = item?.value ?? null;
      }}
      onValueChange={(item, eventDetails) => {
        if (!item) return;
        if (item.value === ALL_PROJECTS) {
          props.onSelectedKeysChange([]);
        } else if (eventDetails.event instanceof MouseEvent && eventDetails.event.shiftKey) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          toggleKey(item.value);
        } else {
          props.onSelectedKeysChange([item.value]);
        }
      }}
      onOpenChange={(open) => {
        if (!open) setQuery("");
      }}
    >
      <ComboboxTrigger
        ref={triggerRef}
        render={
          <Button
            variant="ghost"
            size="xs"
            className="min-w-0 shrink"
            aria-label={
              chosen.length > 0
                ? gt`Filter by project: ${{ projects: chosen.map((group) => group.displayName).join(", ") }}`
                : gt`Filter by project`
            }
            onMouseDown={keepInputFocus}
          />
        }
      >
        <ProjectScopeTriggerIcon
          projects={chosen}
          fallback={<FolderIcon />}
          className="bg-popover ring-popover"
        />
        <span className="min-w-0 max-w-32 truncate">
          {chosen.length === 0
            ? gt`All projects`
            : chosen.length === 1
              ? chosen[0]!.displayName
              : gt`${plural({ count: chosen.length }, { one: part`${{ count: chosen.length }} project`, other: part`${{ count: chosen.length }} projects` })}`}
        </span>
        <ChevronDownIcon />
      </ComboboxTrigger>
      <ComboboxPopup
        anchor={triggerRef}
        align="end"
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={() =>
          triggerRef.current?.closest('[role="dialog"]')?.querySelector("input") ?? true
        }
      >
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={query}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !(event.shiftKey && event.key === "Enter")) return;
            const key = highlightedKeyRef.current;
            if (!key || !groupByKey.has(key)) return;
            event.preventDefault();
            toggleKey(key);
          }}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>{gt`No matching projects.`}</ComboboxEmpty>
        <ComboboxList aria-multiselectable>
          {(item: (typeof items)[number]) => {
            const group = groupByKey.get(item.value) ?? null;
            const isSelected = group
              ? props.selectedKeys.includes(item.value)
              : props.selectedKeys.length === 0;
            return (
              <ComboboxItem
                key={item.value}
                hideIndicator
                selectedFill={false}
                value={item}
                aria-selected={isSelected}
              >
                <ProjectScopeRowIcon isSelected={isSelected}>
                  {group ? (
                    <ProjectFavicon project={group} className="size-4 shrink-0" />
                  ) : (
                    <FolderIcon className="size-4 shrink-0" />
                  )}
                </ProjectScopeRowIcon>
                <span className="min-w-0 truncate text-sm">{item.label}</span>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

export function CommandPaletteSearchScopeBar(props: {
  readonly scope: CommandPaletteSearchScope;
  readonly onScopeChange: (scope: CommandPaletteSearchScope) => void;
  readonly projectGroups: ReadonlyArray<ProjectGroup>;
  readonly projectKeys: ReadonlyArray<string>;
  readonly onProjectKeysChange: (keys: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 sm:flex-nowrap">
      <ScopeToggleGroup
        label={gt`Show results`}
        options={RESULT_KINDS}
        scope={props.scope}
        onScopeChange={props.onScopeChange}
      />
      <div className="flex min-w-0 items-center gap-2">
        {props.projectGroups.length > 1 ? (
          <ProjectFilter
            groups={props.projectGroups}
            selectedKeys={props.projectKeys}
            onSelectedKeysChange={props.onProjectKeysChange}
          />
        ) : null}
        <ScopeToggleGroup
          label={gt`Include threads`}
          options={THREAD_STATES}
          scope={props.scope}
          onScopeChange={props.onScopeChange}
        />
      </div>
    </div>
  );
}
