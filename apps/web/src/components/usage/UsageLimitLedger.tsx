import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { type LimitPool, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import {
  moveKeyInOrder,
  orderBySavedKeys,
  type LedgerCell,
  type LedgerRow,
} from "@t3tools/shared/usageLimitLedger";
import {
  formatResetsIn,
  ledgerBalance,
  ledgerCellTimes,
  ledgerCountdown,
  ledgerSourceLabel,
  ledgerStatus,
  ledgerTable,
} from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, GripVerticalIcon, LockKeyholeIcon, TrendingUpIcon } from "lucide-react";
import { Fragment, type CSSProperties, type ReactNode } from "react";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ResetCredits, barColor } from "./UsageLimits";

const EMPTY_ACCOUNT_ORDER: readonly string[] = [];

function LimitValue({
  cell,
  label,
  used,
  now,
  color,
  zeroCap,
}: {
  readonly cell: LedgerCell | null;
  readonly label: string;
  readonly used: boolean;
  readonly now: number;
  readonly color: string;
  readonly zeroCap: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const heading = (
    <span className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere] @2xl/ledger:hidden">
      {label}
    </span>
  );
  if (!cell) {
    return (
      <div
        role="cell"
        className="flex min-h-5 min-w-0 flex-col justify-center gap-0.5 text-xs text-muted-foreground"
      >
        {heading}
        <span>{zeroCap ? gt`$0 cap` : gt`Not reported`}</span>
      </div>
    );
  }
  const { window, remaining, low, overPace, stale, locked, timeLeft } = cell;
  const value = usageLimitDisplayPercent(remaining, used);
  const tick = overPace && timeLeft != null ? usageLimitDisplayPercent(timeLeft, used) : null;
  const muted = stale || locked;
  const warning = muted ? null : low ? gt`Low` : overPace ? gt`Over pace` : null;
  const fill = muted
    ? "var(--muted-foreground)"
    : remaining === 0
      ? "var(--destructive)"
      : warning
        ? "var(--warning-foreground)"
        : color;
  const [timing, refill] = muted
    ? ledgerCellTimes(cell, (at) => ledgerCountdown(at, now, m), m)
    : [
        formatResetsIn(window, now, m) ??
          (window.usedPercent === 0 || window.id === "monthly_spend"
            ? null
            : gt`Reset time unknown`),
      ];
  return (
    <div role="cell" className="@container/value flex min-w-0 flex-col gap-1.5 tabular-nums">
      {heading}
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 text-base leading-tight font-semibold text-foreground",
            remaining === 0 && "text-destructive",
            low && "text-warning-foreground",
            muted && "text-muted-foreground",
          )}
        >
          {locked && <LockKeyholeIcon className="size-3.5 shrink-0" aria-hidden="true" />}
          {ledgerBalance(cell, used, m)}
        </span>
        {warning && (
          <SharedTooltipTrigger
            render={
              <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-warning-foreground" />
            }
            label={warning}
          >
            {low ? (
              <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <TrendingUpIcon className="size-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="sr-only @3xs/value:not-sr-only">{warning}</span>
          </SharedTooltipTrigger>
        )}
      </div>
      <div
        className="relative h-1.5 rounded-full bg-foreground/8 dark:bg-foreground/10"
        aria-hidden
      >
        <div
          className="absolute inset-y-0 start-0 rounded-full"
          style={{ width: `${locked && !used ? 0 : value}%`, backgroundColor: fill }}
        />
        {locked && (
          <div
            className="absolute inset-y-0 rounded-full"
            style={{
              insetInlineStart: `${used ? value : 0}%`,
              width: `${remaining}%`,
              backgroundImage: `repeating-linear-gradient(135deg, transparent 0 3px, ${fill} 3px 4px)`,
            }}
          />
        )}
        {tick !== null && (
          <span
            className="absolute -inset-y-0.5 w-0.5 rounded-full bg-foreground/75"
            style={{ insetInlineStart: `clamp(1px,${tick}%,calc(100% - 2px))` }}
          />
        )}
      </div>
      {(timing || locked || cell.late) && (
        <div className="flex flex-wrap gap-x-2.5 text-xs text-muted-foreground">
          {timing && <span>{timing}</span>}
          {locked && refill && <span>{refill}</span>}
          {cell.late && <span>{gt`Reset later than usual`}</span>}
        </div>
      )}
    </div>
  );
}

function AccountName({
  row,
  name,
  showPlan,
  showMachine,
  dragHandle,
}: {
  readonly row: LedgerRow;
  readonly name: string;
  readonly showPlan: boolean;
  readonly showMachine: boolean;
  readonly dragHandle?: ReactNode;
}) {
  const m = useMessages();
  const gt = useGT();
  const { account, status } = row;
  const readings = account.readings;
  const machineLabel =
    !readings && showMachine
      ? ledgerSourceLabel(account.environments[0]?.label ?? account.sourceLabel ?? "")
      : "";
  const metadata: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  if (status !== "ready") {
    metadata.push({
      key: "status",
      node: (
        <span
          className={cn(
            status === "blocked" && "font-medium text-destructive",
            status === "stale" && "text-info-foreground",
          )}
        >
          {ledgerStatus(row, m)}
        </span>
      ),
    });
  }
  if (showPlan && account.plan) {
    metadata.push({ key: "plan", node: <span>{account.plan}</span> });
  }
  if (readings) {
    metadata.push({
      key: "machines",
      node: <span>{gt`${{ count: readings.length }} machines`}</span>,
    });
    metadata.push({
      key: "latest",
      node: <span>{gt`Latest from ${{ machine: ledgerSourceLabel(readings[0]!.label) }}`}</span>,
    });
  } else if (machineLabel) {
    metadata.push({ key: "machine", node: <span>{machineLabel}</span> });
  }

  return (
    <div
      role="rowheader"
      className="flex min-w-0 items-start gap-1 text-xs text-muted-foreground [overflow-wrap:anywhere]"
    >
      {dragHandle}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-sm font-medium text-foreground">{name}</span>
        {metadata.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            {metadata.map((item, index) => (
              <Fragment key={item.key}>
                {index > 0 && <span aria-hidden="true">·</span>}
                {item.node}
              </Fragment>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type LedgerField = ReturnType<typeof ledgerTable>["fields"][number];

function SortableAccountRow({
  row,
  name,
  fields,
  credits,
  used,
  now,
  color,
  showPlan,
  showMachine,
  sortable,
}: {
  readonly row: LedgerRow;
  readonly name: string;
  readonly fields: readonly LedgerField[];
  readonly credits: boolean;
  readonly used: boolean;
  readonly now: number;
  readonly color: string;
  readonly showPlan: boolean;
  readonly showMachine: boolean;
  readonly sortable: boolean;
}) {
  const gt = useGT();
  const { account } = row;
  const banked = account.limits.resetCredits;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: account.key,
    disabled: !sortable,
  });
  const style: CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition,
  };
  const dragHandle = sortable ? (
    <button
      type="button"
      aria-label={gt`Reorder ${{ account: name }}`}
      className={cn(
        "-ms-1.5 -mt-0.5 flex size-6 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset active:cursor-grabbing pointer-coarse:opacity-70",
        isDragging && "opacity-100",
      )}
      {...attributes}
      {...listeners}
    >
      <GripVerticalIcon className="size-3.5" aria-hidden="true" />
    </button>
  ) : null;

  return (
    <div
      ref={setNodeRef}
      style={style}
      role="row"
      className={cn(
        "group/row col-span-full grid grid-cols-subgrid items-start gap-y-3 border-b border-border/40 py-3.5 last:border-b-0 last:pb-0",
        isDragging &&
          "relative z-20 rounded-xl border-b-0 bg-card px-2 shadow-lg ring-1 ring-border/60 ring-inset last:pb-3.5",
      )}
    >
      <AccountName
        row={row}
        name={name}
        showPlan={showPlan}
        showMachine={showMachine}
        dragHandle={dragHandle}
      />
      {fields.map(({ window, label, index }) => (
        <LimitValue
          key={`${window.kind}:${window.id}`}
          cell={row.cells[index] ?? null}
          label={label}
          used={used}
          now={now}
          color={normalizeProviderAccentColor(account.accentColor) ?? color}
          zeroCap={window.kind === "monthly" && Boolean(account.limits.zeroSpendCap)}
        />
      ))}
      {credits && (
        <div role="cell" className="min-w-0 text-xs text-muted-foreground empty:hidden">
          {banked?.availableCount && account.redeem ? (
            <>
              <span className="mb-1 block text-xs font-medium text-muted-foreground @2xl/ledger:hidden">
                {gt`Reset credits`}
              </span>
              <ResetCredits
                key={JSON.stringify(account.redeem)}
                ledgerLabel={`${name} · ${ledgerSourceLabel(account.redeem.label)}`}
                environmentId={account.redeem.environmentId}
                input={account.redeem.input}
                credits={banked}
                now={now}
              />
            </>
          ) : banked?.availableCount ? (
            <span>
              {gt`Reset credits`} · {banked.availableCount}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function UsageLimitLedger({
  pool,
  now,
  showMachine,
  dragHandle,
  isDragging = false,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly showMachine: boolean;
  readonly dragHandle?: ReactNode;
  readonly isDragging?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const used = useClientSettings((s) => s.usageLimitsShowUsed);
  const savedAccountOrder = useClientSettings(
    (s) => s.usageLimitsAccountOrder[pool.driver] ?? EMPTY_ACCOUNT_ORDER,
  );
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const { rows: defaultRows, fields, names } = ledgerTable(pool, now, m);
  const rows = orderBySavedKeys(defaultRows, (row) => row.account.key, savedAccountOrder);
  const rowKeys = rows.map((row) => row.account.key);
  const sortableRows = rows.length > 1;
  const label =
    pool.driver === "claudeAgent"
      ? "Claude Code"
      : (providerClients.get(pool.driver)?.label ?? String(pool.driver));
  const color =
    pool.driver === "codex"
      ? "light-dark(#3976bf,#8bbafa)"
      : pool.driver === "claudeAgent"
        ? "light-dark(#c45a37,#fa9079)"
        : barColor(pool.driver);
  const showPlan = rows.some(({ account }) => account.plan !== rows[0]?.account.plan);
  const sharedPlan = !showPlan ? rows[0]?.account.plan : undefined;
  const credits = rows.some(({ account }) => account.limits.resetCredits?.availableCount);
  const count = fields.length + Number(credits);

  let earliestWindow: LedgerCell["window"] | null = null;
  let earliestAt = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    for (const cell of row.cells) {
      if (!cell || cell.stale || !cell.window.resetsAt) continue;
      const at = Date.parse(cell.window.resetsAt);
      if (Number.isFinite(at) && at > now && at < earliestAt) {
        earliestAt = at;
        earliestWindow = cell.window;
      }
    }
  }
  const nextResetLabel = earliestWindow ? formatResetsIn(earliestWindow, now, m) : null;
  const descriptions = fields.filter(
    (field): field is LedgerField & { readonly description: string } => Boolean(field.description),
  );

  const handleAccountDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    const nextOrder = moveKeyInOrder(rowKeys, String(event.active.id), String(event.over.id));
    const currentMap = getClientSettings().usageLimitsAccountOrder;
    updateClientSettings({
      usageLimitsAccountOrder: {
        ...currentMap,
        [pool.driver]: nextOrder,
      },
    });
  };

  return (
    <section
      className={cn(
        "group/provider min-w-0 rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60",
        count <= 4 && "@container/ledger",
        isDragging && "shadow-lg ring-1 ring-border/60 ring-inset",
      )}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {dragHandle}
          <ProviderInstanceIcon
            driverKind={pool.driver}
            displayName={label}
            indicatorBackground="var(--card)"
            className="size-5 shrink-0"
            iconClassName="size-5"
          />
          <h2 className="truncate text-base font-semibold tracking-tight text-foreground">
            {label}
          </h2>
          {sharedPlan && (
            <span className="shrink-0 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
              {sharedPlan}
            </span>
          )}
        </div>
        {nextResetLabel && (
          <span className="text-xs text-muted-foreground tabular-nums">{nextResetLabel}</span>
        )}
      </div>
      <div
        role="table"
        aria-label={label}
        className="grid grid-cols-1 gap-x-4 @2xl/ledger:grid-cols-(--ledger-columns) @4xl/ledger:gap-x-8"
        style={
          {
            "--ledger-columns": `minmax(8rem, 19%) repeat(${count}, minmax(0, 1fr))`,
          } as CSSProperties
        }
      >
        <div
          role="row"
          className="col-span-full hidden grid-cols-subgrid items-center border-b border-border/50 pb-2.5 text-xs font-medium text-muted-foreground @2xl/ledger:grid"
        >
          <div role="columnheader">
            <T>Account</T>
          </div>
          {fields.map(({ window, label }) => (
            <div
              key={`${window.kind}:${window.id}`}
              role="columnheader"
              className="[overflow-wrap:anywhere]"
            >
              {label}
            </div>
          ))}
          {credits && <div role="columnheader">{gt`Reset credits`}</div>}
        </div>
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis]}
          onDragEnd={handleAccountDragEnd}
        >
          <SortableContext items={rowKeys} strategy={verticalListSortingStrategy}>
            {rows.map((row) => (
              <SortableAccountRow
                key={row.account.key}
                row={row}
                name={names.get(row.account.key)!}
                fields={fields}
                credits={credits}
                used={used}
                now={now}
                color={color}
                showPlan={showPlan}
                showMachine={showMachine}
                sortable={sortableRows}
              />
            ))}
          </SortableContext>
        </DndContext>
      </div>
      {descriptions.length > 0 && (
        <div className="mt-3 space-y-1 border-t border-border/40 pt-3 text-xs text-muted-foreground">
          {descriptions.map(({ description, window }) => (
            <p key={`${window.kind}:${window.id}`}>{description}</p>
          ))}
        </div>
      )}
    </section>
  );
}
