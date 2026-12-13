import type { EnvironmentId } from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  Building2Icon,
  FilterIcon,
  InboxIcon,
  SearchIcon,
  ServerIcon,
  Share2Icon,
  SlidersHorizontalIcon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import { useState, type CSSProperties } from "react";

import { usePrimaryEnvironmentId, useEnvironments } from "../../../state/environments";
import { cn } from "../../../lib/utils";
import { CaptainAvatar } from "../CaptainAvatar";
import { CapyTextButton } from "../CapyListKit";
import { DriveRadioMenu } from "./DriveMenu";
import { CapyEmpty, CapyIconButton, CapyPageHeader, CapyPageShell } from "../CapyPage";
import { DriveAge, DRIVE_TABLE_HEAD_CLASS } from "./DriveTable";
import { type DriveScopeRow, useDriveScopes } from "./driveScopes";

type DriveSort = "updated" | "name" | "files" | "size";
type DriveFilter = "all" | "with-files" | "empty";

const SCOPE_COLUMNS: CSSProperties = {
  gridTemplateColumns:
    "minmax(0,2fr) minmax(0,1.1fr) minmax(3rem,0.3fr) minmax(4.5rem,0.35fr) minmax(5.5rem,0.45fr)",
};

const compareRows = (sort: DriveSort) => (a: DriveScopeRow, b: DriveScopeRow) => {
  const byName = a.label.localeCompare(b.label) || a.scope.localeCompare(b.scope);
  switch (sort) {
    case "name":
      return byName;
    case "files":
      return b.fileCount - a.fileCount || byName;
    case "size":
      return b.totalBytes - a.totalBytes || byName;
    case "updated":
      return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || byName;
  }
};

function ScopeIcon({ row }: { row: DriveScopeRow }) {
  if (row.captain) {
    return (
      <CaptainAvatar
        name={row.captain.name}
        avatar={row.captain.avatar}
        className="size-4 text-3xs"
      />
    );
  }
  const Icon =
    row.kind === "personal" ? UserRoundIcon : row.kind === "other" ? Building2Icon : InboxIcon;
  return <Icon aria-hidden className="size-4 text-muted-foreground" />;
}

/** Capy's Drive: every folder threads share on this environment, with its size and age. */
export function DrivePage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/drive" });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const environmentId =
    environments.find((environment) => environment.environmentId === search.env)?.environmentId ??
    primaryEnvironmentId;
  const { rows, query, summary } = useDriveScopes(environmentId);
  const [searchOpen, setSearchOpen] = useState(false);
  const [text, setText] = useState("");
  const [sharedOnly, setSharedOnly] = useState(false);
  const [filter, setFilter] = useState<DriveFilter>("all");
  const [sort, setSort] = useState<DriveSort>("updated");

  const needle = text.trim().toLowerCase();
  const visible = rows
    .filter((row) => !sharedOnly || row.kind !== "personal")
    .filter((row) =>
      filter === "with-files" ? row.fileCount > 0 : filter === "empty" ? row.fileCount === 0 : true,
    )
    .filter((row) =>
      needle === ""
        ? true
        : `${row.label} ${row.sharedWith}`.toLowerCase().includes(needle) ||
          row.scope.includes(needle),
    )
    .toSorted(compareRows(sort));
  const usedBytes = rows.reduce((sum, row) => sum + row.totalBytes, 0);
  const capacity = summary?.capacityBytes ?? null;

  const openScope = (row: DriveScopeRow) => {
    if (environmentId === null) return;
    void navigate({
      to: "/drive/$environment/$scope",
      params: { environment: environmentId, scope: row.scope },
      search: { file: undefined },
    });
  };

  return (
    <CapyPageShell>
      <CapyPageHeader
        title={gt`Drive`}
        actions={
          <>
            <CapyIconButton
              label={gt`Search drives`}
              icon={SearchIcon}
              active={searchOpen}
              onClick={() => setSearchOpen((value) => !value)}
            />
            <CapyTextButton
              outlined={false}
              className={cn("text-foreground", sharedOnly && "bg-secondary")}
              onClick={() => setSharedOnly((value) => !value)}
            >
              <Share2Icon aria-hidden className="size-3.5" />
              {gt({ context: "drive filter: only drives shared with other threads" })`Shared`}
            </CapyTextButton>
            {environments.length > 1 && environmentId !== null ? (
              <DriveRadioMenu<string>
                label={gt`Environment`}
                icon={ServerIcon}
                value={environmentId}
                options={environments.map((environment) => ({
                  value: environment.environmentId,
                  label: environment.label,
                }))}
                onChange={(next) =>
                  void navigate({ to: "/drive", search: { env: next as EnvironmentId } })
                }
              />
            ) : null}
            <DriveRadioMenu<DriveFilter>
              label={gt`Filter`}
              icon={FilterIcon}
              value={filter}
              options={[
                { value: "all", label: gt`All drives` },
                { value: "with-files", label: gt`With files` },
                { value: "empty", label: gt`Empty` },
              ]}
              onChange={setFilter}
            />
            <DriveRadioMenu<DriveSort>
              label={gt`Display options`}
              icon={SlidersHorizontalIcon}
              heading={gt`Ordering`}
              value={sort}
              options={[
                { value: "updated", label: gt`Updated at` },
                { value: "name", label: gt`Alphabetical` },
                { value: "files", label: gt`File count` },
                { value: "size", label: gt`Size` },
              ]}
              onChange={setSort}
            />
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-6">
        {searchOpen ? (
          <div className="mb-2 flex h-8 items-center gap-2 rounded-md border border-border bg-card px-3 focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset">
            <SearchIcon aria-hidden className="size-3.5 text-muted-foreground" />
            <input
              autoFocus
              value={text}
              onChange={(event) => setText(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSearchOpen(false);
              }}
              placeholder={gt`Search drives`}
              className="min-w-0 flex-1 bg-transparent text-ui outline-none"
            />
            {text ? (
              <button
                type="button"
                aria-label={gt`Clear search`}
                onClick={() => setText("")}
                className="text-muted-foreground hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            ) : null}
          </div>
        ) : null}
        <div className={DRIVE_TABLE_HEAD_CLASS} style={SCOPE_COLUMNS}>
          <span>{gt({ context: "drive table column" })`Name`}</span>
          <span>{gt`Shared with`}</span>
          <span>{gt({ context: "drive table column: number of files" })`Files`}</span>
          <span className="text-right">{gt({ context: "drive table column" })`Size`}</span>
          <span>{gt({ context: "drive table column" })`Updated`}</span>
        </div>
        <div className="flex h-8 items-center gap-2 rounded-md bg-capy-section px-2 text-ui font-medium">
          <span className="text-foreground">{gt`Scopes`}</span>
          <span className="text-muted-foreground tabular-nums">{visible.length}</span>
        </div>
        {query.error && summary === null ? (
          <CapyEmpty>{query.error}</CapyEmpty>
        ) : visible.length === 0 ? (
          <CapyEmpty>{needle ? gt`No drives match` : gt`No drives here yet`}</CapyEmpty>
        ) : (
          <div className="flex flex-col py-1">
            {visible.map((row) => (
              <button
                key={row.scope}
                type="button"
                onClick={() => openScope(row)}
                className="grid h-12.5 w-full min-w-0 items-center gap-4 rounded-md px-2 text-left text-ui outline-hidden hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
                style={SCOPE_COLUMNS}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="flex size-4 shrink-0 items-center justify-center">
                    <ScopeIcon row={row} />
                  </span>
                  <span className="truncate font-medium text-foreground">{row.label}</span>
                </span>
                <span className="truncate text-xs text-muted-foreground">{row.sharedWith}</span>
                <span className="text-xs text-muted-foreground tabular-nums">{row.fileCount}</span>
                <span className="text-right text-xs text-muted-foreground tabular-nums">
                  {formatBytes(row.totalBytes)}
                </span>
                <span className="text-xs text-muted-foreground">
                  <DriveAge timestamp={row.updatedAt} />
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="grid items-center gap-4 px-2 pt-2" style={SCOPE_COLUMNS}>
          <span className="col-span-2 truncate text-xs text-muted-foreground">
            {summary
              ? gt`Agents read and write these folders in ${{ path: summary.rootPath }}`
              : ""}
          </span>
          <span className="col-span-2 text-right text-xs font-medium text-muted-foreground tabular-nums">
            {capacity === null
              ? formatBytes(usedBytes)
              : gt`${{ used: formatBytes(usedBytes) }} of ${{ capacity: formatBytes(capacity) }}`}
          </span>
        </div>
        <div className="mx-2 mt-3 h-0.5 overflow-hidden rounded-full bg-border">
          <div
            className="h-full rounded-full bg-primary"
            style={{
              width: `${capacity ? Math.max(0.2, Math.min(100, (usedBytes / capacity) * 100)) : 0}%`,
            }}
          />
        </div>
      </div>
    </CapyPageShell>
  );
}
