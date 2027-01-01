import { Trace, TraceBranch, TraceTitle, TraceLine, TraceIcon, TraceIndicator } from "../ui/trace";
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

type TraceLineContent = {
  icon?: ReactNode;
  label: ReactNode;
  beside?: ReactNode;
  trailing?: ReactNode;
  wrapLabel?: boolean;
};
type TraceToggleProps = Omit<ComponentProps<"div">, "className" | "style" | "children">;
const traceFocusRing =
  "rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

function WorkLogLine({
  icon,
  label,
  beside,
  trailing,
  wrapLabel,
  expanded,
  ...props
}: TraceLineContent & TraceToggleProps & { expanded?: boolean | undefined }) {
  const ring = props.role === "button" && traceFocusRing;
  return (
    <div
      {...(beside ? {} : props)}
      className={cn("flex min-h-6 min-w-0 items-center gap-1.5 select-none", !beside && ring)}
    >
      <div
        {...(beside ? props : {})}
        className={cn("flex min-w-0 items-center gap-1", beside ? ring : "flex-1")}
      >
        <TraceLine>
          {icon ? <TraceIcon>{icon}</TraceIcon> : null}
          <TraceTitle wrap={wrapLabel}>{label}</TraceTitle>
        </TraceLine>
        {expanded !== undefined ? <TraceIndicator expanded={expanded} /> : null}
      </div>
      {beside ? (
        <div className="me-auto flex max-w-1/2 shrink-0 flex-wrap items-baseline gap-x-1.5">
          {beside}
        </div>
      ) : null}
      {trailing}
    </div>
  );
}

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
      <TraceBranch compact>
        <Trace compact>{children}</Trace>
      </TraceBranch>
    </GroupedRows>
  );
}

function useRowClassName(interactive: boolean, focusable = interactive) {
  const grouped = use(GroupedRows);
  return cn(
    "group/timeline-row relative w-full min-w-0 rounded-md px-1 text-start motion-safe:transition-colors motion-safe:duration-150",
    grouped ? "py-0.5" : "py-1",
    interactive && "cursor-pointer hover:bg-foreground/[0.045] focus-within:bg-foreground/[0.035]",
    focusable && traceFocusRing,
  );
}

export function WorkLogButton({
  icon,
  label,
  trailing,
  wrapLabel = false,
  ...buttonProps
}: TraceLineContent & Omit<ComponentProps<"button">, "className" | "style" | "children">) {
  const className = useRowClassName(true);
  return (
    <button {...buttonProps} type="button" className={className}>
      <WorkLogLine
        expanded={
          typeof buttonProps["aria-expanded"] === "boolean"
            ? buttonProps["aria-expanded"]
            : undefined
        }
        icon={icon}
        label={label}
        trailing={trailing}
        wrapLabel={wrapLabel}
      />
    </button>
  );
}

type RowProps = Omit<ComponentProps<"div">, "className" | "style"> & {
  toggle?: TraceToggleProps | undefined;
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
}: TraceLineContent & RowProps) {
  const className = useRowClassName(rowProps.onClick !== undefined, false);
  const detailsId = useId();
  return (
    <div {...rowProps} className={className}>
      <WorkLogLine
        expanded={
          typeof toggle?.["aria-expanded"] === "boolean" ? toggle["aria-expanded"] : undefined
        }
        aria-controls={toggle ? detailsId : undefined}
        {...toggle}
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
      aria-keyshortcuts={kind === "text" ? "Space Shift+Space" : undefined}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        atLiveEdgeRef.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX;
      }}
      className={cn(
        "cursor-auto motion-safe:animate-step-in",
        kind === "text"
          ? "flex max-h-96 flex-col gap-3 overflow-auto pe-2 text-sm select-text"
          : kind === "panel"
            ? "mb-2"
            : kind === "compact-panel"
              ? "mt-1 mb-2 sm:ms-6"
              : "mt-1 sm:ms-5.5",
      )}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {kind === "panel" ? <TraceBranch>{children}</TraceBranch> : children}
    </div>
  );
}
