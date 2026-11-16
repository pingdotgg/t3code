import { useMessages, useGT, T } from "gt-react";
import {
  type ViewColumn,
  canonicalJson,
  cellForGroupKey,
  groupLabel,
  newRowCells,
} from "@t2code/client-runtime/spaces";
import { useLayoutEffect, useState } from "react";
import {
  SpaceKnownGroupKey,
  type SpaceDatabaseRow,
  type SpaceGroupBucket,
  type SpaceGroupKey,
} from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";

import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { editorKind } from "../cells/CellEditor";
import { Latest } from "../data/latest";
import { useNestedSubItems, useSubItems } from "../data/useSubItems";
import { useViewQuery } from "../data/useViewQuery";
import { useDatabase, useDatabaseActions } from "../shell/context";
import type { DatabaseViewProps } from "../shell/viewTypes";
import { GridEditStore } from "./gridEditStore";
import { createGridHandlers, type GridModel } from "./gridHandlers";
import { buildGridItems, visibleBuckets, WRAPPED_ROW_HEIGHT } from "./gridItems";
import { DEFAULT_COLUMN_WIDTH, TITLE_COLUMN_WIDTH, clampWidth } from "./gridWindow";
import { GroupsTruncatedNote } from "../primitives/GroupsTruncatedNote";
import { GridViewport } from "./GridViewport";
import type { TableColumn } from "./tableTypes";

const GROUP_ROWS = 25;
const VIEWER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const isKnownGroupKey = Schema.is(SpaceKnownGroupKey);

const localDay = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
};

const toTableColumn = (column: ViewColumn, wrapAll: boolean): TableColumn => ({
  id: column.property.id,
  name: column.property.name,
  known: column.known,
  type: column.property.type,
  width: clampWidth(
    column.width ?? (column.property.id === "title" ? TITLE_COLUMN_WIDTH : DEFAULT_COLUMN_WIDTH),
  ),
  writable: column.known !== null && editorKind(column.property.type) !== "none",
  wrap: wrapAll || column.wrap === true,
});

function TableLoading() {
  const gt = useGT();

  return (
    <div role="status" aria-label={gt`Loading rows`} className="space-y-1 rounded-lg border p-1">
      {Array.from({ length: 8 }, (_, index) => (
        <Skeleton key={index} className="h-[30px] w-full" />
      ))}
    </div>
  );
}

export default function TableView({ search }: DatabaseViewProps) {
  const resolveSpaceCopy = useMessages();
  const gt = useGT();

  const {
    model,
    view,
    known,
    columns,
    dataSource,
    layout: surfaceLayout,
    optionHint,
  } = useDatabase();
  const actions = useDatabaseActions();
  const { permissions, limits, environmentId } = model;
  const groupDef = view.group;
  const groupColumn =
    groupDef === undefined
      ? undefined
      : columns.find((column) => column.property.id === groupDef.property);
  const groupKnown = groupColumn?.known ?? null;
  const mode = groupColumn === undefined ? "rows" : "groups";
  const nested = useNestedSubItems(view, search);
  const query = useViewQuery(view, columns, {
    mode,
    rowsPerGroup: Math.min(GROUP_ROWS, limits.maxGroupPreviewRows),
    search,
    ...(nested ? { scope: { parentRowId: null } } : {}),
  });
  const subs = useSubItems(view, columns, { enabled: nested });

  const visible = columns.filter((column) => column.visible);
  const title = visible.find((column) => column.property.id === "title");
  const wrapAll = known?.type === "table" && known.layout.wrapCells === true;
  const tableColumns = [
    ...(title === undefined ? [] : [title]),
    ...visible.filter((column) => column !== title),
  ].map((column) => toTableColumn(column, wrapAll));
  const anyWrapped = tableColumns.some((column) => column.wrap);

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set((view.group?.collapsed ?? []).map((key) => canonicalJson(key))),
  );
  const keyWritable = (key: SpaceGroupKey) =>
    groupKnown !== null && isKnownGroupKey(key) && cellForGroupKey(key, groupKnown) !== undefined;
  const buckets: ReadonlyArray<SpaceGroupBucket> | null =
    query.groups === null ? null : visibleBuckets(query.groups, view.group);
  const layout = buildGridItems({
    rows: query.rows as ReadonlyArray<SpaceDatabaseRow>,
    groups: buckets,
    collapsed,
    hasMore: query.hasMore,
    loadingMore: query.loadingMore,
    canAdd: buckets === null ? permissions.rows : (key) => permissions.rows && keyWritable(key),
    bucketLoading: query.bucketLoading,
    ...(anyWrapped ? { rowHeight: WRAPPED_ROW_HEIGHT } : {}),
    groupAggregates: columns.some((column) => column.visible && column.aggregate !== undefined),
    ...(subs.tree === undefined ? {} : { tree: subs.tree }),
  });
  // Keep the query's own object while no sub-item brings pages: memoized rows compare it by identity.
  const relatedPages =
    Object.keys(subs.relatedPages).length === 0
      ? query.relatedPages
      : { ...query.relatedPages, ...subs.relatedPages };

  const [store] = useState(() => new GridEditStore());
  const [latest] = useState(() => new Latest<GridModel | null>(null));
  const [grid] = useState(() => createGridHandlers(store, latest));
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Point the stable grid handlers at the latest rows, columns and query so cells keep their identity.
  useLayoutEffect(() => {
    latest.set({
      layout,
      columns: tableColumns,
      canEdit: permissions.cells,
      canAdd: permissions.rows,
      actions,
      hold: query.hold,
      placeRow: query.placeRow,
      forgetRow: query.forgetRow,
      loadBucket: query.loadBucket,
      toggleGroup: (id) =>
        setCollapsed((current) => {
          const next = new Set(current);
          if (!next.delete(id)) next.add(id);
          return next;
        }),
      newRowCells: (group) => {
        const key = group !== null && isKnownGroupKey(group) ? group : undefined;
        return newRowCells({
          filter: view.filter,
          properties: Object.fromEntries(
            columns.map((column) => [column.property.id, column.property]),
          ),
          ...(groupDef === undefined || key === undefined
            ? {}
            : { group: { property: groupDef.property, key } }),
          today: localDay(),
        });
      },
      text: { relatedPages, optionHint, timeZone: VIEWER_ZONE },
      notePages: (pages) => {
        query.noteRelatedPages(pages);
        subs.noteRelatedPages(pages);
      },
      subItems:
        nested && dataSource.subItems !== undefined
          ? { parentPropertyId: dataSource.subItems.parentPropertyId }
          : null,
      setExpanded: (id, expand) => (expand ? subs.expand(id) : subs.collapse(id)),
      loadChildren: subs.loadMore,
    });
  });

  const hasData = query.rows.length > 0 || query.groups !== null || query.status === "ready";
  if (query.status === "error" && !hasData)
    return (
      <div role="alert" className="flex items-center gap-2 rounded-lg border px-3 py-4 text-sm">
        <span className="min-w-0 flex-1">{query.error ?? gt`Couldn't load the rows.`}</span>
        <Button size="xs" variant="outline" onClick={query.retry}>
          <T>Retry</T>
        </Button>
      </div>
    );
  if (!hasData) return <TableLoading />;

  const aggregateFns = new Map(
    columns.flatMap((column) =>
      column.aggregate === undefined ? [] : [[column.property.id as string, column.aggregate]],
    ),
  );
  const noRows =
    query.status === "ready" &&
    !query.hasMore &&
    layout.rowIds.length === 0 &&
    (buckets === null || buckets.every((bucket) => bucket.count === 0));
  const rowsLoaded = layout.rowIds.length;
  const ariaRowCount =
    layout.items.length +
    2 +
    (buckets === null && query.total !== undefined ? Math.max(0, query.total - rowsLoaded) : 0);

  return (
    <GridViewport
      layout={layout}
      columns={tableColumns}
      relatedPages={relatedPages}
      optionHint={optionHint}
      timeZone={VIEWER_ZONE}
      environmentId={environmentId}
      spaceId={model.database.spaceId}
      canEdit={permissions.cells}
      canTrash={permissions.rows}
      canSchema={permissions.schema}
      canViews={permissions.views}
      store={store}
      grid={grid}
      aggregates={query.aggregates}
      aggregateOf={(id) => aggregateFns.get(id)}
      total={query.total}
      ariaRowCount={ariaRowCount}
      busy={query.stale}
      pageLayout={surfaceLayout}
      labelOf={(bucket) =>
        groupLabel(
          bucket,
          groupKnown,
          groupColumn?.property.name ?? "value",
          optionHint,
          resolveSpaceCopy,
        )
      }
      onNearEnd={() => {
        if (query.hasMore && !query.loadingMore && query.loadError === null) query.loadMore();
      }}
      below={
        query.loadError !== null ? (
          <div
            role="alert"
            className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground"
          >
            <span className="min-w-0 flex-1">
              <T>Couldn't load more.</T>
            </span>
            <Button size="xs" variant="outline" onClick={query.retryLoad}>
              <T>Retry</T>
            </Button>
          </div>
        ) : noRows ? (
          <p role="status" className="px-3 py-4 text-sm text-muted-foreground">
            {view.filter !== undefined || search !== ""
              ? gt`Nothing matches this view`
              : gt`No rows yet`}
          </p>
        ) : query.groupsTruncated && query.groups !== null ? (
          <div className="px-2 py-1">
            <GroupsTruncatedNote count={query.groups.length} />
          </div>
        ) : null
      }
    />
  );
}
