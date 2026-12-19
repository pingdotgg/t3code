import {
  createContext,
  use,
  useId,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { cn } from "../../lib/utils";

const GroupedRows = createContext(false);

/** Groups may span virtualized timeline items. Each part owns its trailing space. */
export function WorkLogBlock({
  layout = "standalone",
  continues = false,
  children,
}: {
  layout?: "standalone" | "group-header" | "group-content";
  continues?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <div
      className={
        continues || layout === "group-header"
          ? "pb-0"
          : layout === "group-content"
            ? "pb-1"
            : "pb-2"
      }
    >
      {children}
    </div>
  );
}

export function WorkLogList({ children }: { children: ReactNode }) {
  return (
    <GroupedRows value>
      {/* No indent here: each row's WorkLogBranch indents it, leaving the tree rail its lane. */}
      <div className="flex min-w-0 flex-col">{children}</div>
    </GroupedRows>
  );
}

/*
 * The tree rail. Its colour is translucent, so no two pieces may overlap: a pixel painted twice
 * shows lighter. The rail is the 1px column at x 13–14, under the centre of the header's icon
 * (2px row padding + half the 24px icon column), on whole pixels so it stays crisp at 1x. A
 * branch leaves it on the row's first line at y 11–12 and stops 2px short of the row's icon.
 */
const railPiece = "pointer-events-none absolute";
const railColor = "bg-muted-foreground/30";
const railCurveColor = "border-muted-foreground/30";

/**
 * Hangs a row off the rail that drops from the icon of the group header above it, so an
 * expanded group reads as the children of that header. Each row draws its own piece of the
 * rail, so the tree survives virtualization: a ├ that carries the rail on, or a ╰ that ends it.
 */
export function WorkLogBranch({ last, children }: { last: boolean; children: ReactNode }) {
  return (
    <div className="relative min-w-0 pl-5">
      {last ? (
        <span
          aria-hidden
          className={cn(
            railPiece,
            railCurveColor,
            "top-0 left-[13px] h-3 w-[11px] rounded-bl-md border-b border-l",
          )}
        />
      ) : (
        <>
          <span aria-hidden className={cn(railPiece, railColor, "inset-y-0 left-[13px] w-px")} />
          <span
            aria-hidden
            className={cn(railPiece, railColor, "top-[11px] left-[14px] h-px w-2.5")}
          />
        </>
      )}
      {children}
    </div>
  );
}

/**
 * The top of the rail, drawn by an expanded group's header from just under its icon to its
 * bottom edge so the rail reads as one line into the first row. The header must be `relative`.
 */
export function WorkLogBranchStem() {
  return (
    <span
      aria-hidden
      className={cn(railPiece, railColor, "top-[22px] bottom-0 left-[13px] w-px")}
    />
  );
}

type RowContent = {
  icon?: ReactNode;
  label: ReactNode;
  trailing?: ReactNode;
  wrapLabel?: boolean;
};

const focusRingClassName =
  "rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

type LineProps = Omit<ComponentProps<"div">, "className" | "style" | "children">;

function WorkLogLine({ icon, label, trailing, wrapLabel, ...lineProps }: RowContent & LineProps) {
  return (
    <div
      {...lineProps}
      className={cn(
        "flex min-h-6 min-w-0 gap-1.5 text-sm leading-relaxed select-none [&_*]:select-none",
        wrapLabel ? "items-start" : "items-center",
        lineProps.role === "button" && focusRingClassName,
      )}
    >
      <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
        {icon ? (
          <span className="relative min-w-6 shrink-0 leading-0">
            <span className="inline-block h-6 min-w-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]">
              <span className="flex size-full items-center justify-center">{icon}</span>
            </span>
          </span>
        ) : null}
        <div
          className={cn(
            "min-w-0 flex-1 text-secondary-label",
            // A wrapped label with no spaces still has to break, or the lane clips it unmarked.
            wrapLabel ? "wrap-anywhere" : "truncate [&_*]:whitespace-nowrap",
          )}
        >
          {label}
        </div>
      </div>
      {trailing}
    </div>
  );
}

function useRowClassName(interactive: boolean, focusable = interactive) {
  const grouped = use(GroupedRows);
  return cn(
    "group/timeline-row relative w-full min-w-0 rounded-md px-0.5 text-left transition-colors",
    grouped ? "py-0" : "py-0.5",
    interactive && "cursor-pointer",
    focusable && focusRingClassName,
  );
}

export function WorkLogButton({
  icon,
  label,
  trailing,
  wrapLabel = false,
  ...buttonProps
}: RowContent & Omit<ComponentProps<"button">, "className" | "style" | "children">) {
  const className = useRowClassName(true);
  return (
    <button {...buttonProps} type="button" className={className}>
      <WorkLogLine icon={icon} label={label} trailing={trailing} wrapLabel={wrapLabel} />
    </button>
  );
}

type RowProps = Omit<ComponentProps<"div">, "className" | "style"> & {
  toggle?: LineProps | undefined;
};

/**
 * Div disclosure permits selectable detail and nested actions. `toggle` goes on
 * the header line only: assistive tech hides a button's children.
 */
export function WorkLogRow({
  icon,
  label,
  trailing,
  wrapLabel = false,
  toggle,
  children,
  ...rowProps
}: RowContent & RowProps) {
  const className = useRowClassName(rowProps.onClick !== undefined, false);
  const detailsId = useId();
  return (
    <div {...rowProps} className={className}>
      <WorkLogLine
        aria-controls={toggle ? detailsId : undefined}
        {...toggle}
        icon={icon}
        label={label}
        trailing={trailing}
        wrapLabel={wrapLabel}
      />
      {toggle ? <div id={detailsId}>{children}</div> : children}
    </div>
  );
}

const LIVE_EDGE_PX = 4;

export function WorkLogDetails({
  children,
  kind = "text",
  followLive = false,
}: {
  children: ReactNode;
  kind?: "text" | "panel" | "compact-panel" | "media";

  followLive?: boolean;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const atLiveEdgeRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the scroller's scrollTop to the bottom after each commit while following live output
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (followLive && atLiveEdgeRef.current && scroller) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  });
  return (
    <div
      ref={scrollerRef}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        atLiveEdgeRef.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX;
      }}
      className={cn(
        "cursor-auto",
        kind === "text"
          ? "ms-7 flex max-h-96 flex-col gap-3 overflow-auto px-0.5 py-1 select-text"
          : kind === "panel"
            ? "ms-1 mt-0.5 mb-1.5 pb-2"
            : kind === "compact-panel"
              ? "ms-1 my-0.5"
              : "ms-1 mt-1",
      )}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}
