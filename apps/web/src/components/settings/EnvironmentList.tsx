import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { ArrowUpDownIcon, SearchIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useEffect, useEffectEvent, useState } from "react";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { useLocalStorage, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { useNowMinute } from "~/hooks/useNowMinute";
import { normalizeSearchText } from "~/lib/utils";
import { clearEnvironmentLastSeen, useEnvironmentLastSeen } from "~/state/environmentLastSeen";
import type { EnvironmentPresentation } from "~/state/environments";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  EnvironmentDetail,
  FleetColumns,
  FleetRow,
  GroupBand,
  groupLabel,
  routeLabel,
  statusLabel,
} from "./EnvironmentListView";
import type { EnvironmentRow } from "./EnvironmentRow";
import { clearEnvironmentWallpaper, useEnvironmentWallpaper } from "./EnvironmentWallpaper";
import {
  EnvironmentSwitch,
  savedBackendStatus,
  SavedBackendListRow,
  type SavedBackendListRowProps,
} from "./SavedEnvironmentRows";
import {
  groupEnvironments,
  listGroups,
  listSorts,
  orderEnvironments,
  type EnvironmentListItem,
  type ListSort,
} from "./environmentList.logic";
import { useEnvironmentInventory } from "./useEnvironmentInventory";

const groupSchema = Schema.Literals(listGroups);
const sortSchema = Schema.Struct({ key: Schema.Literals(listSorts), reverse: Schema.Boolean });
const alwaysKey = "t3code:environments:always-online";
const alwaysSchema = Schema.Array(Schema.String);
// Total memory and cores do not change while a machine sleeps, so the list keeps them.
const specsKey = "t3code:environments:specs";
const specsSchema = Schema.Record(
  Schema.String,
  Schema.Struct({ ram: Schema.Number, cores: Schema.Number }),
);

export function clearEnvironmentListPreferences(id: EnvironmentId) {
  clearEnvironmentWallpaper(id);
  clearEnvironmentLastSeen(id);
  writeLocalStorageValue(alwaysKey, (ids) => ids.filter((other) => other !== id), [], alwaysSchema);
  writeLocalStorageValue(specsKey, ({ [id]: _removed, ...rest }) => rest, {}, specsSchema);
}

/** List settings live on the page, because the toolbar sits in the section header. */
export function useEnvironmentListControls() {
  const [group, setGroup] = useLocalStorage("t3code:environments:group", "type", groupSchema);
  const [sort, setSort] = useLocalStorage(
    "t3code:environments:sort",
    { key: "threads", reverse: false } satisfies typeof sortSchema.Type,
    sortSchema,
  );
  const [query, setQuery] = useState<string | null>(null);
  return {
    group,
    setGroup,
    sort,
    /** Choosing the current column again reverses it. */
    sortBy: (key: ListSort) => setSort({ key, reverse: sort.key === key ? !sort.reverse : false }),
    reverse: () => setSort({ ...sort, reverse: !sort.reverse }),
    /** Null while the search field is closed. */
    query,
    setQuery,
  };
}
type Controls = ReturnType<typeof useEnvironmentListControls>;

export function EnvironmentListToolbar({ controls }: { controls: Controls }) {
  const gt = useGT();
  const groupNames = {
    type: gt`Machine type`,
    net: gt({ context: "group machines by network location" })`Network`,
    always: gt({ context: "group machines by whether they stay online" })`Availability`,
    none: gt({ context: "no grouping" })`None`,
  };
  const sortNames = {
    ram: gt`Total RAM`,
    net: controls.sort.key === "net" && controls.sort.reverse ? gt`Remote first` : gt`LAN first`,
    always: gt`Always online`,
    seen: gt`Last seen`,
    threads: gt`Running threads`,
    name: gt`Name`,
    status: gt({ context: "column: connection status" })`Status`,
    cpu: gt({ context: "column: processor use" })`CPU`,
    disk: gt({ context: "column: disk space in use" })`Disk`,
    up: gt({ context: "column: time since the machine started" })`Uptime`,
  };
  return (
    <>
      <SharedTooltipTrigger
        label={gt`Search environments`}
        render={
          <Button
            variant="ghost-muted"
            size="icon-sm"
            aria-label={gt`Search environments`}
            aria-pressed={controls.query !== null}
            onClick={() => controls.setQuery(controls.query === null ? "" : null)}
          />
        }
      >
        <SearchIcon />
      </SharedTooltipTrigger>
      <Menu>
        <SharedTooltipTrigger
          label={gt`Sort and group`}
          render={
            <MenuTrigger
              render={
                <Button variant="ghost-muted" size="icon-sm" aria-label={gt`Sort and group`} />
              }
            />
          }
        >
          <SlidersHorizontalIcon />
        </SharedTooltipTrigger>
        <MenuPopup align="end">
          <MenuGroup>
            <MenuGroupLabel>{gt`Group by`}</MenuGroupLabel>
            <MenuRadioGroup
              value={controls.group}
              onValueChange={(value) => {
                const next = listGroups.find((group) => group === value);
                if (next) controls.setGroup(next);
              }}
            >
              {listGroups.map((value) => (
                <MenuRadioItem key={value} value={value} closeOnClick={false}>
                  {groupNames[value]}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuGroup>
          <MenuSeparator />
          <MenuGroup>
            <MenuGroupLabel>{gt`Sort by`}</MenuGroupLabel>
            <MenuRadioGroup
              value={controls.sort.key}
              onValueChange={(value) => {
                const next = listSorts.find((sort) => sort === value);
                if (next && next !== controls.sort.key) controls.sortBy(next);
              }}
            >
              {listSorts.map((value) => (
                <MenuRadioItem key={value} value={value} closeOnClick={false}>
                  {sortNames[value]}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuGroup>
          <MenuSeparator />
          <MenuItem closeOnClick={false} onClick={controls.reverse}>
            <ArrowUpDownIcon />
            {gt`Reverse order`}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
}

type Actions = Pick<
  SavedBackendListRowProps,
  "onRemove" | "onSetEnabled" | "onSetPinned" | "onAddRoute" | "removingEnvironmentId"
>;
type Item = EnvironmentListItem & { readonly environment: EnvironmentPresentation };

export function EnvironmentList({
  environments,
  controls,
  ...actions
}: Actions & {
  environments: readonly EnvironmentPresentation[];
  controls: Controls;
}) {
  const gt = useGT();
  const messages = useMessages();
  const inventory = useEnvironmentInventory(environments);
  const lastSeen = useEnvironmentLastSeen();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const [always, setAlways] = useLocalStorage(alwaysKey, [], alwaysSchema);
  const [specs] = useLocalStorage(specsKey, {}, specsSchema);

  const liveSpecs = inventory
    .map(({ environment, resources }) =>
      resources
        ? `${environment.environmentId}:${resources.totalMemoryBytes}:${resources.cpuCount}`
        : "",
    )
    .join("\n");
  const rememberSpecs = useEffectEvent(() => {
    writeLocalStorageValue(
      specsKey,
      (stored) => {
        const next = { ...stored };
        for (const { environment, resources } of inventory) {
          if (resources) {
            next[environment.environmentId] = {
              ram: resources.totalMemoryBytes,
              cores: resources.cpuCount,
            };
          }
        }
        return next;
      },
      {},
      specsSchema,
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves live RAM and core counts to local storage, so a machine keeps them in the list after it disconnects
  useEffect(() => {
    if (liveSpecs.trim() !== "") rememberSpecs();
  }, [liveSpecs]);

  if (inventory.length === 0) return null;
  const items = inventory.map(({ environment, relaySeenAt, resources, ...data }): Item => {
    const id = environment.environmentId;
    const { phase } = environment.connection;
    const target = environment.entry.target;
    const marked = always.includes(id);
    const status =
      phase === "unsupported"
        ? "unsupported"
        : !environment.entry.enabled
          ? "off"
          : phase === "connected"
            ? "online"
            : phase === "connecting"
              ? "connecting"
              : marked
                ? "unreachable"
                : "offline";
    const seen = Math.max(lastSeen[id] ?? 0, relaySeenAt ?? 0) || null;
    return {
      ...data,
      environment,
      id,
      label: environment.label,
      local: target._tag === "PrimaryConnectionTarget" || isDesktopLocalConnectionTarget(target),
      status,
      statusText: savedBackendStatus(environment, messages).text,
      always: marked,
      pinned: environment.pinned,
      resources,
      memoryBytes: resources?.totalMemoryBytes ?? specs[id]?.ram ?? null,
      cores: resources?.cpuCount ?? specs[id]?.cores ?? null,
      seen,
      seenLabel:
        status === "online" || seen === null
          ? null
          : gt`Last seen ${{ time: formatRelativeTimeLabel(new Date(seen).toISOString(), now, messages) }}`,
    };
  });
  return (
    <EnvironmentTable
      items={items}
      controls={controls}
      actions={actions}
      onAlways={(id, checked) =>
        setAlways((ids) => (checked ? [...ids, id] : ids.filter((other) => other !== id)))
      }
    />
  );
}

/** The table itself, from finished rows. */
function EnvironmentTable({
  items,
  controls,
  actions,
  onAlways,
}: {
  items: readonly Item[];
  controls: Controls;
  actions: Actions;
  onAlways: (id: EnvironmentId, always: boolean) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState<EnvironmentId | null>(null);
  const [folded, setFolded] = useState<readonly string[]>([]);
  const { group, sort, query } = controls;
  const needle = normalizeSearchText((query ?? "").trim());
  const filtered = needle
    ? items.filter((item) =>
        normalizeSearchText(
          [
            item.label,
            item.os,
            item.arch,
            routeLabel(item.route, gt),
            item.routeDetail,
            statusLabel(item, gt),
            groupLabel(item.family, gt),
            item.latestThread,
          ].join(" "),
        ).includes(needle),
      )
    : items;
  const ordered = orderEnvironments(filtered, sort.key, sort.reverse);
  const mark = (id: EnvironmentId) => (checked: boolean) => onAlways(id, checked);

  return (
    <div className="@container/table -mb-px min-w-0 overflow-clip rounded-xl">
      {query === null ? null : (
        <div className="flex items-center gap-1 border-b border-border/60 px-3 py-2">
          <div className="min-w-0 flex-1">
            <Input
              autoFocus
              size="compact"
              type="search"
              aria-label={gt`Search environments`}
              placeholder={gt`Search environments`}
              value={query}
              onChange={(event) => controls.setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                controls.setQuery(null);
              }}
            />
          </div>
          <Button
            variant="ghost-muted"
            size="icon-sm"
            aria-label={gt`Close search`}
            onClick={() => controls.setQuery(null)}
          >
            <XIcon />
          </Button>
        </div>
      )}
      {ordered.length === 0 ? (
        <div className="flex flex-wrap items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
          <span role="status">{gt`No matching environments`}</span>
          <Button
            size="compact"
            variant="ghost"
            onClick={() => controls.setQuery(null)}
          >{gt`Clear search`}</Button>
        </div>
      ) : (
        <>
          <FleetColumns sort={sort} onSort={controls.sortBy} />
          {/* One flat list: a machine that changes group keeps its open drawer and dialogs. */}
          {groupEnvironments(ordered, group).flatMap(({ key, items: members }) => {
            const foldKey = `${group}:${key}`;
            const shown = !folded.includes(foldKey);
            return [
              group === "none" ? null : (
                <GroupBand
                  key={foldKey}
                  group={key}
                  items={members}
                  open={shown}
                  onToggle={() =>
                    setFolded(shown ? [...folded, foldKey] : folded.filter((k) => k !== foldKey))
                  }
                />
              ),
              ...(shown ? members : []).map((item) => (
                <Entry
                  key={item.id}
                  item={item}
                  open={open === item.id}
                  onToggle={() => setOpen(open === item.id ? null : item.id)}
                  onAlways={mark(item.id)}
                  actions={actions}
                />
              )),
            ];
          })}
        </>
      )}
    </div>
  );
}

type EntryProps = {
  item: Item;
  onAlways: (always: boolean) => void;
  actions: Actions;
};

function Entry({
  item,
  open,
  onToggle,
  onAlways,
  actions,
}: EntryProps & { open: boolean; onToggle: () => void }) {
  const { wallpaper, controls } = useEnvironmentWallpaper(item.id);
  return (
    <div className="border-b border-border/50">
      <FleetRow
        item={item}
        wallpaper={wallpaper}
        expanded={open}
        onToggle={onToggle}
        power={
          item.local ? null : (
            <EnvironmentSwitch
              environment={item.environment}
              removing={actions.removingEnvironmentId === item.id}
              onSetEnabled={actions.onSetEnabled}
            />
          )
        }
      />
      {open ? (
        <Detail
          item={item}
          wallpaper={wallpaper}
          wallpaperControls={controls}
          onAlways={onAlways}
          actions={actions}
        />
      ) : null}
    </div>
  );
}

/** A saved environment brings its connection controls. This machine itself has none. */
function Detail({
  item,
  actions,
  ...view
}: EntryProps & { wallpaper: string | null; wallpaperControls: ReactNode }) {
  const detail = (row?: ComponentProps<typeof EnvironmentRow>) => (
    <EnvironmentDetail
      item={item}
      row={row}
      onPin={(pinned) => actions.onSetPinned(item.id, pinned)}
      {...view}
    />
  );
  return item.local ? (
    detail()
  ) : (
    <SavedBackendListRow environment={item.environment} {...actions} renderRow={detail} />
  );
}
