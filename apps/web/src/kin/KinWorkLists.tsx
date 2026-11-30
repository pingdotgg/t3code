import { KIN_MORE_FAILED, KIN_RETRY, kinFailure } from "@t3tools/client-runtime/kin/kinAnswers";
import { kinEntryFacts } from "@t3tools/client-runtime/kin/kinAttention";
import { useAtomValue } from "@effect/atom-react";
import {
  KIN_LISTS,
  KIN_LIST_LABEL_MAX,
  KIN_LIST_WATCH,
  KIN_LIST_WATCHES_CHANGE,
  kinCategoryLabel,
  kinListCanOpenToTeam,
  kinListCanTogglePayments,
  kinListChips,
  kinListColumns,
  kinListOffersClients,
  kinListEditDraftOf,
  kinListEditInput,
  kinListFooter,
  kinListGroupings,
  kinListHeader,
  kinListNarrowings,
  kinListNothing,
  kinListRow,
  kinListStateLabel,
  kinListCheckDraftOf,
  kinListCheckFields,
  kinListCheckInput,
  kinListCheckWords,
  kinListRemindChoices,
  kinListWatches,
  kinListWatchesEditable,
  type KinListCheckDraft,
  type KinListFilter,
  type KinListRowView,
} from "@t3tools/client-runtime/kin/kinLists";
import { KIN_MONEY_FORMS } from "@t3tools/client-runtime/kin/kinMoneyForms";
import type { KinWorkRef } from "@t3tools/client-runtime/kin/kinWork";
import { kinWorkDayOf } from "@t3tools/client-runtime/kin/kinWork";
import { kinMoneyListChips } from "@t3tools/client-runtime/kin/kinMoney";
import type { KinWorkLive } from "@t3tools/client-runtime/kin/kinWorkStream";
import type {
  KinListDefinition,
  KinListGroupBy,
  KinListId,
  KinListUpdateInput,
  KinRecordKey,
} from "@t3tools/contracts";
import { PlusIcon, Settings2Icon, TableIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";

import { Alert, AlertDescription } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Switch } from "../components/ui/switch";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { cn } from "../lib/utils";
import {
  KinWorkNotice,
  KinWorkRowSkeletons,
  KinWorkSection,
  KinLoadFailed,
  KinWorkStaleLine,
} from "./KinWorkParts";
import { KinNewExpenseDialog, KinNewInvoiceDialog } from "./KinMoneyForms";
import { KinBillsAddedLink } from "./KinBills";
import { KinWorkStateIcon } from "./KinWorkStateIcon";
import { kinClient } from "./kinClient";
import { KinPlaceCombobox } from "./KinPlaceCombobox";
import {
  useKinListChanges,
  useKinListContext,
  useKinListEntries,
  useKinLists,
} from "./useKinMoney";
import { useNowMinuteMs } from "./useKinClock";
import { useKinWorkChoices, type KinWorkDirectory, type KinWorkTarget } from "./useKinWork";
import { useKinAttention } from "./useKinAttention";
import { useKinOwnerLevel } from "./useKinOwnerLevel";
import { useKinSectionNamed, useKinSectionOn, useKinShell } from "./useKinShell";

const ANY = "any";
const NONE = "none";
// "No client" in the client filter: not a client, so its key can never be a record's.
const NO_CLIENT: KinWorkRef = { key: "none", title: KIN_LISTS.noClient };

/** One list, found among all of them: its page once it is known, or why there isn't one. */
export function KinWorkListPage(
  props: KinWorkTarget & {
    readonly list: KinListId;
    readonly live: KinWorkLive;
    readonly stale: boolean;
    readonly directory: KinWorkDirectory;
    readonly initial: KinListFilter;
    readonly openKey: KinRecordKey | null;
    readonly onOpenKey: (key: KinRecordKey) => void;
    readonly onGone: () => void;
    /** The page around it already says the list's name, so the list doesn't say it again. */
    readonly titled?: boolean;
    /** Opens bills added in bulk, where Expenses links to them. */
    readonly onBills?: (batchId: string | null) => void;
  },
) {
  // A list that was put away is still a page: that is where it is brought back.
  const lists = useKinLists(props, {
    enabled: true,
    archived: true,
  });
  const { state } = lists;
  if (state._tag === "refused") return <KinWorkNotice {...KIN_LISTS.onlyOwner} />;
  if (state._tag === "loading") {
    return (
      <div className="mx-auto w-full max-w-3xl p-4" role="status" aria-label="Loading list">
        <KinWorkRowSkeletons />
      </div>
    );
  }
  const def =
    state._tag === "ready" ? state.value.lists.find((one) => one.list === props.list) : undefined;
  if (def === undefined) {
    const failure = kinFailure(state._tag === "failed" ? state.cause : null, "");
    const retry = state._tag !== "ready" && failure.retry;
    return (
      <KinWorkNotice
        title={state._tag === "ready" ? KIN_LISTS.listGone : KIN_LISTS.loadFailed}
        detail={state._tag === "ready" ? KIN_LISTS.goneDetail : failure.text.trim()}
        action={
          <Button size="sm" variant="outline" onClick={retry ? lists.refresh : props.onGone}>
            {retry ? KIN_RETRY : "Open Docs"}
          </Button>
        }
      />
    );
  }
  return <KinListEntries {...props} def={def} />;
}

type Layout = "rows" | "table";
const GROUP_NONE: KinListGroupBy = "none";

function KinListEntries(
  props: KinWorkTarget & {
    readonly def: KinListDefinition;
    readonly live: KinWorkLive;
    readonly stale: boolean;
    readonly directory: KinWorkDirectory;
    readonly initial: KinListFilter;
    readonly openKey: KinRecordKey | null;
    readonly onOpenKey: (key: KinRecordKey) => void;
    readonly titled?: boolean;
    readonly onBills?: (batchId: string | null) => void;
  },
) {
  const { def } = props;
  const context = useKinListContext(props, props.directory);
  const canEdit = useAtomValue(kinClient.workListUpdate.permissionAtom(props.environmentId));
  const { state, entries, totals } = useKinListEntries(
    props,
    def.list,
    props.initial,
    props.stale ? null : props.live.seq,
  );
  const [layout, setLayout] = useState<Layout>("rows");
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const canInvoice = useAtomValue(kinClient.workNewInvoice.permissionAtom(props.environmentId));
  const canExpense = useAtomValue(kinClient.workNewExpense.permissionAtom(props.environmentId));
  // Invoices and Expenses take a new one typed by hand; no other list has a form of its own.
  const adds =
    def.archivedAt !== null
      ? null
      : def.list === "invoices" && canInvoice
        ? KIN_MONEY_FORMS.invoice.title
        : def.list === "expenses" && canExpense
          ? KIN_MONEY_FORMS.expense.title
          : null;
  const { filter } = state;
  const header = kinListHeader(def, filter, totals, state.total, context.yearStartMonth);
  const rows = state.records.map((record) =>
    kinListRow(record, def, context, { party: filter.party?.key ?? null }),
  );
  const columns = kinListColumns(def, state.records);
  const narrowings = kinListNarrowings(filter, def);
  const groupings = kinListGroupings(def);
  const { clients } = useKinWorkChoices(props, true);
  const clientsOn = useKinSectionOn(props.environmentId, "clients");
  const named = useKinSectionNamed(props.environmentId);
  const category = filter.noCategory ? NONE : (filter.category ?? ANY);
  const nothing = kinListNothing(def, filter);
  const footer = kinListFooter(rows.length, state.total, state.more);
  const searchId = useId();
  const watches = kinListWatches(def);
  const ownerLevel = useKinOwnerLevel(props.environmentId);
  const shell = useKinShell(props.environmentId);
  // Late, due today or off its check, in the host's own words: the pulse read Tasks shares.
  const facts = kinEntryFacts(useKinAttention(props));
  // Money's own lists open on its few tabs; every other list keeps a chip per status.
  const month = kinWorkDayOf(new Date(useNowMinuteMs())).slice(0, 7);
  const chips = kinMoneyListChips(def, filter, month) ?? kinListChips(def, filter);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-8 scrollbar-gutter-both">
      <div
        className={cn(
          "mx-auto flex w-full flex-col gap-3 px-4 pt-3",
          layout === "table" ? "max-w-6xl" : "max-w-3xl",
        )}
      >
        <div className="flex items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {props.titled === true ? null : (
              <h2 className="truncate text-base font-medium text-foreground">{def.name}</h2>
            )}
            {def.archivedAt === null ? null : (
              <p className="text-xs text-muted-foreground">
                {KIN_LISTS.archived}. {KIN_LISTS.edit.archiveDetail}
              </p>
            )}
            {kinListWatchesEditable(def, shell, canEdit) ? (
              <KinListWatchControls {...props} def={def} />
            ) : watches.length === 0 ? null : (
              <div className="flex flex-col text-xs text-muted-foreground">
                {watches.map((line) => (
                  <p key={line}>{line}</p>
                ))}
                {ownerLevel ? <p>{KIN_LIST_WATCHES_CHANGE}</p> : null}
              </div>
            )}
          </div>
          {adds === null ? null : (
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <PlusIcon />
              {adds}
            </Button>
          )}
          {canEdit ? (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              <Settings2Icon />
              {KIN_LISTS.edit.title}
            </Button>
          ) : null}
        </div>
        {props.stale || state.stale ? (
          <KinWorkStaleLine environmentId={props.environmentId} onRetry={entries.refresh} />
        ) : null}
        {def.list === "expenses" && props.onBills !== undefined ? (
          <KinBillsAddedLink {...props} onOpen={props.onBills} />
        ) : null}
        <div className="-mx-1 overflow-x-auto px-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <ToggleGroup
            variant="pill"
            size="sm"
            aria-label={KIN_LISTS.entry.status}
            value={[chips.find((chip) => chip.selected)?.id ?? "all"]}
            onValueChange={(value) => {
              const chip = chips.find((held) => held.id === value[0]);
              if (chip !== undefined) entries.setFilter(chip.filter);
            }}
          >
            {chips.map((chip) => (
              <Toggle key={chip.id} value={chip.id}>
                {chip.label}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <Input
              id={searchId}
              type="search"
              aria-label={KIN_LISTS.search}
              placeholder={KIN_LISTS.search}
              value={filter.text}
              onChange={(event) =>
                entries.setFilter({ ...filter, text: event.currentTarget.value })
              }
            />
          </div>
          {groupings.length > 1 ? (
            <Select
              value={filter.groupBy}
              onValueChange={(value) => {
                const groupBy = groupings.find((held) => held === value) ?? GROUP_NONE;
                entries.setFilter({ ...filter, groupBy });
              }}
            >
              <SelectTrigger className="w-full min-w-0 sm:w-52" aria-label={KIN_LISTS.groupBy}>
                <SelectValue>
                  {filter.groupBy === "none"
                    ? KIN_LISTS.groupBy
                    : `By ${KIN_LISTS.group[filter.groupBy].toLowerCase()}`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {groupings.map((groupBy) => (
                  <SelectItem key={groupBy} value={groupBy}>
                    {groupBy === "none" ? "No grouping" : KIN_LISTS.group[groupBy]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {def.categories.length === 0 ? null : (
            <Select
              value={category}
              onValueChange={(value) =>
                entries.setFilter({
                  ...filter,
                  noCategory: value === NONE,
                  category: value === ANY || value === NONE ? null : value,
                })
              }
            >
              <SelectTrigger
                className="w-full min-w-0 sm:w-44"
                aria-label={KIN_LISTS.entry.category}
              >
                <SelectValue>
                  {category === ANY
                    ? KIN_LISTS.anyCategory
                    : category === NONE
                      ? KIN_LISTS.noCategory
                      : kinCategoryLabel(category, def)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                <SelectItem value={ANY}>{KIN_LISTS.anyCategory}</SelectItem>
                {def.categories.map((held) => (
                  <SelectItem key={held} value={held}>
                    {kinCategoryLabel(held, def)}
                  </SelectItem>
                ))}
                <SelectItem value={NONE}>{KIN_LISTS.noCategory}</SelectItem>
              </SelectPopup>
            </Select>
          )}
          {!clientsOn || !kinListOffersClients(state.records, filter) ? null : (
            <div className="w-full min-w-0 sm:w-44">
              <KinPlaceCombobox
                target={props}
                noun="client"
                label={named(KIN_LISTS.clientFilter)}
                labelHidden
                placeholder={named(KIN_LISTS.anyClient)}
                value={filter.noParty ? NO_CLIENT : filter.party}
                choices={clients}
                extra={NO_CLIENT}
                onChange={(party) =>
                  entries.setFilter(
                    party?.key === NO_CLIENT.key
                      ? { ...filter, noParty: true, party: null }
                      : { ...filter, noParty: false, party },
                  )
                }
              />
            </div>
          )}
          <div>
            <ToggleGroup
              aria-label="Layout"
              value={[layout]}
              onValueChange={(value) => {
                if (value[0] === "rows" || value[0] === "table") setLayout(value[0]);
              }}
            >
              <Toggle value="rows">{KIN_LISTS.rows}</Toggle>
              <Toggle value="table">
                <TableIcon />
                {KIN_LISTS.table}
              </Toggle>
            </ToggleGroup>
          </div>
        </div>
        {narrowings.length === 0 ? null : (
          <div className="flex flex-wrap gap-1.5">
            {narrowings.map((narrowing) => (
              <Button
                key={narrowing.id}
                size="xs"
                variant="outline"
                aria-label={`${narrowing.label}. Clear`}
                onClick={() => entries.setFilter(narrowing.cleared)}
              >
                {narrowing.label}
                <XIcon />
              </Button>
            ))}
          </div>
        )}
        {state.loading || state.failed !== null ? null : (
          <dl className="flex flex-wrap items-end gap-x-6 gap-y-1 px-2">
            {header.figures.map((figure, index) => (
              <div key={figure.id} className="flex flex-col">
                {figure.label === null ? null : (
                  <dt className="text-xs text-muted-foreground">{figure.label}</dt>
                )}
                <dd
                  className={cn(
                    "flex flex-col tracking-tight tabular-nums",
                    index === 0
                      ? "text-lg font-semibold text-foreground"
                      : "text-sm text-muted-foreground",
                  )}
                >
                  {figure.lines.map((line) => (
                    <span key={line}>{line}</span>
                  ))}
                </dd>
              </div>
            ))}
            {header.count === null ? null : (
              <div className="pb-0.5 text-xs text-muted-foreground tabular-nums">
                {header.count}
              </div>
            )}
          </dl>
        )}
        {header.groups.length === 0 ? null : (
          <ul aria-label={KIN_LISTS.group[filter.groupBy]} className="flex flex-col">
            {header.groups.map((group) => {
              const { narrowed } = group;
              const body = (
                <>
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                    {group.label}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {group.count}
                  </span>
                  <span className="flex w-36 shrink-0 flex-col items-end text-sm text-foreground tabular-nums">
                    {group.totals.map((line) => (
                      <span key={line}>{line}</span>
                    ))}
                    {group.billed === null ? null : (
                      <span className="text-xs text-muted-foreground">{group.billed}</span>
                    )}
                  </span>
                </>
              );
              return (
                <li key={group.key} className="border-b border-border/60 last:border-b-0">
                  {narrowed === null ? (
                    <div className="flex items-start gap-3 px-2 py-1.5">{body}</div>
                  ) : (
                    <button
                      type="button"
                      aria-pressed={group.selected}
                      onClick={() => entries.setFilter(narrowed)}
                      className="flex w-full items-start gap-3 rounded-md px-2 py-1.5 text-start outline-none ring-ring hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset aria-pressed:bg-accent"
                    >
                      {body}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <div className={cn(state.refreshing && "opacity-70")}>
          {state.loading ? (
            <div role="status" aria-label="Loading entries">
              <KinWorkRowSkeletons />
            </div>
          ) : state.failed !== null ? (
            <KinLoadFailed
              what={KIN_LISTS.entriesFailed}
              cause={state.failed}
              onRetry={entries.refresh}
              className="py-4"
            />
          ) : rows.length === 0 ? (
            <KinWorkNotice {...nothing} />
          ) : layout === "table" ? (
            <Table pinFirstColumn>
              <TableHeader>
                <TableRow>
                  {columns.map((column) => (
                    <TableHead key={column.id} className={cn(column.numeric && "text-right")}>
                      {column.label}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow
                    key={row.key}
                    data-state={row.key === props.openKey ? "selected" : undefined}
                  >
                    {columns.map((column) => (
                      <TableCell key={column.id}>
                        <div
                          className={cn(
                            "max-w-64 truncate",
                            column.numeric && "text-right tabular-nums",
                          )}
                        >
                          {column.id === "title" ? (
                            <button
                              type="button"
                              aria-label={row.accessibilityLabel}
                              onClick={() => props.onOpenKey(row.key)}
                              className="flex max-w-full items-center gap-2 rounded-sm text-start outline-none ring-ring hover:underline focus-visible:ring-2 focus-visible:ring-inset"
                            >
                              <span className="truncate text-foreground">{row.title}</span>
                              <span className="shrink-0 text-muted-foreground">{row.key}</span>
                            </button>
                          ) : column.id === "state" && facts.has(row.key) ? (
                            <span className="text-destructive-foreground">
                              {facts.get(row.key)?.join(" ")}
                            </span>
                          ) : column.id === "due" && row.late ? (
                            <span className="text-destructive-foreground">
                              {row.cells[column.id]}
                            </span>
                          ) : (
                            (row.cells[column.id] ?? "")
                          )}
                        </div>
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <ul className="flex flex-col">
              {rows.map((row) => (
                <li key={row.key} className="border-b border-border/60 last:border-b-0">
                  <KinListRow
                    row={row}
                    facts={facts.get(row.key)}
                    onOpen={() => props.onOpenKey(row.key)}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
        {footer === null ? null : (
          <div className="flex items-center gap-3 px-2">
            <p className="text-xs text-muted-foreground" role="status">
              {state.moreFailed ? KIN_MORE_FAILED : footer}
            </p>
            <Button
              size="xs"
              variant="outline"
              disabled={state.loadingMore}
              aria-busy={state.loadingMore}
              onClick={() => void entries.loadMore()}
            >
              {state.moreFailed ? KIN_RETRY : "Show more"}
            </Button>
          </div>
        )}
      </div>
      {editing ? (
        <KinListSettings
          {...props}
          def={def}
          onClose={() => {
            setEditing(false);
            // What the list adds up depends on its settings, so its figures are read again.
            entries.refresh();
          }}
        />
      ) : null}
      {!adding ? null : def.list === "invoices" ? (
        <KinNewInvoiceDialog
          {...props}
          party={filter.party}
          onOpenKey={props.onOpenKey}
          onClose={() => setAdding(false)}
        />
      ) : (
        <KinNewExpenseDialog
          {...props}
          onOpenKey={props.onOpenKey}
          onClose={() => setAdding(false)}
        />
      )}
    </div>
  );
}

/** An entry of any list as a row: what it is, where it stands, and its amount when it has one. */
export function KinListRow(props: {
  readonly row: KinListRowView;
  /** What the host says of it being late, due today or off its check. */
  readonly facts?: ReadonlyArray<string> | undefined;
  readonly onOpen: () => void;
}) {
  const { row } = props;
  return (
    <button
      type="button"
      aria-label={row.accessibilityLabel}
      onClick={props.onOpen}
      className="flex w-full items-start gap-3 rounded-md px-2 py-2 text-start outline-none ring-ring hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset"
    >
      <span className="pt-0.5">
        <KinWorkStateIcon state={row.state} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          className={cn(
            "line-clamp-2 text-sm",
            row.state === "dropped" ? "text-muted-foreground line-through" : "text-foreground",
          )}
        >
          {row.title}
        </span>
        <span className="truncate text-xs text-muted-foreground">{row.line}</span>
        {props.facts === undefined ? null : (
          <span className="text-xs text-destructive-foreground">{props.facts.join(" ")}</span>
        )}
      </span>
      {row.late ? (
        <Badge size="sm" variant="error">
          {KIN_LISTS.late}
        </Badge>
      ) : null}
      {row.amount === null ? null : (
        <span className="flex shrink-0 flex-col items-end gap-0.5">
          <span className="text-sm text-foreground tabular-nums">{row.amount}</span>
          {row.owed === null ? null : (
            <span className="text-xs text-muted-foreground tabular-nums">{row.owed}</span>
          )}
        </span>
      )}
    </button>
  );
}

/** A list's own settings: what it and its statuses are called, which details it keeps, and putting it away. */
// A fixed number in a check, not a field: field keys start with a letter.
const A_NUMBER = "#number";

/** What Kin watches on a section list, set by the owner level here: its reminder day and its check. */
function KinListWatchControls(props: KinWorkTarget & { readonly def: KinListDefinition }) {
  const { def, orgId } = props;
  const changes = useKinListChanges(props);
  const [draft, setDraft] = useState<KinListCheckDraft | null>(null);
  const remind = kinListRemindChoices(def);
  const numbers = kinListCheckFields(def);
  const rule = kinListCheckWords(def);
  const send = (patch: Pick<KinListUpdateInput, "remindOn" | "check">) =>
    changes.send({ orgId, list: def.list, rev: def.rev, accept: ["remindOn", "check"], ...patch });
  const save = async (held: KinListCheckDraft) => {
    const checked = kinListCheckInput(held);
    if (!checked.ok) return changes.setProblem(checked.problem);
    if (await send({ check: checked.check })) setDraft(null);
  };
  const others = draft === null ? [] : numbers.filter((field) => field.key !== draft.field);
  return (
    <div className="flex flex-col gap-1.5 pt-1 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <span>{KIN_LIST_WATCH.remindOn}</span>
        <Select
          value={remind.current}
          disabled={changes.busy}
          onValueChange={(id) => {
            const choice = remind.choices.find((one) => one.id === id);
            if (choice !== undefined && id !== remind.current)
              void send({ remindOn: choice.remindOn });
          }}
        >
          <SelectTrigger size="xs" className="w-auto min-w-0" aria-label={KIN_LIST_WATCH.remindOn}>
            <SelectValue>
              {remind.choices.find((one) => one.id === remind.current)?.label}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {remind.choices.map((choice) => (
              <SelectItem key={choice.id} value={choice.id}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {numbers.length === 0 && rule === null ? null : draft === null ? (
        <div className="flex flex-wrap items-center gap-2">
          <span>{KIN_LIST_WATCH.warnWhen}</span>
          <span className="text-foreground">{rule ?? KIN_LIST_WATCH.notSet}</span>
          {numbers.length === 0 ? null : (
            <Button
              size="xs"
              variant="outline"
              disabled={changes.busy}
              onClick={() => {
                changes.dismiss();
                setDraft(kinListCheckDraftOf(def));
              }}
            >
              {KIN_LIST_WATCH.change}
            </Button>
          )}
          {rule === null ? null : (
            <Button
              size="xs"
              variant="ghost"
              disabled={changes.busy}
              onClick={() => void send({ check: null })}
            >
              {KIN_LIST_WATCH.stop}
            </Button>
          )}
        </div>
      ) : (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save(draft);
          }}
        >
          <span>{KIN_LIST_WATCH.warnWhen}</span>
          <Select
            value={draft.field}
            disabled={changes.busy}
            onValueChange={(field) =>
              field !== null &&
              setDraft({ ...draft, field, other: draft.other === field ? "" : draft.other })
            }
          >
            <SelectTrigger size="xs" className="w-auto min-w-0" aria-label={KIN_LIST_WATCH.field}>
              <SelectValue>
                {numbers.find((field) => field.key === draft.field)?.label ?? draft.field}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {numbers.map((field) => (
                <SelectItem key={field.key} value={field.key}>
                  {field.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Select
            value={draft.side}
            disabled={changes.busy}
            onValueChange={(side) =>
              (side === "below" || side === "above") && setDraft({ ...draft, side })
            }
          >
            <SelectTrigger size="xs" className="w-auto min-w-0" aria-label={KIN_LIST_WATCH.side}>
              <SelectValue>{KIN_LIST_WATCH[draft.side]}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              <SelectItem value="below">{KIN_LIST_WATCH.below}</SelectItem>
              <SelectItem value="above">{KIN_LIST_WATCH.above}</SelectItem>
            </SelectPopup>
          </Select>
          <Select
            value={draft.other === "" ? A_NUMBER : draft.other}
            disabled={changes.busy}
            onValueChange={(other) =>
              other !== null && setDraft({ ...draft, other: other === A_NUMBER ? "" : other })
            }
          >
            <SelectTrigger size="xs" className="w-auto min-w-0" aria-label={KIN_LIST_WATCH.compare}>
              <SelectValue>
                {others.find((field) => field.key === draft.other)?.label ?? KIN_LIST_WATCH.aNumber}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              <SelectItem value={A_NUMBER}>{KIN_LIST_WATCH.aNumber}</SelectItem>
              {others.map((field) => (
                <SelectItem key={field.key} value={field.key}>
                  {field.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {draft.other === "" ? (
            <div className="w-24">
              <Input
                size="sm"
                inputMode="decimal"
                aria-label={KIN_LIST_WATCH.number}
                value={draft.number}
                disabled={changes.busy}
                autoComplete="off"
                onChange={(event) => setDraft({ ...draft, number: event.target.value })}
              />
            </div>
          ) : null}
          <Button type="submit" size="xs" disabled={changes.busy}>
            {KIN_LIST_WATCH.save}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={changes.busy}
            onClick={() => {
              changes.dismiss();
              setDraft(null);
            }}
          >
            {KIN_LIST_WATCH.cancel}
          </Button>
        </form>
      )}
      {changes.problem === null ? null : (
        <Alert variant="error">
          <AlertDescription>{changes.problem}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function KinListSettings(
  props: KinWorkTarget & { readonly def: KinListDefinition; readonly onClose: () => void },
) {
  const { def, orgId } = props;
  const changes = useKinListChanges(props);
  const [draft, setDraft] = useState(() => kinListEditDraftOf(def));
  const ids = {
    name: useId(),
    states: useId(),
    categories: useId(),
    payments: useId(),
    team: useId(),
  };
  const locked = def.builtIn;
  const save = async () => {
    const checked = kinListEditInput(orgId, def, draft);
    if (!checked.ok) return changes.setProblem(checked.problem);
    if (checked.input === null || (await changes.send(checked.input))) props.onClose();
  };
  const change = (patch: {
    readonly archived?: boolean;
    readonly retireFields?: ReadonlyArray<string>;
    readonly restoreFields?: ReadonlyArray<string>;
  }) => changes.send({ orgId, list: def.list, rev: def.rev, ...patch });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !changes.busy) props.onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{KIN_LISTS.edit.title}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-5">
              {locked ? (
                <p className="text-sm text-muted-foreground">{KIN_LISTS.edit.builtIn}</p>
              ) : null}
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={ids.name}>{KIN_LISTS.edit.name}</Label>
                <Input
                  id={ids.name}
                  value={draft.name}
                  maxLength={KIN_LIST_LABEL_MAX}
                  disabled={locked || changes.busy}
                  autoComplete="off"
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </div>
              <fieldset className="flex flex-col gap-2" aria-labelledby={ids.states}>
                <legend id={ids.states} className="text-sm font-medium text-foreground">
                  {KIN_LISTS.edit.states}
                </legend>
                {def.states.map((state) => (
                  <div key={state} className="flex items-center gap-2">
                    <KinWorkStateIcon state={state} />
                    <Input
                      aria-label={`Name for ${kinListStateLabel(null, state).toLowerCase()}`}
                      value={draft.stateLabels[state] ?? ""}
                      maxLength={KIN_LIST_LABEL_MAX}
                      disabled={locked || changes.busy}
                      autoComplete="off"
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          stateLabels: { ...draft.stateLabels, [state]: event.target.value },
                        })
                      }
                    />
                  </div>
                ))}
              </fieldset>
              {def.categories.length === 0 ? null : (
                <fieldset className="flex flex-col gap-2" aria-labelledby={ids.categories}>
                  <legend id={ids.categories} className="text-sm font-medium text-foreground">
                    {KIN_LISTS.edit.categories}
                  </legend>
                  {def.categories.map((held) => (
                    <div key={held} className="flex items-center gap-2">
                      <span className="w-28 shrink-0 truncate text-xs text-muted-foreground">
                        {kinCategoryLabel(held, null)}
                      </span>
                      <Input
                        aria-label={`Name for ${kinCategoryLabel(held, null)}`}
                        value={draft.categoryLabels[held] ?? ""}
                        placeholder={kinCategoryLabel(held, null)}
                        maxLength={KIN_LIST_LABEL_MAX}
                        disabled={locked || changes.busy}
                        autoComplete="off"
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            categoryLabels: { ...draft.categoryLabels, [held]: event.target.value },
                          })
                        }
                      />
                    </div>
                  ))}
                </fieldset>
              )}
              {kinListCanTogglePayments(def) ? (
                <div className="flex items-start gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <Label htmlFor={ids.payments}>{KIN_LISTS.edit.payments}</Label>
                    <p className="text-xs text-muted-foreground">{KIN_LISTS.edit.paymentsDetail}</p>
                  </div>
                  <Switch
                    id={ids.payments}
                    checked={draft.payments}
                    disabled={changes.busy}
                    onCheckedChange={(payments) => setDraft({ ...draft, payments })}
                  />
                </div>
              ) : null}
              {kinListCanOpenToTeam(def) ? (
                <div className="flex items-start gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <Label htmlFor={ids.team}>{KIN_LISTS.edit.team}</Label>
                    <p className="text-xs text-muted-foreground">{KIN_LISTS.edit.teamDetail}</p>
                  </div>
                  <Switch
                    id={ids.team}
                    checked={draft.team}
                    disabled={changes.busy}
                    onCheckedChange={(team) => setDraft({ ...draft, team })}
                  />
                </div>
              ) : null}
              {def.fields.length === 0 ? null : (
                <KinWorkSection title={KIN_LISTS.edit.fields}>
                  <ul className="flex flex-col gap-1">
                    {def.fields.map((field) => (
                      <li key={field.key} className="flex items-center gap-3">
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span
                            className={cn(
                              "truncate text-sm",
                              field.retired ? "text-muted-foreground" : "text-foreground",
                            )}
                          >
                            {field.label}
                          </span>
                          {field.retired ? (
                            <span className="text-xs text-muted-foreground">
                              {KIN_LISTS.edit.retired}
                            </span>
                          ) : null}
                        </span>
                        {locked ? null : (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={changes.busy}
                            onClick={() =>
                              void change(
                                field.retired
                                  ? { restoreFields: [field.key] }
                                  : { retireFields: [field.key] },
                              )
                            }
                          >
                            {field.retired ? KIN_LISTS.edit.restore : KIN_LISTS.edit.retire}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </KinWorkSection>
              )}
              {changes.problem === null ? null : (
                <Alert variant="error">
                  <AlertDescription>{changes.problem}</AlertDescription>
                </Alert>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            {locked ? null : (
              <div className="me-auto">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={changes.busy}
                  title={def.archivedAt === null ? KIN_LISTS.edit.archiveDetail : undefined}
                  onClick={() =>
                    void change({ archived: def.archivedAt === null }).then((ok) => {
                      if (ok) props.onClose();
                    })
                  }
                >
                  {def.archivedAt === null ? KIN_LISTS.edit.archive : KIN_LISTS.edit.restoreList}
                </Button>
              </div>
            )}
            <Button type="button" variant="outline" disabled={changes.busy} onClick={props.onClose}>
              {KIN_LISTS.edit.cancel}
            </Button>
            <Button type="submit" disabled={locked || changes.busy} aria-busy={changes.busy}>
              {KIN_LISTS.edit.save}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
