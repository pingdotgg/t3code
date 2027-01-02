import { trimAsciiWhitespace, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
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

const AUTOMATIC_ITEM = ":automatic";

export function WorktreeBaseBranchPicker({
  environmentId,
  cwd,
  value,
  onValueChange,
  startFromOrigin = false,
  onStartFromOriginChange,
  projectDefault,
  disabled = false,
  id,
}: {
  environmentId: EnvironmentId;
  cwd: string | null;
  value: string;
  onValueChange: (branch: string) => void;
  startFromOrigin?: boolean;
  onStartFromOriginChange?: (checked: boolean) => void;
  projectDefault?: { ariaLabel: string; mixed: boolean; onAutomatic: () => void };
  disabled?: boolean;
  id?: string;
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
    open && cwd !== null ? vcsEnvironment.status({ environmentId, input: { cwd } }) : null,
    hasStatusSnapshot,
  );
  const reconcileRefs = useEffectEvent(() => {
    if (cwd !== null) void refreshLocalStatusForPicker({ environmentId, input: { cwd } });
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
    cwd && value && startFromOrigin && listedSelectedRef === undefined
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd, query: value, limit: 10 },
        })
      : null,
  );
  const selectedRef =
    listedSelectedRef ?? selectedRefQuery.data?.refs.find((branch) => branch.name === value);
  const automatic = gt`Automatic`;
  const label = projectDefault
    ? projectDefault.mixed
      ? gt({ context: "values differ across targets" })`Mixed`
      : value || automatic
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
  const items = [...(projectDefault ? [AUTOMATIC_ITEM] : []), ...branchByName.keys()];
  const normalizedQuery = trimAsciiWhitespace(query).toLowerCase();
  const filteredItems = items.filter((itemValue) =>
    itemValue === AUTOMATIC_ITEM
      ? !normalizedQuery
      : shouldIncludeBranchPickerItem({
          itemValue,
          normalizedQuery,
          createBranchItemValue: null,
          checkoutPullRequestItemValue: null,
        }),
  );
  const hasNextPage = branches.data?.nextCursor != null;
  const shown = branches.refs.length;
  const total = branches.data?.totalCount ?? 0;
  const statusText =
    branches.error ??
    (hasNextPage
      ? gt`${plural(
          { total },
          {
            one: part`Showing ${{ shown }} of ${{ total }} refs`,
            other: part`Showing ${{ shown }} of ${{ total }} refs`,
          },
        )}`
      : null);
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  const selectItem = (name: string) => {
    if (projectDefault && name === AUTOMATIC_ITEM) projectDefault.onAutomatic();
    else onValueChange(name);
    handleOpenChange(false);
  };
  return (
    <BranchPicker
      items={items}
      filteredItems={filteredItems}
      value={value || (projectDefault && !projectDefault.mixed ? AUTOMATIC_ITEM : null)}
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
      notice={projectDefault && branches.data?.isRepo === false ? gt`Not a Git repository` : null}
      originControl={
        onStartFromOriginChange
          ? { checked: startFromOrigin, onCheckedChange: onStartFromOriginChange }
          : undefined
      }
      popupProps={{ align: "start", side: "bottom", className: "flex w-80 flex-col" }}
      renderItem={(name, index) => {
        if (name === AUTOMATIC_ITEM) {
          return (
            <ComboboxItem index={index} value={name} onClick={() => selectItem(name)}>
              {automatic}
            </ComboboxItem>
          );
        }
        const branch = branchByName.get(name);
        return branch ? (
          <BranchPickerRefItem
            branch={branch}
            projectCwd={cwd}
            index={index}
            onClick={() => selectItem(name)}
          />
        ) : null;
      }}
    >
      <ComboboxTrigger
        id={id}
        aria-label={projectDefault ? `${projectDefault.ariaLabel}: ${label}` : undefined}
        disabled={disabled || !cwd}
        render={<Button variant="outline" size="sm" />}
        className="w-full justify-between"
      >
        <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <MiddleTruncate value={label} className="flex-1 text-left" />
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </ComboboxTrigger>
    </BranchPicker>
  );
}
