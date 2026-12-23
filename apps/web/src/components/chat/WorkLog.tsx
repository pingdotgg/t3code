import {
  createContext,
  use,
  useId,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { cn } from "../../lib/utils";

const GroupedRows = createContext(false);
const CardSurface = createContext(false);

type WorkLogSurface = "plain" | "card";
type WorkLogStatus = "idle" | "running" | "error" | "warning";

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
        layout === "group-header"
          ? "pb-0.5"
          : continues || layout === "group-content"
            ? "pb-1.5"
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
      <div className="relative ms-3 mt-1 flex min-w-0 flex-col gap-0.5 border-s border-border/65 ps-3 py-0.5">
        {children}
      </div>
    </GroupedRows>
  );
}

type RowContent = {
  icon?: ReactNode;
  label: ReactNode;
  /** Links right after the label. They sit outside a toggle, which would hide them from assistive tech. */
  beside?: ReactNode;
  trailing?: ReactNode;
  wrapLabel?: boolean;
  surface?: WorkLogSurface;
  status?: WorkLogStatus;
  expanded?: boolean;
};

const focusRingClassName =
  "rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

type LineProps = Omit<ComponentProps<"div">, "className" | "style" | "children">;

function WorkLogIcon({
  icon,
  surface,
  status,
}: {
  icon: ReactNode;
  surface: WorkLogSurface;
  status: WorkLogStatus;
}) {
  if (surface === "plain") {
    return (
      <span className="relative min-w-6 shrink-0 leading-0">
        <span className="inline-block h-6 min-w-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]">
          <span className="flex size-full items-center justify-center">{icon}</span>
        </span>
      </span>
    );
  }
  return (
    <span
      className={cn(
        "relative flex size-5.5 shrink-0 items-center justify-center ring-1 transition-[background-color,box-shadow,color,border-radius] duration-200",
        status === "running" ? "rounded-full" : "rounded-md",
        status === "running"
          ? "bg-primary/10 ring-primary/25 text-primary"
          : status === "error"
            ? "bg-destructive/10 ring-destructive/25 text-destructive"
            : status === "warning"
              ? "bg-warning/10 ring-warning/30 text-warning"
              : "bg-muted/65 ring-border/60 group-hover/timeline-row:bg-muted group-hover/timeline-row:ring-border",
      )}
    >
      {icon}
      {status === "running" ? (
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          className="tool-orbit-spin pointer-events-none absolute -inset-px size-[calc(100%+2px)] text-primary"
        >
          <circle
            cx="12"
            cy="12"
            r="11"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeDasharray="18 52"
          />
        </svg>
      ) : null}
    </span>
  );
}

function WorkLogLine({
  icon,
  label,
  beside,
  trailing,
  wrapLabel,
  surface = "plain",
  status = "idle",
  ...lineProps
}: Omit<RowContent, "expanded"> & LineProps) {
  const toggleRing = lineProps.role === "button" && focusRingClassName;
  return (
    <div
      {...(beside ? {} : lineProps)}
      className={cn(
        "flex min-h-6 min-w-0 text-sm leading-relaxed select-none [&_*]:select-none",
        surface === "plain" ? "gap-1.5" : "gap-2",
        wrapLabel ? "items-start" : "items-center",
        !beside && toggleRing,
      )}
    >
      <div
        {...(beside ? lineProps : {})}
        className={cn(
          "flex min-w-0",
          beside ? toggleRing : "flex-1",
          surface === "plain"
            ? "items-baseline gap-1.5"
            : cn("gap-2", wrapLabel ? "items-start" : "items-center"),
        )}
      >
        {icon ? <WorkLogIcon icon={icon} surface={surface} status={status} /> : null}
        <div
          className={cn(
            "min-w-0 flex-1 text-secondary-label transition-colors duration-150",
            surface === "card" && "group-hover/timeline-row:text-foreground/95",
            // A wrapped label with no spaces still has to break, or the lane clips it unmarked.
            wrapLabel ? "wrap-anywhere" : "truncate [&_*]:whitespace-nowrap",
          )}
        >
          {label}
        </div>
      </div>
      {beside ? (
        <div className="mr-auto flex max-w-1/2 shrink-0 flex-wrap items-baseline gap-x-1.5">
          {beside}
        </div>
      ) : null}
      {trailing}
    </div>
  );
}

function useRowClassName({
  interactive,
  focusable = interactive,
  surface = "plain",
  status = "idle",
  expanded = false,
}: {
  interactive: boolean;
  focusable?: boolean;
  surface?: WorkLogSurface;
  status?: WorkLogStatus;
  expanded?: boolean;
}) {
  const grouped = use(GroupedRows);
  if (surface === "card") {
    return cn(
      "group/timeline-row relative w-full min-w-0 overflow-hidden text-left transition-[background-color,border-color,box-shadow] duration-150",
      // A live row's button is behind this card, so the card draws its focus ring.
      "group-focus-visible/live-work:ring-2 group-focus-visible/live-work:ring-inset group-focus-visible/live-work:ring-ring/70",
      grouped
        ? cn(
            "rounded-md px-2 py-1",
            expanded
              ? "bg-card/85 ring-1 ring-inset ring-border/75 shadow-2xs"
              : status === "running"
                ? "bg-primary/[0.06] ring-1 ring-inset ring-primary/25"
                : status === "error"
                  ? "bg-destructive/[0.045] ring-1 ring-inset ring-destructive/20"
                  : status === "warning"
                    ? "bg-warning/[0.05] ring-1 ring-inset ring-warning/25"
                    : interactive
                      ? "hover:bg-muted/50"
                      : undefined,
          )
        : cn(
            "rounded-lg border px-2.5 py-1.5",
            expanded
              ? "border-border/90 bg-card/85 shadow-xs"
              : status === "running"
                ? "border-primary/30 bg-card/75 shadow-2xs"
                : status === "error"
                  ? "border-destructive/30 bg-destructive/[0.04]"
                  : status === "warning"
                    ? "border-warning/35 bg-warning/[0.05]"
                    : cn(
                        "border-border/55 bg-card/45",
                        interactive && "hover:border-border/90 hover:bg-card/80 hover:shadow-2xs",
                      ),
          ),
      interactive && "cursor-pointer",
      focusable && focusRingClassName,
    );
  }
  return cn(
    "group/timeline-row relative w-full min-w-0 rounded-md px-0.5 text-left transition-colors",
    grouped ? "py-0" : "py-0.5",
    interactive && "cursor-pointer",
    focusable && focusRingClassName,
  );
}

function LiveSweepEdge() {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-x-0 top-0 h-px overflow-hidden rounded-t-lg"
    >
      <span className="tool-border-sweep block h-full w-1/3 bg-gradient-to-r from-transparent via-primary/75 to-transparent" />
    </span>
  );
}

export function WorkLogButton({
  icon,
  label,
  trailing,
  wrapLabel = false,
  surface = "plain",
  status = "idle",
  expanded = false,
  ...buttonProps
}: Omit<RowContent, "status"> & {
  status?: Exclude<WorkLogStatus, "running">;
} & Omit<ComponentProps<"button">, "className" | "style" | "children">) {
  const className = useRowClassName({ interactive: true, surface, status, expanded });
  return (
    <button {...buttonProps} type="button" className={className}>
      <WorkLogLine
        icon={icon}
        label={label}
        trailing={trailing}
        wrapLabel={wrapLabel}
        surface={surface}
        status={status}
      />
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
  beside,
  trailing,
  wrapLabel = false,
  surface = "plain",
  status = "idle",
  expanded = false,
  toggle,
  children,
  ...rowProps
}: RowContent & RowProps) {
  const running = surface === "card" && status === "running";
  const className = useRowClassName({
    interactive: rowProps.onClick !== undefined,
    focusable: false,
    surface,
    status,
    expanded,
  });
  const detailsId = useId();
  return (
    <CardSurface value={surface === "card"}>
      {/* The spread comes last: tooltip triggers pass their own ref. */}
      <div ref={running ? observeVisibleAnimation : undefined} {...rowProps} className={className}>
        {running ? <LiveSweepEdge /> : null}
        <WorkLogLine
          aria-controls={toggle ? detailsId : undefined}
          {...toggle}
          icon={icon}
          label={label}
          beside={beside}
          trailing={trailing}
          wrapLabel={wrapLabel}
          surface={surface}
          status={status}
        />
        {toggle ? <div id={detailsId}>{children}</div> : children}
      </div>
    </CardSurface>
  );
}

const LIVE_EDGE_PX = 4;

export function WorkLogDetails({
  children,
  kind = "text",
  followLive = false,
  animateEnter = false,
}: {
  children: ReactNode;
  kind?: "text" | "panel" | "compact-panel" | "media";

  followLive?: boolean;
  /** Set when the user just opened them, not when an already open row mounts. */
  animateEnter?: boolean;
}) {
  const inCard = use(CardSurface);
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
        animateEnter && "tool-details-enter",
        kind === "text"
          ? inCard
            ? "mt-2 flex max-h-96 flex-col gap-3 overflow-auto border-t border-border/50 pt-2 ps-2.5 border-s-2 border-s-primary/25 select-text"
            : "ms-3 mt-1 flex max-h-96 flex-col gap-3 overflow-auto border-s-2 border-primary/25 ps-3.5 py-1 select-text"
          : kind === "panel"
            ? inCard
              ? "mt-2 border-t border-border/50 pt-2 pb-0.5"
              : "ms-1 mt-0.5 mb-1.5 pb-2"
            : kind === "compact-panel"
              ? inCard
                ? "mt-1.5 border-t border-border/50 pt-1.5"
                : "ms-1 my-0.5"
              : inCard
                ? "mt-2 border-t border-border/50 pt-2"
                : "ms-1 mt-1",
      )}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}
