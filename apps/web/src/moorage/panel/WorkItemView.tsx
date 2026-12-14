/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useRouter } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  Maximize2Icon,
  PanelRightIcon,
  SquareIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "~/components/ui/menu";
import type { WorkRowView } from "../products/model";
import { StatusBadge } from "../shared/WorkItemRow";
import type { OpenMode } from "./openMode";
import { itemKey, itemName } from "./workItem";
import { isBare, NothingWritten, WorkItemFolds, WorkItemMain } from "./WorkItemOverview";
import { WorkItemStrip } from "./WorkItemStrip";
import { usePlaces, WorkItemWhere, type WhereActions } from "./WorkItemWhere";

const PRIORITY = { p0: "Urgent", p1: "High priority", p2: "Medium priority", p3: "Low priority" };

const MODES: Record<OpenMode, { readonly label: string; readonly icon: LucideIcon }> = {
  panel: { label: "Panel", icon: PanelRightIcon },
  modal: { label: "Window", icon: SquareIcon },
  full: { label: "Full size", icon: Maximize2Icon },
};

function OpenAs({
  mode,
  onMode,
}: {
  readonly mode: OpenMode;
  readonly onMode: (mode: OpenMode) => void;
}) {
  const { label, icon: Icon } = MODES[mode];
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-sm" variant="ghost" />}
        aria-label={`Open as: ${label}`}
      >
        <Icon />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup value={mode} onValueChange={(next) => onMode(next as OpenMode)}>
          <MenuGroupLabel>Open as</MenuGroupLabel>
          {(Object.keys(MODES) as OpenMode[]).map((entry) => {
            const { label: name, icon: EntryIcon } = MODES[entry];
            return (
              <MenuRadioItem key={entry} value={entry} closeOnClick>
                <span className="flex items-center gap-2">
                  <EntryIcon aria-hidden className="size-3.5" />
                  {name}
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

/** Takes the focus the covered list had. A page opened by a link had none to take. */
function BackButton({ onClick }: { readonly onClick: () => void }) {
  const router = useRouter();
  const [fromList] = useState(() => router.state.location.state.moorageItemDepth !== undefined);
  return (
    <Button
      autoFocus={fromList}
      size="icon-sm"
      variant="ghost"
      className="-ml-2"
      aria-label="Back to the list"
      onClick={onClick}
    >
      <ArrowLeftIcon />
    </Button>
  );
}

/**
 * One Work Item, the same wherever it stands: beside a list, over it, in a window, or in a thread's
 * right panel. Its host decides what each size means there.
 */
export function WorkItemView({
  row,
  list,
  mode,
  covers = false,
  onMode,
  onMove,
  onClose,
  ...where
}: WhereActions & {
  readonly row: WorkRowView;
  /** The list it was opened from, as the person sees it: the arrows walk this. */
  readonly list: ReadonlyArray<WorkRowView>;
  /** Null where there is no room for another size. */
  readonly mode: OpenMode | null;
  /** It stands in the place of the list, so its way out is back to it. */
  readonly covers?: boolean;
  readonly onMode: (mode: OpenMode) => void;
  readonly onMove: (row: WorkRowView) => void;
  readonly onClose: () => void;
}) {
  const key = itemKey(row);
  const index = list.findIndex((entry) => itemKey(entry) === key);
  const previous = list[index - 1];
  const next = index < 0 ? undefined : list[index + 1];
  const places = usePlaces(row, where);
  const { area } = row;

  return (
    <article aria-label={itemName(row)} className="@container/item h-full min-h-0 bg-background">
      <div className="mx-auto flex h-full max-w-5xl flex-col @min-[64.5rem]/item:border-x">
        <div className="flex min-h-11 shrink-0 items-center gap-1 pr-2 pl-4 @lg/item:pl-5">
          {covers ? <BackButton onClick={onClose} /> : null}
          <p className="flex min-w-0 flex-1 gap-1 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">{row.project.name}</span>
            <span aria-hidden>›</span>
            <span className="shrink-0">{itemName(row)}</span>
          </p>
          {index < 0 || list.length < 2 ? null : (
            <>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Previous item"
                disabled={!previous}
                onClick={() => previous && onMove(previous)}
              >
                <ArrowUpIcon />
              </Button>
              <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                {index + 1} of {list.length}
              </span>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Next item"
                disabled={!next}
                onClick={() => next && onMove(next)}
              >
                <ArrowDownIcon />
              </Button>
            </>
          )}
          {mode === null ? null : <OpenAs mode={mode} onMode={onMode} />}
          {covers ? null : (
            <Button size="icon-sm" variant="ghost" aria-label="Close item" onClick={onClose}>
              <XIcon />
            </Button>
          )}
        </div>

        <div key={key} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
          <header className="px-4 pt-1 pb-4 @lg/item:px-5">
            <h2 className="text-xl leading-snug font-semibold [overflow-wrap:anywhere]">
              {row.title}
            </h2>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground sm:text-xs">
              <StatusBadge row={row} />
              <span>{PRIORITY[row.priority]}</span>
              <span>Size {row.size.toUpperCase()}</span>
              <span>{area.charAt(0).toUpperCase() + area.slice(1)}</span>
            </div>
          </header>
          <WorkItemStrip row={row} />
          <div className="flex-1 @3xl/item:grid @3xl/item:grid-cols-[minmax(0,1fr)_21rem] @3xl/item:grid-rows-[auto_1fr]">
            <div className="min-w-0">
              {isBare(row) ? <NothingWritten row={row} /> : null}
              <WorkItemMain row={row} onOpen={where.onOpen} />
            </div>
            {places.length > 0 ? (
              <div className="min-w-0 border-t px-4 py-4 @lg/item:px-5 @3xl/item:col-start-2 @3xl/item:row-span-2 @3xl/item:row-start-1 @3xl/item:border-t-0 @3xl/item:border-l">
                <WorkItemWhere places={places} />
              </div>
            ) : null}
            <div className="min-w-0 pb-6 @3xl/item:col-start-1">
              <WorkItemFolds row={row} onOpen={where.onOpen} />
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}
