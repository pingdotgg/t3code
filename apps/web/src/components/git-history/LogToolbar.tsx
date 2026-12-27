import type { GitHistoryRepository } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowDownToLineIcon,
  ArrowUpFromLineIcon,
  DownloadIcon,
  PanelLeftOpenIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useRef } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stripRefPrefix } from "./fileTreeModel";
import type { GitTimeField } from "./gitTimestamp";
import {
  AuthorFilterPill,
  BranchFilterPill,
  DateFilterPill,
  GoToRevisionPopover,
  PathFilterPill,
} from "./LogFilterPills";

export type LogFilterField = "query" | "author" | "path" | "since" | "until";
export type LogFilters = Partial<Record<LogFilterField, string>>;

export interface LogPresentationSettings {
  readonly smartDate: boolean;
  readonly timeField: GitTimeField;
  readonly showDiffPreview: boolean;
}

export function buildLogQueryFilters({ since, until, ...rest }: LogFilters) {
  return {
    ...rest,
    ...(since ? { since: Math.floor(new Date(`${since}T00:00:00`).getTime() / 1000) } : {}),
    ...(until ? { until: Math.floor(new Date(`${until}T23:59:59`).getTime() / 1000) } : {}),
  };
}

const HEX_SHA_RE = /^[0-9a-fA-F]{7,64}$/;

interface LogToolbarProps {
  readonly repository: GitHistoryRepository;
  readonly branchesCollapsed: boolean;
  readonly onExpandBranches: () => void;
  readonly selectedBranch: string;
  readonly onSelectBranch: (refName: string) => void;
  readonly filters: LogFilters;
  readonly onChangeFilters: (next: LogFilters) => void;
  readonly onLocateRevision: (target: string) => void;
  readonly canFetch: boolean;
  readonly fetchPending: boolean;
  readonly onFetch: (remote: string) => void;
  readonly canMutate: boolean;
  readonly mutationPending: boolean;
  readonly onPull: () => void;
  readonly onPush: () => void;
  readonly onRefresh: () => void;
  readonly presentation: LogPresentationSettings;
  readonly onChangePresentation: (next: LogPresentationSettings) => void;
}

export function LogToolbar(props: LogToolbarProps) {
  const gt = useGT();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const updateFilter = (patch: Partial<LogFilters>) => {
    const next: LogFilters = { ...props.filters };
    for (const key of Object.keys(patch) as LogFilterField[]) {
      const value = patch[key]?.trim();
      if (value) next[key] = value;
      else delete next[key];
    }
    props.onChangeFilters(next);
  };

  const removeField = (field?: LogFilterField) => {
    if (!field) {
      if (searchInputRef.current) searchInputRef.current.value = "";
      props.onChangeFilters({});
      return;
    }
    const next = { ...props.filters };
    delete next[field];
    if (field === "query" && searchInputRef.current) searchInputRef.current.value = "";
    props.onChangeFilters(next);
  };

  return (
    <div className="flex shrink-0 flex-col border-b bg-background">
      <form
        className="flex min-w-0 items-center gap-1 px-2 py-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          const raw = searchInputRef.current?.value.trim() ?? "";
          if (HEX_SHA_RE.test(raw)) {
            props.onLocateRevision(raw.toLowerCase());
            if (props.filters.query) updateFilter({ query: "" });
            return;
          }
          updateFilter({ query: raw });
        }}
      >
        {props.branchesCollapsed ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Show Branches Pane")}
                onClick={props.onExpandBranches}
              />
            }
            label={gt("Show Branches Pane")}
          >
            <PanelLeftOpenIcon aria-hidden />
          </SharedTooltipTrigger>
        ) : null}

        <div className="min-w-28 flex-1">
          <Input
            ref={searchInputRef}
            nativeInput
            size="sm"
            name="query"
            type="search"
            defaultValue={props.filters.query ?? ""}
            aria-label={gt("Text or Hash")}
            placeholder={gt("Text or Hash")}
          />
        </div>

        <BranchFilterPill
          repository={props.repository}
          selectedBranch={props.selectedBranch}
          onSelectBranch={props.onSelectBranch}
        />
        <AuthorFilterPill
          repository={props.repository}
          author={props.filters.author ?? ""}
          onApply={(author) => updateFilter({ author })}
        />
        <DateFilterPill
          since={props.filters.since ?? ""}
          until={props.filters.until ?? ""}
          onApply={(since, until) => updateFilter({ since, until })}
        />
        <PathFilterPill
          path={props.filters.path ?? ""}
          onApply={(path) => updateFilter({ path })}
        />
        <GoToRevisionPopover repository={props.repository} onLocate={props.onLocateRevision} />

        <span className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden />

        <RemoteActionButtons
          repository={props.repository}
          canFetch={props.canFetch}
          fetchPending={props.fetchPending}
          onFetch={props.onFetch}
          canMutate={props.canMutate}
          mutationPending={props.mutationPending}
          onPull={props.onPull}
          onPush={props.onPush}
          onRefresh={props.onRefresh}
        />

        <PresentationSettingsMenu
          presentation={props.presentation}
          onChange={props.onChangePresentation}
        />
      </form>

      <AppliedFilterChips
        filters={props.filters}
        selectedBranch={props.selectedBranch}
        onClearBranch={() => props.onSelectBranch("")}
        onRemove={removeField}
      />
    </div>
  );
}

function RemoteActionButtons(props: {
  readonly repository: GitHistoryRepository;
  readonly canFetch: boolean;
  readonly fetchPending: boolean;
  readonly onFetch: (remote: string) => void;
  readonly canMutate: boolean;
  readonly mutationPending: boolean;
  readonly onPull: () => void;
  readonly onPush: () => void;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const remotes = props.repository.remotes;
  return (
    <>
      {remotes.length > 1 ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Fetch")}
                disabled={!props.canFetch || props.fetchPending}
              />
            }
          >
            <DownloadIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => props.onFetch("*")}>
              <MenuItemLabel>{gt("Fetch All Remotes")}</MenuItemLabel>
            </MenuItem>
            <MenuSeparator />
            {remotes.map((remote) => (
              <MenuItem key={remote} onClick={() => props.onFetch(remote)}>
                <MenuItemLabel>{remote}</MenuItemLabel>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : remotes.length === 1 ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Fetch")}
              disabled={!props.canFetch || props.fetchPending}
              onClick={() => props.onFetch(remotes[0]!)}
            />
          }
          label={gt("Fetch")}
        >
          <DownloadIcon aria-hidden />
        </SharedTooltipTrigger>
      ) : null}

      {props.canMutate ? (
        <>
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Pull / Update")}
                disabled={props.mutationPending}
                onClick={props.onPull}
              />
            }
            label={gt("Pull / Update")}
          >
            <ArrowDownToLineIcon aria-hidden />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Push")}
                disabled={props.mutationPending}
                onClick={props.onPush}
              />
            }
            label={gt("Push")}
          >
            <ArrowUpFromLineIcon aria-hidden />
          </SharedTooltipTrigger>
        </>
      ) : null}

      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Refresh")}
            disabled={props.fetchPending}
            onClick={props.onRefresh}
          />
        }
        label={gt("Refresh")}
      >
        <RefreshCwIcon aria-hidden />
      </SharedTooltipTrigger>
    </>
  );
}

function PresentationSettingsMenu(props: {
  readonly presentation: LogPresentationSettings;
  readonly onChange: (next: LogPresentationSettings) => void;
}) {
  const gt = useGT();
  const { presentation, onChange } = props;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Presentation Settings")}
          />
        }
      >
        <SlidersHorizontalIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuGroup>
          <MenuGroupLabel>{gt("Date Format")}</MenuGroupLabel>
          <MenuCheckboxItem
            checked={presentation.smartDate}
            onCheckedChange={(checked) => onChange({ ...presentation, smartDate: checked })}
          >
            {gt("Today / Yesterday Smart Dates")}
          </MenuCheckboxItem>
        </MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{gt("Display Timestamp")}</MenuGroupLabel>
          <MenuRadioGroup
            value={presentation.timeField}
            onValueChange={(value) => {
              if (value === "committed" || value === "authored") {
                onChange({ ...presentation, timeField: value });
              }
            }}
          >
            <MenuRadioItem value="committed">{gt("Commit Time")}</MenuRadioItem>
            <MenuRadioItem value="authored">{gt("Author Time")}</MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <MenuCheckboxItem
          checked={presentation.showDiffPreview}
          onCheckedChange={(checked) => onChange({ ...presentation, showDiffPreview: checked })}
        >
          {gt("Show Diff Preview on Single Click")}
        </MenuCheckboxItem>
      </MenuPopup>
    </Menu>
  );
}

function AppliedFilterChips(props: {
  readonly filters: LogFilters;
  readonly selectedBranch: string;
  readonly onClearBranch: () => void;
  readonly onRemove: (field?: LogFilterField) => void;
}) {
  const gt = useGT();
  const labels: Record<LogFilterField, string> = {
    query: gt("Text"),
    author: gt("Author"),
    path: gt("File or directory"),
    since: gt("From"),
    until: gt("Through"),
  };
  const fields = (Object.keys(labels) as LogFilterField[]).filter((key) => props.filters[key]);
  if (fields.length === 0 && !props.selectedBranch) return null;

  return (
    <div className="flex flex-wrap items-center gap-1 border-t px-2.5 py-1">
      {props.selectedBranch ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-label={gt("Remove Branch: {value}", {
            value: stripRefPrefix(props.selectedBranch),
          })}
          onClick={props.onClearBranch}
        >
          <span className="max-w-40 truncate">
            {gt("Branch: {value}", { value: stripRefPrefix(props.selectedBranch) })}
          </span>
          <XIcon aria-hidden />
        </Button>
      ) : null}
      {fields.map((key) => {
        const chipLabel = gt("{field}: {value}", {
          field: labels[key],
          value: props.filters[key],
        });
        return (
          <Button
            key={key}
            type="button"
            variant="outline"
            size="xs"
            aria-label={gt("Remove {name}", { name: chipLabel })}
            onClick={() => props.onRemove(key)}
          >
            <span className="max-w-44 truncate">{chipLabel}</span>
            <XIcon aria-hidden />
          </Button>
        );
      })}
      <Button
        type="button"
        size="xs"
        variant="ghost"
        onClick={() => {
          props.onClearBranch();
          props.onRemove();
        }}
      >
        {gt("Clear all conditions")}
      </Button>
    </div>
  );
}
