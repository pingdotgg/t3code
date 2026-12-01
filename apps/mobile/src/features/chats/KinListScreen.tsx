import {
  KIN_MORE_FAILED,
  KIN_CHECK_CONNECTION,
  KIN_RETRY,
  kinFailure,
} from "@t3tools/client-runtime/kin/kinAnswers";
import {
  KIN_CALENDAR,
  kinCalendarDeviceKey,
  kinCalendarNotice,
  kinCalendarSwitchShown,
  type KinCalendarRowView,
} from "@t3tools/client-runtime/kin/kinCalendar";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { kinBillsEntry } from "@t3tools/client-runtime/kin/kinBills";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  KIN_DATES,
  kinAgendaWindow,
  kinDatesAgenda,
  kinDatesMonth,
  kinMonthWindow,
  kinOwnerToday,
  kinShiftMonth,
  type KinDatesEntry,
} from "@t3tools/client-runtime/kin/kinDates";
import { kinEntryFacts } from "@t3tools/client-runtime/kin/kinAttention";
import {
  KIN_LIST_DEFAULT_FILTER,
  KIN_LIST_WATCH,
  KIN_LIST_WATCHES_CHANGE,
  KIN_LISTS,
  kinCategoryLabel,
  kinListChips,
  kinListColumns,
  kinListOffersClients,
  kinListFilterParam,
  kinListFooter,
  kinListGroupings,
  kinListHeader,
  kinListFilterCleared,
  kinListFilterLabel,
  kinListNothing,
  kinListRow,
  kinListCheckDraftOf,
  kinListCheckFields,
  kinListCheckInput,
  kinListCheckWords,
  kinListRemindChoices,
  kinListWatches,
  kinListWatchesEditable,
  type KinListCheckDraft,
  type KinListColumn,
  type KinListFilter,
  type KinListRowView,
} from "@t3tools/client-runtime/kin/kinLists";
import {
  KIN_MONEY,
  kinListSettingsOnPhone,
  kinMoneyListChips,
} from "@t3tools/client-runtime/kin/kinMoney";
import { KIN_MONEY_FORMS } from "@t3tools/client-runtime/kin/kinMoneyForms";
import {
  kinListMonth,
  kinListTabs,
  kinMoneyListItems,
  kinMoneyListWorded,
  type KinInvoiceClientView,
  type KinMoneyListItem,
  type KinMoneyListRowView,
} from "@t3tools/client-runtime/kin/kinMoneyLists";
import { kinIsBankRegister } from "@t3tools/client-runtime/kin/kinShell";
import type { KinWorkRef } from "@t3tools/client-runtime/kin/kinWork";
import { KIN_WORK_HOME } from "@t3tools/client-runtime/kin/kinWorkHome";
import type { KinWorkLive } from "@t3tools/client-runtime/kin/kinWorkStream";
import {
  EnvironmentId,
  KinListId,
  KinOrgId,
  type KinListDefinition,
  type KinListUpdateInput,
  type KinRecordKey,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { KinMonthGrid } from "./components/KinMonthGrid";
import { KinWorkPlacePicker } from "./components/KinWorkPlacePicker";
import {
  KinMissingLink,
  KinWorkFrame,
  KinWorkLoading,
  KinWorkStaleNotice,
  KinWorkTextField,
  KinWorkToggleRow,
} from "./components/KinWorkPieces";
import { KinWorkStateSymbol } from "./components/KinWorkStateSymbol";
import { kinLines, useKinTextGrows } from "./components/kinTextGrows";
import { KinDateRowLine } from "./KinWorkMoney";
import { kinCalendarHiddenAtom, setKinCalendarShownAtom } from "./state/kinCalendarShown";
import { kinClient } from "./state/kinClient";
import { useKinBillBatches, useKinCanScanBills } from "./state/useKinBills";
import {
  useKinCalendar,
  useKinDates,
  useKinListChanges,
  useKinListContext,
  useKinListEntries,
  useKinLists,
  useKinRates,
} from "./state/useKinMoney";
import {
  refreshKinWorkLive,
  useKinWork,
  useKinWorkChoices,
  useKinWorkDirectory,
  type KinWorkDirectory,
  type KinWorkTarget,
} from "./state/useKinWork";
import { KinLoadFailed } from "./components/KinLoadFailed";
import { kinTabBar, kinTabFoot, useKinTab } from "./components/KinTab";
import { useKinAttention } from "./state/useKinAttention";
import { useKinSectionOn, useKinShell } from "./state/useKinShell";
import { useKinIsOwnerLevel } from "./state/kinChatOnly";

export type KinListParams = {
  readonly environmentId: string;
  readonly orgId: string;
  readonly list: string;
  /** A filter to open narrowed to, as a Money figure passes it. */
  readonly filter?: string;
};

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);
const decodeList = Schema.decodeUnknownOption(KinListId);
// "No client" in the client filter: not a client, so its key can never be a record's.
const NO_CLIENT: KinWorkRef = { key: "none", title: KIN_LISTS.noClient };

/** One list an agent set up, whatever it holds: its entries, narrowed and added up. */
export function KinListScreen({ route }: StaticScreenProps<KinListParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  const list = Option.getOrNull(decodeList(route.params.list));
  if (environmentId === null || orgId === null || list === null) {
    return (
      <KinWorkFrame title={KIN_LISTS.title} onBack={() => navigation.goBack()}>
        <KinMissingLink
          title="This link doesn't open a list"
          kind="entry"
          environmentId={environmentId}
          orgId={orgId}
        />
      </KinWorkFrame>
    );
  }
  // A fresh reader per list and filter: a link to another list never shows this one's rows.
  return (
    <KinListGate
      key={`${list}:${route.params.filter ?? ""}`}
      environmentId={environmentId}
      orgId={orgId}
      list={list}
      initial={kinListFilterParam(route.params.filter)}
    />
  );
}

/** A list shown as a section in the phone's dock: its page, as a tab. */
export function KinListTab(props: KinWorkTarget & { readonly list: KinListId }) {
  return <KinListGate {...props} initial={KIN_LIST_DEFAULT_FILTER} />;
}

function KinListGate(
  props: KinWorkTarget & { readonly list: KinListId; readonly initial: KinListFilter },
) {
  const navigation = useNavigation();
  const tab = useKinTab();
  const work = useKinWork(props);
  const ready = work._tag === "ready";
  const directory = useKinWorkDirectory(props, ready);
  const lists = useKinLists(props, {
    enabled: ready,
    archived: true,
  });
  // A tab has no Back: the dock is the way out.
  const back = tab === null ? () => navigation.goBack() : undefined;
  if (work._tag === "refused" || lists.state._tag === "refused") {
    return (
      <KinWorkFrame title={KIN_LISTS.title} onBack={back}>
        <EmptyState variant="plain" {...KIN_LISTS.onlyOwner} />
      </KinWorkFrame>
    );
  }
  if (work._tag !== "ready" || lists.state._tag === "loading") {
    return (
      <KinWorkFrame title={KIN_LISTS.title} onBack={back}>
        {work._tag === "failed" || work._tag === "offline" ? (
          <EmptyState
            variant="plain"
            title={KIN_LISTS.entriesFailed}
            detail={KIN_CHECK_CONNECTION}
          />
        ) : (
          <KinWorkLoading label="Loading list" />
        )}
      </KinWorkFrame>
    );
  }
  const def =
    lists.state._tag === "ready"
      ? lists.state.value.lists.find((one) => one.list === props.list)
      : undefined;
  if (def === undefined) {
    const found = lists.state._tag === "ready";
    const failure = kinFailure(lists.state._tag === "failed" ? lists.state.cause : null, "");
    const retry = !found && failure.retry;
    return (
      <KinWorkFrame title={KIN_LISTS.title} onBack={back}>
        <EmptyState
          variant="plain"
          title={found ? KIN_LISTS.listGone : KIN_LISTS.loadFailed}
          detail={found ? KIN_LISTS.goneDetail : failure.text.trim()}
          action={
            retry || back !== undefined ? (
              <Button
                tone="secondary"
                label={retry ? KIN_RETRY : "Back"}
                onPress={retry || back === undefined ? lists.refresh : back}
              />
            ) : undefined
          }
        />
      </KinWorkFrame>
    );
  }
  return (
    <KinListEntries
      {...props}
      def={def}
      live={work.live}
      stale={work.stale}
      directory={directory}
    />
  );
}

const TABLE_ROW = "h-14 justify-center border-b border-border-subtle px-3";

/**
 * The list as a table on a phone: the entry's name stays put while its columns scroll sideways.
 * Rows keep one height, so the pinned names and the scrolling cells stay on the same line.
 */
function KinListTable(props: {
  readonly columns: ReadonlyArray<KinListColumn>;
  readonly rows: ReadonlyArray<KinListRowView>;
  readonly onOpen: (key: KinRecordKey) => void;
}) {
  const [first, ...rest] = props.columns;
  if (first === undefined) return null;
  return (
    <View className="flex-row border-t border-border-subtle">
      <View className="w-40 border-r border-border bg-screen">
        <View className={`${TABLE_ROW} bg-grouped-card`}>
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {first.label}
          </Text>
        </View>
        {props.rows.map((row) => (
          <Pressable
            key={row.key}
            accessibilityRole="button"
            accessibilityLabel={row.accessibilityLabel}
            onPress={() => props.onOpen(row.key)}
            className={`${TABLE_ROW} active:opacity-60`}
          >
            <Text
              textRole="footnote"
              numberOfLines={2}
              className={row.closed ? "text-foreground-muted" : "text-foreground"}
            >
              {row.cells[first.id] ?? ""}
            </Text>
          </Pressable>
        ))}
      </View>
      <ScrollView horizontal className="flex-1" keyboardShouldPersistTaps="handled">
        <View>
          <View className="flex-row bg-grouped-card">
            {rest.map((column) => (
              <View key={column.id} className={`${TABLE_ROW} w-32`}>
                <Text
                  textRole="footnote"
                  numberOfLines={1}
                  className={
                    column.numeric
                      ? "text-right font-t3-medium text-foreground-muted"
                      : "font-t3-medium text-foreground-muted"
                  }
                >
                  {column.label}
                </Text>
              </View>
            ))}
          </View>
          {props.rows.map((row) => (
            <Pressable
              key={row.key}
              accessible={false}
              onPress={() => props.onOpen(row.key)}
              className="flex-row active:opacity-60"
            >
              {rest.map((column) => (
                <View key={column.id} className={`${TABLE_ROW} w-32`}>
                  <Text
                    textRole="footnote"
                    numberOfLines={2}
                    className={
                      column.numeric
                        ? "text-right tabular-nums text-foreground"
                        : column.id === "due" && row.late
                          ? "text-danger-foreground"
                          : "text-foreground"
                    }
                  >
                    {row.cells[column.id] ?? ""}
                  </Text>
                </View>
              ))}
            </Pressable>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

/** A list's one filter, like Tasks': its state, category and client, how it splits, and the table. */
function kinListFilterMenu(props: {
  readonly def: KinListDefinition;
  readonly filter: KinListFilter;
  readonly groupings: ReadonlyArray<KinListFilter["groupBy"]>;
  readonly table: boolean;
  readonly onTable: (table: boolean) => void;
  readonly onChange: (filter: KinListFilter) => void;
  /** This month, `YYYY-MM`, for Expenses' month tab. */
  readonly month: string;
}): AppBarMenu {
  const { def, filter, onChange } = props;
  return {
    title: KIN_WORK_HOME.filter,
    icon: "line.3.horizontal.decrease.circle",
    items: [
      {
        id: "show",
        title: KIN_WORK_HOME.show,
        inline: true,
        items: (kinMoneyListChips(def, filter, props.month) ?? kinListChips(def, filter)).map(
          (chip) => ({
            id: `show:${chip.id}`,
            title: chip.label,
            selected: chip.selected,
            onPress: () => onChange(chip.filter),
          }),
        ),
      },
      ...(def.categories.length === 0
        ? []
        : [
            {
              id: "category",
              title: KIN_LISTS.entry.category,
              items: [
                {
                  id: "category:any",
                  title: KIN_LISTS.anyCategory,
                  selected: filter.category === null && !filter.noCategory,
                  onPress: () => onChange({ ...filter, category: null, noCategory: false }),
                },
                ...def.categories.map((category) => ({
                  id: `category:${category}`,
                  title: kinCategoryLabel(category, def),
                  selected: filter.category === category,
                  onPress: () => onChange({ ...filter, category, noCategory: false }),
                })),
                {
                  id: "category:none",
                  title: KIN_LISTS.noCategory,
                  selected: filter.noCategory,
                  onPress: () => onChange({ ...filter, category: null, noCategory: true }),
                },
              ],
            },
          ]),
      ...(props.groupings.length <= 1
        ? []
        : [
            {
              id: "group",
              title: KIN_LISTS.groupBy,
              items: props.groupings.map((groupBy) => ({
                id: `group:${groupBy}`,
                title: groupBy === "none" ? "No grouping" : KIN_LISTS.group[groupBy],
                selected: groupBy === filter.groupBy,
                onPress: () => onChange({ ...filter, groupBy }),
              })),
            },
          ]),
      {
        id: "view",
        title: KIN_LISTS.view,
        inline: true,
        items: [
          {
            id: "view:rows",
            title: KIN_LISTS.rows,
            selected: !props.table,
            onPress: () => props.onTable(false),
          },
          {
            id: "view:table",
            title: KIN_LISTS.table,
            selected: props.table,
            onPress: () => props.onTable(true),
          },
        ],
      },
    ],
  };
}

function KinListEntries(
  props: KinWorkTarget & {
    readonly def: KinListDefinition;
    readonly live: KinWorkLive;
    readonly stale: boolean;
    readonly directory: KinWorkDirectory;
    readonly initial: KinListFilter;
  },
) {
  const navigation = useNavigation();
  const tab = useKinTab();
  const { def, environmentId, orgId } = props;
  const context = useKinListContext(props, props.directory);
  const watches = kinListWatches(def);
  const ownerLevel = useKinIsOwnerLevel(environmentId);
  // Late, due today or off its check, in the host's own words: the pulse read Tasks shares.
  const facts = kinEntryFacts(useKinAttention(props));
  const canEdit = useAtomValue(kinClient.workListUpdate.permissionAtom(environmentId));
  const shell = useKinShell(environmentId);
  const canInvoice = useAtomValue(kinClient.workNewInvoice.permissionAtom(environmentId));
  const canExpense = useAtomValue(kinClient.workNewExpense.permissionAtom(environmentId));
  // Money's own lists ask the host for a count per tab, each client's figures, and bank matches.
  const worded = kinMoneyListWorded(def);
  const { state, entries, totals, beside } = useKinListEntries(
    props,
    def.list,
    props.initial,
    props.stale ? null : props.live.seq,
    worded
      ? {
          stateCounts: true,
          ...(def.list === "invoices" ? { partyTotals: true, invoiceDays: true } : {}),
          ...(kinIsBankRegister(def) ? { matches: true } : {}),
          ...(kinIsBankRegister(def) || def.list === "expenses" ? { newestFirst: true } : {}),
        }
      : {},
  );
  const rates = useKinRates(props, worded);
  const [flat, setFlat] = useState(false);
  const listRef = useRef<LegendListRef>(null);
  const { filter } = state;
  const { refresh } = entries;
  const rev = useRef(def.rev);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the host adds a list up by its settings, so its figures are read again when those change
  useEffect(() => {
    if (rev.current === def.rev) return;
    rev.current = def.rev;
    refresh();
  }, [def.rev, refresh]);
  const header = kinListHeader(def, filter, totals, state.total, context.yearStartMonth);
  const [table, setTable] = useState(false);
  // A Money list words its rows itself; the plain rows are built only where they show.
  const rows =
    worded && !table
      ? []
      : state.records.map((record) =>
          kinListRow(record, def, context, { party: filter.party?.key ?? null }),
        );
  const month = kinListMonth(beside.counts, context);
  const countedMonth = beside.counts?.month;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the company's month turned over under a held count, so the host is asked for this month's
  useEffect(() => {
    if (countedMonth !== undefined && countedMonth !== month) refresh();
  }, [countedMonth, month, refresh]);
  const tabs = worded ? kinListTabs(def, filter, month, beside.counts) : [];
  const items: ReadonlyArray<KinListItem> = table
    ? []
    : worded
      ? kinMoneyListItems({
          def,
          records: state.records,
          context,
          filter,
          matched: beside.matched,
          parties: beside.parties,
          omitted: beside.omitted,
          days: beside.days,
          flat,
          total: state.total,
          // Counts come from the same hosts that page newest first.
          dayOrdered: beside.counts !== null,
          rates,
        })
      : rows.map((row) => ({ kind: "plain", id: row.key, row }));
  const narrowed = kinListFilterLabel(def, filter);
  const { clients } = useKinWorkChoices(props, true);
  const clientsOn = useKinSectionOn(environmentId, "clients");
  const columns = kinListColumns(def, state.records);
  const groupings = kinListGroupings(def);
  const nothing = kinListNothing(def, filter);
  const footer = kinListFooter(state.records.length, state.total, state.more);
  const open = (task: KinRecordKey) =>
    navigation.navigate("KinWorkItem", { environmentId, orgId, task });
  const retry = () => {
    refreshKinWorkLive(props);
    entries.refresh();
  };
  const target = { environmentId: String(environmentId), orgId: String(orgId) };
  // Invoices and Expenses take a new one typed by hand; no other list has a form of its own.
  const add =
    def.archivedAt !== null
      ? null
      : def.list === "invoices" && canInvoice
        ? {
            accessibilityLabel: KIN_MONEY_FORMS.invoice.title,
            icon: "plus" as const,
            onPress: () =>
              navigation.navigate("KinInvoiceNew", {
                ...target,
                ...(filter.party === null
                  ? {}
                  : { party: filter.party.key, partyName: filter.party.title }),
              }),
          }
        : def.list === "expenses" && canExpense
          ? {
              accessibilityLabel: KIN_MONEY_FORMS.expense.title,
              icon: "plus" as const,
              onPress: () => navigation.navigate("KinExpenseNew", target),
            }
          : null;
  const actions = [
    ...(add === null ? [] : [add]),
    ...(canEdit && kinListSettingsOnPhone(def)
      ? [
          {
            accessibilityLabel: KIN_LISTS.edit.title,
            icon: "slider.horizontal.3" as const,
            onPress: () =>
              navigation.navigate("KinListSettings", {
                environmentId,
                orgId,
                list: def.list,
              }),
          },
        ]
      : []),
  ];
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar
        title={def.name}
        {...kinTabBar(tab, {
          onBack: () => navigation.goBack(),
          search: {
            value: filter.text,
            onChangeText: (text) => entries.setFilter({ ...filter, text }),
            placeholder: KIN_LISTS.search,
            closeAccessibilityLabel: "Close search",
            clearAccessibilityLabel: "Clear search",
          },
        })}
        refresh={{ accessibilityLabel: "Refresh", onPress: retry }}
        menus={[
          kinListFilterMenu({
            def,
            filter,
            groupings,
            table,
            onTable: setTable,
            onChange: entries.setFilter,
            month,
          }),
        ]}
        {...(actions.length === 0 ? {} : { actions })}
      />
      <ScreenContent surface="screen">
        <LegendList<KinListItem>
          ref={listRef}
          renderScrollComponent={NativeScrollView}
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          // The search field, or the dock on a tab, floats over the foot of the list.
          contentContainerStyle={{
            paddingBottom: tab === null ? 96 : kinTabFoot(tab.bottomClearance),
          }}
          data={items}
          keyExtractor={(item) => item.id}
          getItemType={(item) => item.kind}
          extraData={state}
          estimatedItemSize={68}
          recycleItems
          onEndReached={() => void entries.loadMore()}
          onEndReachedThreshold={0.5}
          ListHeaderComponent={
            <View className="gap-3 pb-1 pt-2">
              {kinListWatchesEditable(def, shell, canEdit) ? (
                <View className="px-4">
                  <KinListWatchControls {...props} />
                </View>
              ) : watches.length === 0 ? null : (
                <View className="px-5">
                  {watches.map((line) => (
                    <Text key={line} textRole="footnote" className="text-foreground-muted">
                      {line}
                    </Text>
                  ))}
                  {ownerLevel ? (
                    <Text textRole="footnote" className="text-foreground-muted">
                      {KIN_LIST_WATCHES_CHANGE}
                    </Text>
                  ) : null}
                </View>
              )}
              {props.stale || state.stale ? (
                <View className="px-4">
                  <KinWorkStaleNotice environmentId={environmentId} onRetry={retry} />
                </View>
              ) : null}
              {def.list === "expenses" ? <KinBillsAddedRow {...props} /> : null}
              {!clientsOn || !kinListOffersClients(state.records, filter) ? null : (
                <View className="px-4">
                  <ListSection>
                    <KinWorkPlacePicker
                      target={props}
                      noun="client"
                      icon="person.2"
                      label={KIN_LISTS.clientFilter}
                      none={KIN_LISTS.anyClient}
                      extra={NO_CLIENT}
                      held={filter.noParty ? NO_CLIENT : filter.party}
                      choices={clients}
                      disabled={false}
                      onPick={(party) =>
                        entries.setFilter(
                          party?.key === NO_CLIENT.key
                            ? { ...filter, noParty: true, party: null }
                            : { ...filter, noParty: false, party },
                        )
                      }
                    />
                  </ListSection>
                </View>
              )}
              {tabs.length === 0 ? null : (
                <KinListTabStrip
                  tabs={tabs}
                  onPick={(next) => {
                    setFlat(false);
                    entries.setFilter(next);
                  }}
                />
              )}
              {narrowed === null || worded ? null : (
                <View className="flex-row px-4">
                  <Chip
                    label={narrowed}
                    selected
                    trailingIcon="xmark"
                    accessibilityLabel={`Showing ${narrowed}. ${KIN_WORK_HOME.clearFilter}`}
                    onPress={() => entries.setFilter(kinListFilterCleared(filter))}
                  />
                </View>
              )}
              {state.loading || state.failed !== null ? null : (
                <View className="flex-row flex-wrap items-end gap-x-6 gap-y-2 px-5">
                  {header.figures.map((figure, index) => (
                    <View key={figure.id} className="gap-0.5">
                      {figure.label === null ? null : (
                        <Text textRole="footnote" className="text-foreground-muted">
                          {figure.label}
                        </Text>
                      )}
                      {figure.lines.map((line) => (
                        <Text
                          key={line}
                          textRole={index === 0 ? "title" : "body"}
                          selectable
                          className={
                            index === 0
                              ? "font-t3-bold tabular-nums text-foreground"
                              : "tabular-nums text-foreground"
                          }
                        >
                          {line}
                        </Text>
                      ))}
                    </View>
                  ))}
                  {header.count === null ? null : (
                    <Text textRole="footnote" className="pb-0.5 text-foreground-muted">
                      {header.count}
                    </Text>
                  )}
                </View>
              )}
              {header.groups.length === 0 ? null : (
                <View className="px-4">
                  <ListSection>
                    {header.groups.map((group) => {
                      const { narrowed } = group;
                      return (
                        <Pressable
                          key={group.key}
                          accessibilityRole={narrowed === null ? "text" : "button"}
                          accessibilityState={{ selected: group.selected }}
                          accessibilityLabel={[
                            group.label,
                            group.count,
                            ...group.totals,
                            group.billed,
                          ]
                            .filter((part) => part !== null)
                            .join(". ")}
                          disabled={narrowed === null}
                          onPress={() =>
                            narrowed === null ? undefined : entries.setFilter(narrowed)
                          }
                          className="min-h-11 flex-row items-center gap-3 bg-grouped-card px-4 py-2.5 active:opacity-60"
                        >
                          <View className="min-w-0 flex-1">
                            <Text
                              textRole="body"
                              numberOfLines={1}
                              className={
                                group.selected
                                  ? "font-t3-medium text-foreground"
                                  : "text-foreground"
                              }
                            >
                              {group.label}
                            </Text>
                            <Text textRole="footnote" className="text-foreground-muted">
                              {group.count}
                            </Text>
                          </View>
                          <View className="items-end">
                            {group.totals.map((line) => (
                              <Text
                                key={line}
                                textRole="body"
                                className="tabular-nums text-foreground"
                              >
                                {line}
                              </Text>
                            ))}
                            {group.billed === null ? null : (
                              <Text
                                textRole="footnote"
                                className="tabular-nums text-foreground-muted"
                              >
                                {group.billed}
                              </Text>
                            )}
                          </View>
                        </Pressable>
                      );
                    })}
                  </ListSection>
                </View>
              )}
              {table && rows.length > 0 ? (
                <KinListTable columns={columns} rows={rows} onOpen={open} />
              ) : null}
            </View>
          }
          ListEmptyComponent={
            table && rows.length > 0 ? null : (
              <View className="px-4 pt-4">
                {state.loading ? (
                  <KinWorkLoading label="Loading entries" />
                ) : state.failed !== null ? (
                  <KinLoadFailed
                    title={KIN_LISTS.entriesFailed}
                    cause={state.failed}
                    onRetry={entries.refresh}
                  />
                ) : (
                  <EmptyState variant="plain" {...nothing} />
                )}
              </View>
            )
          }
          ListFooterComponent={
            footer === null ? null : (
              <View className="items-start gap-2 px-5 py-4">
                <Text textRole="footnote" className="text-foreground-muted">
                  {state.moreFailed ? KIN_MORE_FAILED : footer}
                </Text>
                {state.more ? (
                  <Button
                    tone="secondary"
                    size="compact"
                    label={state.moreFailed ? KIN_RETRY : "Show more"}
                    loading={state.loadingMore}
                    disabled={state.loadingMore}
                    onPress={() => void entries.loadMore()}
                  />
                ) : null}
              </View>
            )
          }
          renderItem={({ item }) => {
            switch (item.kind) {
              case "plain":
                return (
                  <KinListRowLine
                    row={item.row}
                    facts={facts.get(item.row.key)}
                    onPress={() => open(item.row.key)}
                  />
                );
              case "row":
                return <KinMoneyListLine row={item.row} onPress={() => open(item.row.opens)} />;
              case "day":
                return (
                  <Text
                    textRole="footnote"
                    accessibilityRole="header"
                    className="px-5 pb-1 pt-4 font-t3-medium text-foreground-muted"
                  >
                    {item.label}
                  </Text>
                );
              case "owing":
                return (
                  <KinInvoiceClientLine
                    owing={item.owing}
                    onPress={() =>
                      entries.setFilter(
                        item.owing.party === null
                          ? { ...filter, noParty: true, party: null }
                          : { ...filter, noParty: false, party: item.owing.party },
                      )
                    }
                  />
                );
              case "every":
                return (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setFlat(true);
                      void listRef.current?.scrollToOffset({ offset: 0, animated: false });
                    }}
                    className="min-h-12 flex-row items-center px-5 active:opacity-60"
                  >
                    <Text textRole="body" className="flex-1 font-t3-medium text-accent-foreground">
                      {item.label}
                    </Text>
                    <SymbolView
                      name="chevron.right"
                      size={13}
                      tintColorClassName="accent-icon-muted"
                    />
                  </Pressable>
                );
            }
          }}
        />
      </ScreenContent>
    </View>
  );
}

type KinListItem =
  | { readonly kind: "plain"; readonly id: string; readonly row: KinListRowView }
  | KinMoneyListItem;

/** Money's tabs, each with the host's count, and any narrowing no tab names; scrolls sideways. */
function KinListTabStrip(props: {
  readonly tabs: ReturnType<typeof kinListTabs>;
  readonly onPick: (filter: KinListFilter) => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ paddingHorizontal: 16, gap: 8 }}
    >
      {props.tabs.map((tab) => (
        <Chip
          key={tab.id}
          label={tab.count === null ? tab.label : `${tab.label} ${tab.count}`}
          selected={tab.selected}
          accessibilityLabel={tab.count === null ? tab.label : `${tab.label}, ${tab.count}`}
          onPress={() => props.onPick(tab.filter)}
        />
      ))}
    </ScrollView>
  );
}

/** A Money list's row: what it is, where it stands (orange to look at, red when late), its amount. */
function KinMoneyListLine(props: {
  readonly row: KinMoneyListRowView;
  readonly onPress: () => void;
}) {
  const { row } = props;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={row.accessibilityLabel}
        onPress={props.onPress}
        className="min-h-16 flex-row items-start pr-5 active:opacity-60"
      >
        <View className="h-12 w-12 items-center justify-center pl-2">
          <KinWorkStateSymbol state={row.state} />
        </View>
        <View className="min-w-0 flex-1 gap-0.5 py-3">
          <Text
            textRole="body"
            numberOfLines={2}
            className={row.closed ? "text-foreground-muted" : "text-foreground"}
          >
            {row.title}
          </Text>
          {row.line === "" && row.late === null ? null : (
            <Text
              textRole="footnote"
              numberOfLines={2}
              className={
                row.look ? "font-t3-medium text-warning-foreground" : "text-foreground-muted"
              }
            >
              {row.late === null ? null : (
                <Text textRole="footnote" className="font-t3-medium text-danger-foreground">
                  {keepWhole(row.late)}
                </Text>
              )}
              {row.late === null || row.line === "" ? row.line : ` · ${row.line}`}
            </Text>
          )}
        </View>
        <View className="items-end gap-0.5 py-3 pl-3">
          {row.amount === null ? null : (
            <Text textRole="body" className="tabular-nums text-foreground">
              {row.amount}
            </Text>
          )}
          {row.about === null ? null : (
            <Text textRole="footnote" className="tabular-nums text-foreground-muted">
              {row.about}
            </Text>
          )}
          {row.owed === null ? null : (
            <Text textRole="footnote" className="tabular-nums text-foreground-muted">
              {row.owed}
            </Text>
          )}
        </View>
      </Pressable>
      <View className="ml-12 h-px bg-border-subtle" />
    </>
  );
}

/** Spaces that never break, so "18 days late" moves to the next line whole. */
const keepWhole = (text: string) => text.replaceAll(" ", "\u00A0");

/** One client's invoices: how many, what is owed, and the overdue part in red. */
function KinInvoiceClientLine(props: {
  readonly owing: KinInvoiceClientView;
  readonly onPress: () => void;
}) {
  const { owing } = props;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[owing.title, owing.line, owing.late, ...owing.amounts]
          .filter((part) => part !== null)
          .join(". ")}
        accessibilityHint="Shows this client's invoices"
        onPress={props.onPress}
        className="min-h-16 flex-row items-center gap-3 px-5 py-3 active:opacity-60"
      >
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" numberOfLines={2} className="text-foreground">
            {owing.title}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {owing.line}
            {owing.late === null ? null : (
              <Text textRole="footnote" className="font-t3-medium text-danger-foreground">
                {` · ${keepWhole(owing.late)}`}
              </Text>
            )}
          </Text>
        </View>
        <View className="items-end">
          {owing.amounts.map((amount) => (
            <Text key={amount} textRole="body" className="tabular-nums text-foreground">
              {amount}
            </Text>
          ))}
        </View>
        <SymbolView name="chevron.right" size={13} tintColorClassName="accent-icon-muted" />
      </Pressable>
      <View className="ml-5 h-px bg-border-subtle" />
    </>
  );
}

/** One entry of any list: its name, what the list says about it, and its amount when it has one. */
export function KinListRowLine(props: {
  readonly row: KinListRowView;
  /** What the host says of it being late, due today or off its check. */
  readonly facts?: ReadonlyArray<string> | undefined;
  readonly onPress: () => void;
  /** Inside a rounded section the row keeps to the section's edges. */
  readonly inset?: boolean;
}) {
  const { row } = props;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={row.accessibilityLabel}
        onPress={props.onPress}
        className={
          props.inset
            ? "min-h-16 flex-row items-start bg-grouped-card pr-4 active:opacity-60"
            : "min-h-16 flex-row items-start pr-5 active:opacity-60"
        }
      >
        <View className="h-12 w-12 items-center justify-center pl-2">
          <KinWorkStateSymbol state={row.state} />
        </View>
        <View className="min-w-0 flex-1 gap-0.5 py-3">
          <Text
            textRole="body"
            numberOfLines={2}
            className={row.closed ? "text-foreground-muted" : "text-foreground"}
          >
            {row.title}
          </Text>
          <Text textRole="footnote" numberOfLines={2} className="text-foreground-muted">
            {row.line}
          </Text>
          {props.facts === undefined ? null : (
            <Text textRole="footnote" className="text-danger-foreground">
              {props.facts.join(" ")}
            </Text>
          )}
        </View>
        <View className="items-end gap-0.5 py-3 pl-3">
          {row.amount === null ? null : (
            <Text textRole="body" className="tabular-nums text-foreground">
              {row.amount}
            </Text>
          )}
          {row.owed === null ? null : (
            <Text textRole="footnote" className="tabular-nums text-foreground-muted">
              {row.owed}
            </Text>
          )}
          {row.late ? (
            <Text textRole="footnote" className="font-t3-medium text-danger-foreground">
              {KIN_LISTS.late}
            </Text>
          ) : null}
        </View>
      </Pressable>
      <View className="ml-12 h-px bg-border-subtle" />
    </>
  );
}

/** A calendar event: never late or closed, read only, and opened on the provider's own page. */
function KinCalendarRowLine(props: { readonly event: KinCalendarRowView; readonly dim: boolean }) {
  const grows = useKinTextGrows();
  const { event } = props;
  const { link } = event;
  const look = cn(
    "min-h-14 flex-row items-center gap-3 bg-grouped-card px-4 py-2.5",
    props.dim && "opacity-70",
  );
  const content = (
    <>
      <SymbolView name="calendar.badge.clock" size={18} tintColorClassName="accent-icon-muted" />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="body" numberOfLines={kinLines(2, grows)} className="text-foreground">
          {event.title}
        </Text>
        <Text
          textRole="footnote"
          numberOfLines={kinLines(2, grows)}
          className="text-foreground-muted"
        >
          {event.line}
        </Text>
      </View>
      {link === null ? null : (
        <SymbolView name="arrow.up.right" size={13} tintColorClassName="accent-icon-muted" />
      )}
    </>
  );
  return link === null ? (
    <View accessible accessibilityLabel={event.accessibilityLabel} className={look}>
      {content}
    </View>
  ) : (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={event.accessibilityLabel}
      onPress={() => void tryOpenExternalUrl(link, "external-link")}
      className={cn(look, "active:opacity-60")}
    >
      {content}
    </Pressable>
  );
}

export type KinDatesParams = { readonly environmentId: string; readonly orgId: string };

/** Everything with a date, across every list, a day at a time. */
export function KinDatesScreen({ route }: StaticScreenProps<KinDatesParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  if (environmentId === null || orgId === null) {
    return (
      <KinWorkFrame title={KIN_DATES.title} onBack={() => navigation.goBack()}>
        <KinMissingLink
          title="This link doesn't open anything"
          kind="date"
          environmentId={environmentId}
          orgId={orgId}
        />
      </KinWorkFrame>
    );
  }
  return <KinDatesBody environmentId={environmentId} orgId={orgId} />;
}

function KinDatesBody(props: KinWorkTarget) {
  const navigation = useNavigation();
  const work = useKinWork(props);
  const ready = work._tag === "ready";
  const { names } = useKinWorkDirectory(props, ready);
  const now = new Date(useNowMinuteMs());
  const [openOnly, setOpenOnly] = useState(true);
  const today = kinOwnerToday(now, names);
  const [mode, setMode] = useState<"agenda" | "month">("agenda");
  const [month, setMonth] = useState(() => today.slice(0, 7));
  const [picked, setPicked] = useState<string | null>(null);
  const window = !ready
    ? null
    : mode === "agenda"
      ? kinAgendaWindow(today, names.zone)
      : kinMonthWindow(month, names.zone);
  const { state, retry } = useKinDates(
    props,
    window,
    openOnly,
    ready && !work.stale ? work.live.seq : null,
  );
  // Remembered on this phone for this person in this company; nothing is asked while off.
  const hidden = useAtomValue(kinCalendarHiddenAtom);
  const saveCalendarShown = useAtomSet(setKinCalendarShownAtom);
  const [chosen, setChosen] = useState<{ readonly key: string; readonly on: boolean } | null>(null);
  const deviceKey =
    names.me === null ? null : kinCalendarDeviceKey(props.environmentId, props.orgId, names.me);
  const calendarOn =
    deviceKey === null
      ? null
      : chosen?.key === deviceKey
        ? chosen.on
        : AsyncResult.isSuccess(hidden)
          ? !hidden.value.has(deviceKey)
          : null;
  const calendar = useKinCalendar(props, state._tag === "refused" ? null : window, calendarOn);
  const events = calendar.state._tag === "ready" ? calendar.state.calendar : undefined;
  const eventsDim = calendar.state._tag === "ready" && calendar.state.refreshing;
  const calendarNotice = kinCalendarNotice(calendar.state, { connectionsInSettings: false });
  const frame = {
    title: KIN_DATES.title,
    onBack: () => navigation.goBack(),
    refresh: {
      accessibilityLabel: "Refresh",
      onPress: () => {
        retry();
        calendar.retry();
      },
    },
  };
  const toggles = (
    <ListSection>
      {deviceKey !== null && kinCalendarSwitchShown(calendar.state) ? (
        <KinWorkToggleRow
          label={KIN_CALENDAR.toggle}
          value={calendarOn === true}
          onValueChange={(on) => {
            saveCalendarShown({ key: deviceKey, shown: on });
            setChosen({ key: deviceKey, on });
          }}
        />
      ) : null}
      <KinWorkToggleRow label={KIN_DATES.openOnly} value={openOnly} onValueChange={setOpenOnly} />
    </ListSection>
  );
  const openMailboxes = () =>
    navigation.navigate("KinMyMailbox", {
      environmentId: props.environmentId,
      orgId: props.orgId,
    });
  const calendarLine =
    calendarNotice === null ? null : (
      <View className="flex-row flex-wrap items-center gap-2 px-2">
        {calendarNotice.mailboxes ? (
          <Pressable
            accessibilityRole="link"
            onPress={openMailboxes}
            className="min-w-0 flex-1 active:opacity-60"
          >
            <Text textRole="footnote" className="text-foreground-muted underline">
              {calendarNotice.text}
            </Text>
          </Pressable>
        ) : (
          <Text
            textRole="footnote"
            accessibilityLiveRegion={calendarNotice.status ? "polite" : "none"}
            className="min-w-0 flex-1 text-foreground-muted"
          >
            {calendarNotice.text}
          </Text>
        )}
        {calendarNotice.retry ? (
          <Button tone="secondary" size="compact" label={KIN_RETRY} onPress={calendar.retry} />
        ) : null}
      </View>
    );
  const entryLine = (entry: KinDatesEntry) =>
    entry.kind === "work" ? (
      <KinDateRowLine
        key={entry.id}
        row={entry.row}
        onPress={() => navigation.navigate("KinWorkItem", { ...props, task: entry.row.key })}
      />
    ) : (
      <KinCalendarRowLine key={entry.id} event={entry.event} dim={eventsDim} />
    );
  if (work._tag === "refused") {
    return (
      <KinWorkFrame {...frame}>
        <EmptyState variant="plain" {...KIN_LISTS.onlyOwner} />
      </KinWorkFrame>
    );
  }
  if (state._tag === "refused") {
    return (
      <KinWorkFrame title={frame.title} onBack={frame.onBack}>
        <EmptyState variant="plain" {...KIN_MONEY.onlyOwner} />
      </KinWorkFrame>
    );
  }
  const failed = state._tag === "failed" || work._tag === "failed" || work._tag === "offline";
  const modes = (
    <View className="flex-row gap-2 px-2">
      <Chip
        label={KIN_DATES.agenda}
        selected={mode === "agenda"}
        onPress={() => setMode("agenda")}
      />
      <Chip label={KIN_DATES.month} selected={mode === "month"} onPress={() => setMode("month")} />
    </View>
  );
  // A month keeps its grid while its entries are read, so stepping through months never blanks.
  if (mode === "month" && ready && !failed) {
    const grid = kinDatesMonth(month, state._tag === "ready" ? state.rows : [], names, now, events);
    const day = picked !== null && picked.startsWith(month) ? picked : null;
    const shown = day ?? (today.startsWith(month) ? today : null);
    const entries = grid.weeks.flat().find((cell) => cell.day === shown)?.entries ?? [];
    const dated = grid.weeks.flat().filter((cell) => cell.inMonth && cell.entries.length > 0);
    const [firstEntry] = entries;
    return (
      <KinWorkFrame {...frame}>
        {modes}
        {toggles}
        {calendarLine}
        <KinMonthGrid
          label={grid.label}
          weeks={grid.weeks}
          selected={shown}
          onPick={(next) => {
            setPicked(next);
            if (!next.startsWith(month)) setMonth(next.slice(0, 7));
          }}
          onShift={(by) => setMonth(kinShiftMonth(month, by))}
        />
        {state._tag !== "ready" ? (
          <KinWorkLoading label="Loading dates" />
        ) : shown !== null && firstEntry !== undefined ? (
          <ListSection
            title={firstEntry.kind === "work" ? firstEntry.row.when : firstEntry.event.when}
          >
            {entries.map(entryLine)}
          </ListSection>
        ) : (
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            {dated.length === 0
              ? "Nothing dated this month."
              : shown === null
                ? "Tap a day with a dot to see what falls on it."
                : "Nothing on this day."}
          </Text>
        )}
      </KinWorkFrame>
    );
  }
  if (state._tag !== "ready") {
    return (
      <KinWorkFrame {...frame}>
        {failed ? (
          <KinLoadFailed title={KIN_DATES.loadFailed} cause={null} onRetry={retry} />
        ) : (
          <KinWorkLoading label="Loading dates" />
        )}
      </KinWorkFrame>
    );
  }
  const days = kinDatesAgenda(state.rows, names, now, events);
  return (
    <KinWorkFrame {...frame}>
      {modes}
      {toggles}
      {calendarLine}
      {days.length === 0 ? (
        <EmptyState variant="plain" {...KIN_DATES.none} />
      ) : (
        days.map((day) => (
          <ListSection key={day.day} title={day.label}>
            {day.entries.map(entryLine)}
          </ListSection>
        ))
      )}
      {state.more ? (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {KIN_DATES.more}
        </Text>
      ) : null}
    </KinWorkFrame>
  );
}

/** On Expenses, one quiet row to Scanned bills: once there are any, or for who may scan. */
function KinBillsAddedRow(props: KinWorkTarget) {
  const navigation = useNavigation();
  const { allowed, state } = useKinBillBatches(props);
  const canScan = useKinCanScanBills(props);
  const nowMs = useNowMinuteMs();
  if (!allowed || state._tag !== "ready") return null;
  const entry = kinBillsEntry(state.value.batches, new Date(nowMs), canScan);
  if (entry === null) return null;
  const { batchId } = entry;
  return (
    <View className="px-4">
      <ListSection>
        <ListRow
          icon="doc.text"
          label={entry.label}
          description={entry.detail}
          onPress={() =>
            navigation.navigate("KinBills", {
              environmentId: String(props.environmentId),
              orgId: String(props.orgId),
              ...(batchId === null ? {} : { batch: batchId }),
            })
          }
        />
      </ListSection>
    </View>
  );
}

/** One choice of a few, picked from a menu right on its row. */
function WatchPick(props: {
  readonly label: string;
  readonly current: string;
  readonly choices: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly disabled: boolean;
  readonly onPick: (id: string) => void;
}) {
  const shown = props.choices.find((one) => one.id === props.current)?.label ?? "";
  return (
    <Menu
      title={props.label}
      accessibilityRole="button"
      accessibilityLabel={`${props.label}: ${shown}. Change`}
      actions={props.choices.map((choice) => ({
        id: choice.id,
        title: choice.label,
        state: choice.id === props.current ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent: { event } }) => {
        if (!props.disabled && event !== props.current) props.onPick(event);
      }}
    >
      <View pointerEvents="none">
        <ListRowLayout label={props.label} detail={shown} disabled={props.disabled} />
      </View>
    </Menu>
  );
}

// A fixed number in a check, not a field: field keys start with a letter.
const A_NUMBER = "#number";

/** What Kin watches on a section list, set by the owner level here: its reminder day and its check. */
function KinListWatchControls(props: KinWorkTarget & { readonly def: KinListDefinition }) {
  const { def, orgId } = props;
  const changes = useKinListChanges(props);
  const [draft, setDraft] = useState<KinListCheckDraft | null>(null);
  const edit = (next: KinListCheckDraft) => {
    changes.dismiss();
    setDraft(next);
  };
  const remind = kinListRemindChoices(def);
  const numbers = kinListCheckFields(def).map((field) => ({ id: field.key, label: field.label }));
  const rule = kinListCheckWords(def);
  const send = (patch: Pick<KinListUpdateInput, "remindOn" | "check">) =>
    changes.send({ orgId, list: def.list, rev: def.rev, accept: ["remindOn", "check"], ...patch });
  const save = async (held: KinListCheckDraft) => {
    const checked = kinListCheckInput(held);
    if (!checked.ok) return changes.setProblem(checked.problem);
    if (await send({ check: checked.check })) setDraft(null);
  };
  return (
    <View className="gap-3">
      {changes.problem === null ? null : (
        <Notice message={changes.problem} tone="danger" onDismiss={changes.dismiss} />
      )}
      <ListSection>
        <WatchPick
          label={KIN_LIST_WATCH.remindOn}
          current={remind.current}
          choices={remind.choices}
          disabled={changes.busy}
          onPick={(id) => {
            const choice = remind.choices.find((one) => one.id === id);
            if (choice !== undefined) void send({ remindOn: choice.remindOn });
          }}
        />
        {numbers.length === 0 && rule === null ? null : draft === null ? (
          <>
            <ListRowLayout
              label={KIN_LIST_WATCH.warnWhen}
              description={rule ?? KIN_LIST_WATCH.notSet}
            />
            {numbers.length === 0 ? null : (
              <ListActionRow
                label={KIN_LIST_WATCH.change}
                disabled={changes.busy}
                onPress={() => {
                  changes.dismiss();
                  setDraft(kinListCheckDraftOf(def));
                }}
              />
            )}
            {rule === null ? null : (
              <ListActionRow
                label={KIN_LIST_WATCH.stop}
                disabled={changes.busy}
                onPress={() => void send({ check: null })}
              />
            )}
          </>
        ) : (
          <>
            <WatchPick
              label={KIN_LIST_WATCH.field}
              current={draft.field}
              choices={numbers}
              disabled={changes.busy}
              onPick={(field) =>
                edit({ ...draft, field, other: draft.other === field ? "" : draft.other })
              }
            />
            <WatchPick
              label={KIN_LIST_WATCH.side}
              current={draft.side}
              choices={[
                { id: "below", label: KIN_LIST_WATCH.below },
                { id: "above", label: KIN_LIST_WATCH.above },
              ]}
              disabled={changes.busy}
              onPick={(side) => (side === "below" || side === "above") && edit({ ...draft, side })}
            />
            <WatchPick
              label={KIN_LIST_WATCH.compare}
              current={draft.other === "" ? A_NUMBER : draft.other}
              choices={[
                { id: A_NUMBER, label: KIN_LIST_WATCH.aNumber },
                ...numbers.filter((field) => field.id !== draft.field),
              ]}
              disabled={changes.busy}
              onPick={(other) => edit({ ...draft, other: other === A_NUMBER ? "" : other })}
            />
            {draft.other === "" ? (
              <KinWorkTextField
                label={KIN_LIST_WATCH.number}
                value={draft.number}
                keyboard="decimal"
                disabled={changes.busy}
                onChangeText={(number) => edit({ ...draft, number })}
              />
            ) : null}
            <ListActionRow
              label={KIN_LIST_WATCH.save}
              loading={changes.busy}
              onPress={() => void save(draft)}
            />
            <ListActionRow
              label={KIN_LIST_WATCH.cancel}
              disabled={changes.busy}
              onPress={() => {
                changes.dismiss();
                setDraft(null);
              }}
            />
          </>
        )}
      </ListSection>
    </View>
  );
}
