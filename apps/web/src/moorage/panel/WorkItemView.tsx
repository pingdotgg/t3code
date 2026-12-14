/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  Maximize2Icon,
  MessageSquareIcon,
  PanelRightIcon,
  PlayIcon,
  SquareIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import { PullRequestDetailTabBar } from "~/components/pullRequest/PullRequestDetailLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "~/components/ui/menu";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import type { GoalView } from "../goals/goal";
import { setFirstStart } from "../products/firstStart";
import { stateVariant, type MilestoneView, type WorkRowView } from "../products/model";
import { defaultCheckout, useCheckouts } from "../products/scope";
import type { OpenMode } from "./openMode";
import { pretend } from "./pretend";
import { itemKey, itemName, linesToAgree, nextStep, timeAgo, type Action } from "./workItem";
import { WorkItemActivity } from "./WorkItemActivity";
import { WorkItemAround } from "./WorkItemAround";
import { Numbered, WorkItemOverview } from "./WorkItemOverview";

const PRIORITY = { p0: "Urgent", p1: "High priority", p2: "Medium priority", p3: "Low priority" };

const MODES: Record<OpenMode, { readonly label: string; readonly icon: LucideIcon }> = {
  panel: { label: "Panel", icon: PanelRightIcon },
  modal: { label: "Modal", icon: SquareIcon },
  full: { label: "Full", icon: Maximize2Icon },
};

const TABS = [
  { value: "overview", label: "Overview" },
  { value: "activity", label: "Activity" },
] as const;
type Tab = (typeof TABS)[number]["value"];

const ACTIONS: Record<Action, { readonly label: string; readonly icon: LucideIcon | null }> = {
  accept: { label: "Accept", icon: CheckIcon },
  start: { label: "Start", icon: PlayIcon },
  work: { label: "Work on it", icon: null },
  "open-thread": { label: "Open thread", icon: MessageSquareIcon },
  "mark-done": { label: "Mark done", icon: CheckIcon },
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
        render={<Button size="icon-xs" variant="ghost" />}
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

/** One sentence on what happens to the item next, with the buttons that do it. */
function NextStep({ row }: { readonly row: WorkRowView }) {
  const { handleNewThread } = useHandleNewThread();
  const checkout = defaultCheckout(useCheckouts(row.project), usePrimaryEnvironmentId());
  const { sentence, actions } = nextStep(row);
  const agree = linesToAgree(row);
  const name = itemName(row);
  const act = (action: Action) => {
    if (action === "accept") return pretend(`Accepted ${name}`);
    if (action === "start") return pretend(`Started ${name}`);
    if (action === "mark-done") return pretend(`Marked ${name} Done`);
    if (action === "open-thread") return pretend(`The thread of ${name}`);
    // Working on a Proposed item accepts it.
    if (row.state === "proposed") pretend(`Accepted ${name}`);
    if (checkout) void handleNewThread(scopeProjectRef(checkout.environmentId, checkout.id));
    else setFirstStart([row.project]);
  };
  return (
    <section
      aria-label="What happens next"
      className={cn(
        "mt-4 flex min-h-11.5 flex-wrap gap-x-4 gap-y-2.5 rounded-lg border bg-muted/40 px-3 py-2.5",
        agree.length === 0 ? "items-center" : "items-start",
      )}
    >
      <div className="min-w-48 flex-1 text-sm">
        <p className={cn(agree.length > 0 && "pt-0.5")}>{sentence}</p>
        {agree.length > 0 ? (
          <>
            <p className="mt-2.5 text-xs text-muted-foreground">
              Accepting also agrees to {agree.length === 1 ? "this line" : "these lines"} of the
              spec:
            </p>
            <div className="mt-1.5">
              <Numbered lines={agree} />
            </div>
          </>
        ) : null}
      </div>
      {actions.length > 0 ? (
        <div className="flex shrink-0 gap-2">
          {actions.map((action, index) => {
            const { label, icon: Icon } = ACTIONS[action];
            return (
              <Button
                key={action}
                size="xs"
                variant={index === 0 ? "default" : "outline"}
                onClick={() => act(action)}
              >
                {Icon ? <Icon /> : null}
                {label}
              </Button>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

/**
 * One Work item, the same wherever it is docked: beside a list, in a thread's right panel, as a
 * modal or using the whole area. The host decides what each mode means there.
 */
export function WorkItemView({
  row,
  list,
  mode,
  onMode,
  onMove,
  onOpen,
  onOpenMilestone,
  onOpenGoal,
  onClose,
}: {
  readonly row: WorkRowView;
  /** The list it was opened from, as the person sees it: the arrows walk this. */
  readonly list: ReadonlyArray<WorkRowView>;
  /** Null where there is no room for another size. */
  readonly mode: OpenMode | null;
  readonly onMode: (mode: OpenMode) => void;
  readonly onMove: (row: WorkRowView) => void;
  readonly onOpen: (row: WorkRowView) => void;
  readonly onOpenMilestone: (milestone: MilestoneView) => void;
  readonly onOpenGoal: (goal: GoalView) => void;
  readonly onClose: () => void;
}) {
  const key = itemKey(row);
  const [chosen, setChosen] = useState<{ readonly key: string; readonly tab: Tab } | null>(null);
  const tab = chosen?.key === key ? chosen.tab : "overview";
  const index = list.findIndex((entry) => itemKey(entry) === key);
  const previous = list[index - 1];
  const next = index < 0 ? undefined : list[index + 1];
  const { area } = row;

  return (
    <article
      aria-label={itemName(row)}
      className="@container/item flex h-full min-h-0 flex-col bg-background"
    >
      <div className="flex min-h-10 shrink-0 items-center gap-1 pt-1 pr-2 pl-4">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">
          {row.project.name} / <span className="whitespace-nowrap">{itemName(row)}</span>
        </span>
        {index < 0 ? null : (
          <>
            <Button
              size="icon-xs"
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
              size="icon-xs"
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
        <Button size="icon-xs" variant="ghost" aria-label="Close item" onClick={onClose}>
          <XIcon />
        </Button>
      </div>

      <div key={key} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <header className="px-4 pt-1 pb-4">
          <h2 className="text-base leading-snug font-semibold [overflow-wrap:anywhere]">
            {row.title}
          </h2>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <Badge variant={stateVariant(row.state)}>{row.stateLabel}</Badge>
            <span>{PRIORITY[row.priority]}</span>
            <span>Size {row.size.toUpperCase()}</span>
            <span>{area.charAt(0).toUpperCase() + area.slice(1)}</span>
            <span>Updated {timeAgo(row.hoursAgo)}</span>
          </div>
          <NextStep row={row} />
        </header>
        <div className="sticky top-0 z-20 border-b border-border/60 bg-background">
          <PullRequestDetailTabBar
            label="Item tabs"
            tabs={TABS}
            value={tab}
            onValueChange={(value) => setChosen({ key, tab: value })}
          />
        </div>
        <div className="grid flex-1 content-start @3xl/item:content-stretch @3xl/item:grid-cols-[minmax(0,1fr)_18rem]">
          <div className="min-w-0 pt-1">
            {tab === "overview" ? (
              <WorkItemOverview row={row} open={onOpen} pretend={pretend} />
            ) : (
              <WorkItemActivity row={row} />
            )}
          </div>
          <aside
            aria-label="Around this item"
            className={cn(
              "px-4 pt-4 pb-6 has-[>div:empty]:hidden @3xl/item:border-l @3xl/item:border-border/60",
              tab === "activity" && "hidden @3xl/item:block",
            )}
          >
            <WorkItemAround
              row={row}
              open={onOpen}
              pretend={pretend}
              openMilestone={onOpenMilestone}
              openGoal={onOpenGoal}
            />
          </aside>
        </div>
      </div>
    </article>
  );
}
