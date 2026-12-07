import { trimAsciiWhitespace, type EnvironmentId } from "@t3tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import { useGT, useMessages, plural, part } from "gt-react";
import { ChevronDownIcon, GitBranchIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { usePaginatedBranches } from "../state/queries";
import { useEnvironmentQuery, useEnvironmentQuerySelector } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { BranchPicker, BranchPickerRefItem } from "./BranchPicker";
import {
  resolveBranchTriggerLabel,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
} from "./BranchToolbar.logic";
import { MiddleTruncate } from "./ui/middle-truncate";
import { Button } from "./ui/button";
import { ComboboxItem, ComboboxTrigger } from "./ui/combobox";

const hasStatusSnapshot = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag !== "Initial";

// Refs cannot contain NUL, so these item values never collide with a ref name.
const DEFAULT_ITEM_VALUE = "\u0000default";
const CUSTOM_ITEM_PREFIX = "\u0000custom:";

export function WorktreeBaseBranchPicker({
  environmentId,
  cwd,
  value,
  onValueChange,
  startFromOrigin,
  onStartFromOriginChange,
  defaultOption,
  allowCustomRef = false,
  emptyLabel,
  disabled = false,
  id,
  "aria-label": ariaLabel,
}: {
  environmentId: EnvironmentId | null;
  cwd: string | null;
  value: string;
  onValueChange: (branch: string) => void;
  startFromOrigin: boolean;
  /** Omit when the start-from-remote choice is edited elsewhere. */
  onStartFromOriginChange?: (checked: boolean) => void;
  /** Lists an item that selects the empty value; its badge names the default ref. */
  defaultOption?: { label: string };
  /** Lets a typed name be used as is, for a tag, a commit, or a ref outside the list. */
  allowCustomRef?: boolean;
  /** Shows the ref name as is, and this label while the value is empty. */
  emptyLabel?: string;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  if (disabled && open) {
    setOpen(false);
    setQuery("");
  }
  const refreshLocalStatusForPicker = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  // Status events carry the refs revision, so a fetch while the menu is open reloads its refs.
  const statusReady = useEnvironmentQuerySelector(
    open && environmentId !== null && cwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd } })
      : null,
    hasStatusSnapshot,
  );
  const reconcileRefs = useEffectEvent(() => {
    if (environmentId !== null && cwd !== null) {
      void refreshLocalStatusForPicker({ environmentId, input: { cwd } });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a fetch before the status stream's first snapshot becomes its baseline, so reconcile refs once that snapshot exists
  useEffect(() => {
    if (statusReady) reconcileRefs();
  }, [statusReady]);
  const branches = usePaginatedBranches(
    {
      environmentId,
      cwd: open ? cwd : null,
      query: sanitizeNewRefName(query),
    },
    messages,
  );
  const listedSelectedRef = value
    ? branches.refs.find((branch) => branch.name === value)
    : undefined;
  const selectedRefQuery = useEnvironmentQuery(
    environmentId && cwd && value && startFromOrigin && listedSelectedRef === undefined
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd, query: value, limit: 10 },
        })
      : null,
  );
  const selectedRef =
    listedSelectedRef ?? selectedRefQuery.data?.refs.find((branch) => branch.name === value);
  const label =
    emptyLabel !== undefined
      ? value || emptyLabel
      : resolveBranchTriggerLabel(
          {
            activeWorktreePath: null,
            effectiveEnvMode: "worktree",
            resolvedActiveBranch: value || null,
            resolvedActiveBranchIsRemote: selectedRef ? selectedRef.isRemote === true : null,
            startFromOrigin,
          },
          messages,
        );
  const branchByName = new Map(branches.refs.map((branch) => [branch.name, branch]));
  const defaultRefName = branches.refs.find((branch) => branch.isDefault)?.name;
  const trimmedQuery = trimAsciiWhitespace(query);
  const normalizedQuery = trimmedQuery.toLowerCase();
  const refItems = [...branchByName.keys()];
  const defaultItems = defaultOption && trimmedQuery === "" ? [DEFAULT_ITEM_VALUE] : [];
  const customRefItemValue =
    allowCustomRef && trimmedQuery !== "" && !branchByName.has(trimmedQuery)
      ? `${CUSTOM_ITEM_PREFIX}${trimmedQuery}`
      : null;
  const customItems = customRefItemValue ? [customRefItemValue] : [];
  const items = [...defaultItems, ...refItems, ...customItems];
  const filteredItems = [
    ...defaultItems,
    ...refItems.filter((itemValue) =>
      shouldIncludeBranchPickerItem({
        itemValue,
        normalizedQuery,
        createBranchItemValue: null,
        checkoutPullRequestItemValue: null,
      }),
    ),
    ...customItems,
  ];
  const hasNextPage = branches.data?.nextCursor != null;
  const shown = branches.refs.length;
  const total = branches.data?.totalCount ?? 0;
  const statusText = !cwd
    ? gt`Choose a project to list its branches.`
    : (branches.error ??
      (branches.isLoadingFirstPage
        ? gt`Loading refs...`
        : branches.isFetchingNextPage
          ? gt`Loading more refs...`
          : hasNextPage
            ? gt`${plural(
                { total },
                {
                  one: part`Showing ${{ shown }} of ${{ total }} refs`,
                  other: part`Showing ${{ shown }} of ${{ total }} refs`,
                },
              )}`
            : null));
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  const selectItem = (itemValue: string) => {
    if (itemValue === DEFAULT_ITEM_VALUE) onValueChange("");
    else if (itemValue.startsWith(CUSTOM_ITEM_PREFIX))
      onValueChange(itemValue.slice(CUSTOM_ITEM_PREFIX.length));
    else onValueChange(itemValue);
    handleOpenChange(false);
  };
  return (
    <BranchPicker
      items={items}
      filteredItems={filteredItems}
      value={value || (defaultOption ? DEFAULT_ITEM_VALUE : null)}
      query={query}
      onQueryChange={setQuery}
      open={open}
      onOpenChange={handleOpenChange}
      onSelectItem={selectItem}
      hasNextPage={hasNextPage}
      isFetchingNextPage={branches.isFetchingNextPage}
      onLoadNext={branches.loadNext}
      statusText={statusText}
      isLoadingRefs={branches.isLoadingFirstPage}
      originControl={
        onStartFromOriginChange
          ? { checked: startFromOrigin, onCheckedChange: onStartFromOriginChange }
          : undefined
      }
      popupProps={{ align: "start", side: "bottom", className: "flex w-80 flex-col" }}
      renderItem={(itemValue, index) => {
        if (defaultOption && itemValue === DEFAULT_ITEM_VALUE) {
          return (
            <ComboboxItem
              hideIndicator
              key={itemValue}
              index={index}
              value={itemValue}
              onClick={() => selectItem(itemValue)}
            >
              <div className="flex w-full min-w-0 items-center justify-between gap-2">
                <span className="truncate">{defaultOption.label}</span>
                {defaultRefName && (
                  <span className="shrink-0 text-3xs text-muted-foreground/45">
                    {defaultRefName}
                  </span>
                )}
              </div>
            </ComboboxItem>
          );
        }
        if (customRefItemValue && itemValue === customRefItemValue) {
          return (
            <ComboboxItem
              hideIndicator
              key={itemValue}
              index={index}
              value={itemValue}
              onClick={() => selectItem(itemValue)}
            >
              <span className="truncate">{gt`Use "${{ ref: trimmedQuery }}"`}</span>
            </ComboboxItem>
          );
        }
        const branch = branchByName.get(itemValue);
        return branch ? (
          <BranchPickerRefItem
            branch={branch}
            projectCwd={cwd}
            index={index}
            onClick={() => selectItem(branch.name)}
          />
        ) : null;
      }}
    >
      <ComboboxTrigger
        id={id}
        aria-label={ariaLabel}
        disabled={disabled || (!cwd && !allowCustomRef)}
        render={<Button variant="outline" size="sm" />}
        className="w-full justify-between "
      >
        <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <MiddleTruncate value={label} className="flex-1 text-left" />
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </ComboboxTrigger>
    </BranchPicker>
  );
}
