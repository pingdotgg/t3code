import {
  prefsChange,
  sectionSettingsChange,
  sortChanges,
} from "@t3tools/client-runtime/state/ping-sidebar-document";
import type { PingGroup, PingSidebarItem } from "@t3tools/client-runtime/state/ping-sidebar";
import type { PingSidebarSort } from "@t3tools/contracts/pingState";
import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowDownUpIcon,
  ArrowUpIcon,
  CheckCheckIcon,
  EllipsisIcon,
  EyeOffIcon,
  FolderCogIcon,
  ListFilterIcon,
  PencilIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
  type LucideIcon,
} from "lucide-react";

import type { ReactNode } from "react";

import { Button } from "../../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../../ui/menu";
import type { SyncedPingSidebar } from "../usePingSidebar";

type Rows = ReadonlyArray<Pick<PingSidebarItem, "key" | "section">>;

/** The choice that leaves a section to the whole sidebar's setting. */
const INHERIT = "inherit";
const INACTIVE_DAYS = [7, 14, 30, 60, 90];

function ChoiceSub<Value extends string>({
  icon: Icon,
  label,
  value,
  choices,
  onChoose,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly value: Value;
  readonly choices: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly onChoose: (value: Value) => void;
}) {
  return (
    <MenuSub>
      <MenuSubTrigger>
        <Icon />
        {label}
      </MenuSubTrigger>
      <MenuSubPopup>
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => {
            const choice = choices.find((candidate) => candidate.value === next);
            if (choice) onChoose(choice.value);
          }}
        >
          {choices.map((choice) => (
            <MenuRadioItem key={choice.value} value={choice.value} closeOnClick>
              <span className="flex items-center gap-2">
                {choice.label}
                <MenuRadioItemIndicator className="ms-auto" />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}

function useSortLabels(): ReadonlyArray<{ value: PingSidebarSort; label: string }> {
  const gt = useGT();
  return [
    { value: "recent", label: gt`Most recent` },
    { value: "name", label: gt`A to Z` },
    { value: "priority", label: gt`Mentions, then unread` },
  ];
}

/** Every number of days on offer, and the one in use when another client chose a different one. */
function useInactiveChoices(current: number | string | undefined) {
  const gt = useGT();
  const days = new Set(INACTIVE_DAYS);
  if (typeof current === "number") days.add(current);
  return [
    { value: "never", label: gt`Never` },
    ...[...days]
      .toSorted((a, b) => a - b)
      .map((count) => ({ value: String(count), label: gt`After ${{ count }} days` })),
  ];
}

const parseDays = (value: string): number | "never" => (value === "never" ? value : Number(value));

/** The bar above the sections: what is filtered now with its way out, and the sidebar's options. */
export function PingSidebarBar({
  synced,
  rows,
  mutedCount,
  onManage,
  onMarkAllRead,
  children,
}: {
  readonly synced: SyncedPingSidebar;
  readonly rows: Rows;
  readonly mutedCount: number;
  readonly onManage: () => void;
  /** Absent while its own flag is off. */
  readonly onMarkAllRead?: (() => void) | undefined;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const { entries, settings, update } = synced;
  const { prefs } = settings;
  const sorts = useSortLabels();
  const inactive = useInactiveChoices(prefs.hideInactiveDays);
  return (
    <div className="flex h-7 items-center gap-1 pr-1">
      {children}
      {prefs.unreadOnly ? (
        <Button
          size="micro"
          variant="secondary"
          aria-label={gt`Show read conversations again`}
          onClick={() => update(prefsChange(entries, { unreadOnly: false }))}
        >
          {gt`Unread only`}
          <XIcon />
        </Button>
      ) : null}
      <div className="ms-auto flex">
        <Menu>
          <MenuTrigger
            render={
              <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Sidebar options`} />
            }
          >
            <SlidersHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end" className="w-60">
            <MenuCheckboxItem
              variant="switch"
              checked={prefs.unreadOnly}
              onCheckedChange={(unreadOnly) => update(prefsChange(entries, { unreadOnly }))}
            >
              {gt`Unread only`}
            </MenuCheckboxItem>
            <MenuCheckboxItem
              variant="switch"
              checked={prefs.showMuted}
              onCheckedChange={(showMuted) => update(prefsChange(entries, { showMuted }))}
            >
              {mutedCount ? gt`Show muted (${{ count: mutedCount }})` : gt`Show muted`}
            </MenuCheckboxItem>
            <MenuSeparator />
            <ChoiceSub
              icon={ArrowDownUpIcon}
              label={gt`Sort`}
              value={prefs.sort ?? INHERIT}
              choices={[{ value: INHERIT, label: gt`Default` }, ...sorts]}
              onChoose={(sort) =>
                update(sortChanges(entries, rows, null, sort === INHERIT ? undefined : sort))
              }
            />
            <ChoiceSub
              icon={EyeOffIcon}
              label={gt`Hide inactive`}
              value={String(prefs.hideInactiveDays)}
              choices={inactive}
              onChoose={(days) =>
                update(prefsChange(entries, { hideInactiveDays: parseDays(days) }))
              }
            />
            <MenuSeparator />
            {onMarkAllRead ? (
              <MenuItem onClick={onMarkAllRead}>
                <CheckCheckIcon />
                {gt`Mark all as read`}
              </MenuItem>
            ) : null}
            <MenuItem onClick={onManage}>
              <FolderCogIcon />
              {gt`Edit all sections`}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}

/** One section's own sort, filter and hiding, and for a custom one its name and place. */
export function PingSectionMenu({
  synced,
  rows,
  section,
  title,
  onRename,
  onRemove,
  onMoveUp,
  onMoveDown,
}: {
  readonly synced: SyncedPingSidebar;
  readonly rows: Rows;
  readonly section: { readonly id: string; readonly kind: PingGroup };
  readonly title: string;
  readonly onRename?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
  readonly onMoveUp?: (() => void) | undefined;
  readonly onMoveDown?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { entries, settings, update } = synced;
  const own = settings.sections.get(section.id);
  const sorts = useSortLabels();
  const inactive = useInactiveChoices(own?.hideInactiveDays);
  const inherit = { value: INHERIT, label: gt`Same as sidebar` } as const;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Options for ${{ label: title }}`}
          />
        }
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="start" className="w-56">
        <ChoiceSub
          icon={ArrowDownUpIcon}
          label={gt`Sort`}
          value={own?.sort ?? INHERIT}
          choices={[inherit, ...sorts]}
          onChoose={(sort) =>
            update(sortChanges(entries, rows, section.id, sort === INHERIT ? undefined : sort))
          }
        />
        <ChoiceSub
          icon={ListFilterIcon}
          label={gt`Show`}
          value={own?.filter ?? INHERIT}
          choices={[
            inherit,
            { value: "all", label: gt`All conversations` },
            { value: "unread", label: gt`Unread only` },
          ]}
          onChoose={(filter) =>
            update(
              sectionSettingsChange(entries, section.id, {
                filter: filter === INHERIT ? undefined : filter,
              }),
            )
          }
        />
        {/* Starred conversations never hide. */}
        {section.kind !== "pinned" ? (
          <ChoiceSub
            icon={EyeOffIcon}
            label={gt`Hide inactive`}
            value={
              own?.hideInactiveDays === undefined || own.hideInactiveDays === "default"
                ? INHERIT
                : String(own.hideInactiveDays)
            }
            choices={[inherit, ...inactive]}
            onChoose={(days) =>
              update(
                sectionSettingsChange(entries, section.id, {
                  hideInactiveDays: days === INHERIT ? undefined : parseDays(days),
                }),
              )
            }
          />
        ) : null}
        {onRename ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={onRename}>
              <PencilIcon />
              {gt`Rename section`}
            </MenuItem>
          </>
        ) : null}
        {onMoveUp ? (
          <MenuItem onClick={onMoveUp}>
            <ArrowUpIcon />
            {gt`Move up`}
          </MenuItem>
        ) : null}
        {onMoveDown ? (
          <MenuItem onClick={onMoveDown}>
            <ArrowDownIcon />
            {gt`Move down`}
          </MenuItem>
        ) : null}
        {onRemove ? (
          <MenuItem variant="destructive" onClick={onRemove}>
            <Trash2Icon />
            {gt`Remove section`}
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
