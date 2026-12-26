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
      <div className="flex min-w-0 flex-col ps-4">{children}</div>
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
};

const focusRingClassName =
  "rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

type LineProps = Omit<ComponentProps<"div">, "className" | "style" | "children">;

function WorkLogLine({
  icon,
  label,
  beside,
  trailing,
  wrapLabel,
  interactiveHeader = false,
  ...lineProps
}: RowContent & LineProps & { interactiveHeader?: boolean }) {
  const isButtonHeader = lineProps.role === "button";
  const toggleRing = isButtonHeader && focusRingClassName;
  return (
    <div
      {...(beside ? {} : lineProps)}
      className={cn(
        "flex min-h-6 min-w-0 gap-1.5 text-sm leading-relaxed select-none [&_*]:select-none",
        wrapLabel ? "items-start" : "items-center",
        !beside && isButtonHeader && "-mx-1.5 px-1.5",
        !beside && toggleRing,
        interactiveHeader &&
          "rounded-xl transition-colors hover:bg-foreground/4 dark:hover:bg-foreground/6",
      )}
    >
      <div
        {...(beside ? lineProps : {})}
        className={cn("flex min-w-0 items-baseline gap-1.5", beside ? toggleRing : "flex-1")}
      >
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
      {beside ? (
        <div className="mr-auto flex max-w-1/2 shrink-0 flex-wrap items-baseline gap-x-1.5">
          {beside}
        </div>
      ) : null}
      {trailing}
    </div>
  );
}

function useRowClassName(interactive: boolean, focusable = interactive, hoverable = interactive) {
  const grouped = use(GroupedRows);
  return cn(
    "group/timeline-row relative w-full min-w-0 rounded-xl px-1.5 text-left transition-colors",
    grouped ? "py-0" : "py-0.5",
    interactive && "cursor-pointer",
    hoverable && "hover:bg-foreground/4 dark:hover:bg-foreground/6",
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
  beside,
  trailing,
  wrapLabel = false,
  toggle,
  children,
  ...rowProps
}: RowContent & RowProps) {
  const interactive = rowProps.onClick !== undefined;
  const expanded = toggle?.["aria-expanded"] === true || toggle?.["aria-expanded"] === "true";
  const className = useRowClassName(interactive, false, interactive && !expanded);
  const detailsId = useId();
  return (
    <div {...rowProps} className={className}>
      <WorkLogLine
        aria-controls={toggle ? detailsId : undefined}
        {...toggle}
        interactiveHeader={interactive && expanded}
        icon={icon}
        label={label}
        beside={beside}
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
  framed = true,
  followLive = false,
}: {
  children: ReactNode;
  kind?: "text" | "panel" | "compact-panel" | "media";
  framed?: boolean;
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
          ? "ms-7 mt-1.5 mb-2 flex max-h-96 flex-col gap-3 overflow-auto rounded-xl border border-border/45 bg-card/65 px-3.5 py-2.5 select-text shadow-xs/5"
          : kind === "panel"
            ? framed
              ? "ms-2 mt-1.5 mb-2.5 overflow-hidden rounded-xl border border-border/50 bg-card/80 p-3 shadow-xs/5"
              : "ms-2 mt-1.5 mb-2.5"
            : kind === "compact-panel"
              ? framed
                ? "ms-2 my-1.5 overflow-hidden rounded-xl border border-border/45 bg-card/70 px-3 py-2 shadow-xs/5"
                : "ms-2 my-1.5"
              : "ms-2 mt-1.5",
      )}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}
