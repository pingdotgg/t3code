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
import { useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, GripVerticalIcon, LockKeyholeIcon, TrendingUpIcon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";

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
    <span className="text-muted-foreground [overflow-wrap:anywhere] @2xl/ledger:hidden">
      {label}
    </span>
  );
  if (!cell) {
    return (
      <div
        role="cell"
        className="flex min-h-5 flex-wrap items-center gap-x-2 text-xs text-muted-foreground"
      >
        {heading}
        {zeroCap ? gt`$0 cap` : gt`Not reported`}
      </div>
    );
  }
  const { window, remaining, low, overPace, stale, locked, timeLeft } = cell;
  const value = usageLimitDisplayPercent(remaining, used);
  const tick = overPace && timeLeft != null ? usageLimitDisplayPercent(timeLeft, used) : null;
  const muted = stale || locked;
  const warning = muted ? null : low ? gt`Low` : overPace ? gt`Over pace` : null;
  const fill = muted ? "var(--muted-foreground)" : warning ? "var(--warning-foreground)" : color;
  const [timing, refill] = muted
    ? ledgerCellTimes(cell, (at) => ledgerCountdown(at, now, m), m)
    : [
        formatResetsIn(window, now, m) ??
          (window.usedPercent === 0 || window.id === "monthly_spend"
            ? null
            : gt`Reset time unknown`),
      ];
  return (
    <div role="cell" className="@container/value grid min-w-0 gap-1.5 text-xs tabular-nums">
      <div className="flex flex-wrap items-baseline gap-x-1 gap-y-0.5 @min-[14rem]/value:gap-x-2">
        {heading}
        <span
          className={cn(
            "inline-flex items-center gap-1 text-sm font-medium",
            remaining === 0 && "text-destructive",
            low && "text-warning-foreground",
            muted && "text-muted-foreground",
          )}
        >
          {locked && <LockKeyholeIcon className="size-3" />}
          {ledgerBalance(cell, used, m)}
        </span>
        {warning && (
          <SharedTooltipTrigger
            render={<span className="inline-flex items-center gap-1 text-warning-foreground" />}
            label={warning}
          >
            {low ? <AlertTriangleIcon className="size-3" /> : <TrendingUpIcon className="size-3" />}
            <span className="sr-only @min-[16rem]/value:not-sr-only">{warning}</span>
          </SharedTooltipTrigger>
        )}
        {!locked && timing && (
          <span className="ms-auto text-end text-muted-foreground">{timing}</span>
        )}
      </div>
      <div className="relative h-1 rounded-sm bg-foreground/15" aria-hidden>
        <div
          className="absolute inset-y-0 start-0 rounded-sm"
          style={{ width: `${locked && !used ? 0 : value}%`, backgroundColor: fill }}
        />
        {locked && (
          <div
            className="absolute inset-y-0"
            style={{
              insetInlineStart: `${used ? value : 0}%`,
              width: `${remaining}%`,
              backgroundImage: `repeating-linear-gradient(135deg, transparent 0 3px, ${fill} 3px 4px)`,
            }}
          />
        )}
        {tick !== null && (
          <span
            className="absolute -inset-y-0.5 w-px bg-foreground ring-1 ring-background"
            style={{ insetInlineStart: `clamp(1px,${tick}%,calc(100% - 1px))` }}
          />
        )}
      </div>
      {locked && (
        <div className="flex flex-wrap gap-x-3 text-muted-foreground">
          <span>{timing}</span>
          {refill && <span>{refill}</span>}
        </div>
      )}
      {cell.late && <span className="text-muted-foreground">{gt`Reset later than usual`}</span>}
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
  return (
    <div
      role="rowheader"
      className="flex min-w-0 items-start gap-1 text-xs text-muted-foreground [overflow-wrap:anywhere]"
    >
      {dragHandle}
      <div className="grid min-w-0 flex-1 gap-1">
        <span className="text-sm font-medium text-foreground">{name}</span>
        {status !== "ready" && (
          <span
            className={cn(
              status === "blocked" && "text-destructive",
              status === "stale" && "text-info-foreground",
            )}
          >
            {ledgerStatus(row, m)}
          </span>
        )}
        {showPlan && account.plan && <span>{account.plan}</span>}
        {readings ? (
          <span>
            {gt`${{ count: readings.length }} machines`} ·{" "}
            {gt`Latest from ${{ machine: ledgerSourceLabel(readings[0]!.label) }}`}
          </span>
        ) : showMachine ? (
          <span>
            {ledgerSourceLabel(account.environments[0]?.label ?? account.sourceLabel ?? "")}
          </span>
        ) : null}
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
      className="-ms-1 mt-0.5 flex size-4 shrink-0 cursor-grab items-center justify-center rounded text-muted-foreground/35 transition-colors group-hover/row:text-muted-foreground hover:text-foreground focus-visible:text-foreground active:cursor-grabbing"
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
        "group/row col-span-full grid grid-cols-subgrid items-start gap-y-3 border-b border-border/70 py-3 last:border-b-0",
        isDragging &&
          "relative z-20 rounded-lg bg-card/95 px-2 shadow-sm ring-1 ring-border/70 ring-inset",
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
              <span className="@2xl/ledger:hidden">{gt`Reset credits`}</span>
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
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly showMachine: boolean;
  readonly dragHandle?: ReactNode;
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
  const credits = rows.some(({ account }) => account.limits.resetCredits?.availableCount);
  const count = fields.length + Number(credits);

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
    <section className={cn("group/provider min-w-0", count <= 4 && "@container/ledger")}>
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
          className="sticky top-0 z-10 col-span-full -mt-2.5 grid grid-cols-subgrid items-center border-b border-border/70 bg-background py-2.5 text-xs font-medium text-muted-foreground"
        >
          <div role="columnheader">
            <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
              {dragHandle}
              <ProviderInstanceIcon
                driverKind={pool.driver}
                displayName={label}
                indicatorBackground="var(--background)"
                className="size-5 shrink-0"
                iconClassName="size-5"
              />
              {label}
            </h2>
          </div>
          {fields.map(({ window, label }) => (
            <div
              key={`${window.kind}:${window.id}`}
              role="columnheader"
              className="hidden [overflow-wrap:anywhere] @2xl/ledger:block"
            >
              {label}
            </div>
          ))}
          {credits && (
            <div role="columnheader" className="hidden @2xl/ledger:block">{gt`Reset credits`}</div>
          )}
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
      {fields.map(({ description, window }) =>
        description ? (
          <p key={`${window.kind}:${window.id}`} className="pb-2 text-xs text-muted-foreground">
            {description}
          </p>
        ) : null,
      )}
    </section>
  );
}
