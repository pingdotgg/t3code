import { toServerClock } from "@t3tools/client-runtime/clock";
import { formatThreadStatus } from "@t3tools/shared/threadStatus";
import { T, useGT, useMessages, Var } from "gt-react";
import * as Schema from "effect/Schema";
import { ClipboardCopyIcon, SearchIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { isElectron } from "~/env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  buildFleetCards,
  filterFleetCards,
  FLEET_BOARD_MODES,
  FLEET_COLUMN_CAP,
  FLEET_COLUMNS,
  fleetTelemetry,
  layoutFleetCards,
  type FleetBox,
  type FleetCard,
  type FleetFilter,
  type FleetTelemetry,
} from "./fleetBoard.logic";
import { COLUMN_LABELS, MODE_LABELS } from "./fleetBoardCopy";
import { FleetColumns, FleetTable, type FleetColumnModel } from "./FleetBoardCards";
import { FleetInspector, FleetNeedsYouRail } from "./FleetBoardPanels";
import { useFleetBoardActions } from "./useFleetBoardActions";

const FleetBoardModeSchema = Schema.Literals(FLEET_BOARD_MODES);

function filterKey(filter: FleetFilter): string {
  return filter.kind === "box" ? `box:${filter.environmentId}` : filter.kind;
}

function StatTile({
  label,
  value,
  badge,
  children,
}: {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly badge?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-card px-3 py-2">
      <span className="font-semibold text-muted-foreground text-xs uppercase tracking-wide">
        {label}
      </span>
      <span className="flex items-center justify-between gap-2 font-semibold text-foreground text-sm tabular-nums">
        <span className="truncate">{value}</span>
        {badge}
      </span>
      {children === undefined ? null : (
        <span className="truncate text-muted-foreground text-xs tabular-nums">{children}</span>
      )}
    </div>
  );
}

function TelemetryStrip({ telemetry }: { readonly telemetry: FleetTelemetry }) {
  const connected = telemetry.boxes.filter((summary) => summary.box.connected).length;
  const { pullRequests } = telemetry;
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4" data-fleet-telemetry>
      <StatTile
        label={<T context="connected machines that run threads">Boxes</T>}
        value={
          <T>
            <Var>{connected}</Var> of <Var>{telemetry.boxes.length}</Var> connected
          </T>
        }
      >
        {telemetry.boxes.length === 0 ? (
          <T>No boxes yet</T>
        ) : (
          telemetry.boxes.map((summary, index) => (
            <span key={summary.box.environmentId}>
              {index === 0 ? null : " · "}
              <span className={summary.box.connected ? undefined : "line-through"}>
                {summary.box.label}
              </span>{" "}
              {summary.threads}
              {summary.hanging > 0 ? (
                <span className="text-destructive-foreground">
                  {" "}
                  <T>
                    (<Var>{summary.hanging}</Var> hanging)
                  </T>
                </span>
              ) : null}
            </span>
          ))
        )}
      </StatTile>
      <StatTile
        label={<T context="threads that are running">Active</T>}
        value={
          <T>
            <Var>{telemetry.working}</Var> working · <Var>{telemetry.waiting}</Var> waiting
          </T>
        }
        badge={
          telemetry.hanging > 0 ? (
            <Badge size="sm" variant="error">
              <T>
                <Var>{telemetry.hanging}</Var> hanging
              </T>
            </Badge>
          ) : (
            <Badge size="sm" variant="success">
              <T>none hanging</T>
            </Badge>
          )
        }
      />
      <StatTile
        label={<T>Open PRs</T>}
        value={
          <T>
            <Var>{pullRequests.open}</Var> open
          </T>
        }
        badge={
          pullRequests.red > 0 ? (
            <Badge size="sm" variant="error">
              <T>
                <Var>{pullRequests.red}</Var> red
              </T>
            </Badge>
          ) : null
        }
      >
        <T>
          <Var>{pullRequests.passing}</Var> passing · <Var>{pullRequests.failing}</Var> failing ·{" "}
          <Var>{pullRequests.pending}</Var> pending · <Var>{pullRequests.conflicting}</Var>{" "}
          conflicting
        </T>
      </StatTile>
      <StatTile
        label={<T context="threads waiting on the user">Needs you</T>}
        value={telemetry.needsYou}
        badge={
          telemetry.needsYou > 0 ? (
            <Badge size="sm" variant="warning">
              <T context="the user should act">action</T>
            </Badge>
          ) : (
            <Badge size="sm" variant="success">
              <T context="nothing waits on the user">clear</T>
            </Badge>
          )
        }
      />
    </div>
  );
}

function FilterChip({
  pressed,
  onClick,
  children,
}: {
  readonly pressed: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Button
      size="xs-pill"
      variant={pressed ? "secondary" : "outline"}
      aria-pressed={pressed}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

/**
 * Every active thread on every connected box at once: what needs the user, what has gone
 * silent, and how far each delivery has come, from state T3 already holds.
 */
export function FleetBoardPage() {
  const gt = useGT();
  const resolve = useMessages();
  const actions = useFleetBoardActions();
  const threads = useVisibleThreadShells();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const [mode, setMode] = useLocalStorage("t3code.fleetBoardMode", "hybrid", FleetBoardModeSchema);
  const [filter, setFilter] = useState<FleetFilter>({ kind: "all" });
  const [query, setQuery] = useState("");
  const [includeSnoozed, setIncludeSnoozed] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const sidebar = useSidebar();
  // The board wants the width the threads sidebar takes; leaving gives it back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- collapses the app sidebar while the board is open and restores it after
  useEffect(() => {
    const wasOpen = sidebar.open && !sidebar.isMobile;
    if (wasOpen) sidebar.setOpen(false);
    return () => {
      if (wasOpen) sidebar.setOpen(true);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per visit to the board
  }, []);

  const boxes: ReadonlyArray<FleetBox> = environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    connected: connectedIds.includes(environment.environmentId),
  }));
  const cards = buildFleetCards({
    threads,
    boxes,
    projects,
    nowMs,
    clockMs: (environmentId) => toServerClock(environmentId, nowMs),
    includeSnoozed,
  });
  const telemetry = fleetTelemetry(cards, boxes);
  const shown = filterFleetCards(cards, filter, query);
  const layout = layoutFleetCards(shown);
  const selected =
    shown.find((card) => card.key === selectedKey) ?? layout.needsYou[0] ?? shown[0] ?? null;
  const select = (card: FleetCard) => setSelectedKey(card.key);
  const open = (card: FleetCard) => actions.open(card.thread);
  const toggleExpanded = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const flowColumns: ReadonlyArray<FleetColumnModel> = FLEET_COLUMNS.map((column) => ({
    key: column,
    label: resolve(COLUMN_LABELS[column]),
    cards: layout.columns[column],
  }));
  const chips: ReadonlyArray<{ readonly filter: FleetFilter; readonly label: ReactNode }> = [
    {
      filter: { kind: "all" },
      label: (
        <T context="every thread on the board">
          All <Var>{cards.length}</Var>
        </T>
      ),
    },
    {
      filter: { kind: "needs_you" },
      label: (
        <T context="threads waiting on the user">
          Needs you <Var>{telemetry.needsYou}</Var>
        </T>
      ),
    },
    {
      filter: { kind: "hanging" },
      label: (
        <T context="threads working but silent for a long time">
          Hanging <Var>{telemetry.hanging}</Var>
        </T>
      ),
    },
    { filter: { kind: "open_prs" }, label: <T>Open PRs</T> },
    ...boxes.map((box) => ({
      filter: { kind: "box" as const, environmentId: box.environmentId },
      label: box.label,
    })),
  ];
  const activeFilter = filterKey(filter);

  return (
    <SidebarInset
      {...workspaceAreaProps("fleet-board", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Fleet board breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Fleet board</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <span className="hidden truncate text-muted-foreground text-xs sm:inline">
            <T>
              <Var>{cards.length}</Var> active threads across <Var>{boxes.length}</Var> boxes
            </T>
          </span>
          <div className="min-w-0 flex-1" />
          <div className="flex items-center [-webkit-app-region:no-drag]">
            <ToggleGroup
              aria-label={gt`Board layout`}
              value={[mode]}
              onValueChange={(next) => {
                const picked = FLEET_BOARD_MODES.find((candidate) => candidate === next[0]);
                if (picked !== undefined) setMode(picked);
              }}
            >
              {FLEET_BOARD_MODES.map((candidate) => (
                <Toggle key={candidate} value={candidate}>
                  {resolve(MODE_LABELS[candidate])}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
        </WorkspacePageHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="flex flex-col gap-3 p-3 sm:p-4" data-fleet-mode={mode}>
            <TelemetryStrip telemetry={telemetry} />
            <div className="flex flex-wrap items-center gap-1.5">
              {chips.map((chip) => (
                <FilterChip
                  key={filterKey(chip.filter)}
                  pressed={activeFilter === filterKey(chip.filter)}
                  onClick={() => setFilter(chip.filter)}
                >
                  {chip.label}
                </FilterChip>
              ))}
              <FilterChip
                pressed={includeSnoozed}
                onClick={() => setIncludeSnoozed((current) => !current)}
              >
                <T context="also show snoozed threads">Snoozed</T>
              </FilterChip>
              <div className="flex w-full items-center gap-1.5 sm:ml-auto sm:w-auto">
                <InputGroup className="min-w-0 flex-1 sm:w-56 sm:flex-none">
                  <InputGroupAddon>
                    <SearchIcon aria-hidden className="size-3" />
                  </InputGroupAddon>
                  <InputGroupInput
                    type="search"
                    size="sm"
                    aria-label={gt`Filter threads`}
                    placeholder={gt`Filter threads…`}
                    value={query}
                    onChange={(event) => setQuery(event.currentTarget.value)}
                  />
                </InputGroup>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={shown.length === 0}
                  onClick={() =>
                    void actions.copy(
                      shown.map((card) => formatThreadStatus(card.digest)).join("\n\n"),
                    )
                  }
                >
                  <ClipboardCopyIcon />
                  <T>Copy statuses</T>
                </Button>
              </div>
            </div>

            {cards.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    <T>No active threads</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>Threads you start on any connected box show up here.</T>
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : shown.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    <T>No threads match</T>
                  </EmptyTitle>
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setFilter({ kind: "all" });
                      setQuery("");
                    }}
                  >
                    <T>Clear filters</T>
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              <>
                {mode === "kanban" ? null : (
                  <FleetNeedsYouRail
                    cards={layout.needsYou}
                    total={cards.length}
                    selectedKey={selected?.key ?? null}
                    onSelect={select}
                    actions={actions}
                  />
                )}
                {selected === null ? null : (
                  <FleetInspector card={selected} nowMs={nowMs} actions={actions} />
                )}
                {mode === "table" ? (
                  <FleetTable
                    cards={FLEET_COLUMNS.flatMap((column) => layout.columns[column])}
                    selectedKey={selected?.key ?? null}
                    onSelect={select}
                    onOpen={open}
                  />
                ) : (
                  <FleetColumns
                    columns={
                      mode === "kanban"
                        ? [
                            {
                              key: "needs_you",
                              label: gt`Needs you`,
                              cards: layout.needsYou,
                              tone: "warning",
                            },
                            ...flowColumns,
                          ]
                        : flowColumns
                    }
                    cap={mode === "hybrid" ? FLEET_COLUMN_CAP : null}
                    expanded={expanded}
                    onToggleExpanded={toggleExpanded}
                    selectedKey={selected?.key ?? null}
                    onSelect={select}
                    onOpen={open}
                  />
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
