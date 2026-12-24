import { useAtomValue } from "@effect/atom-react";
import { toServerClock, type ClockStore } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  AGENT_SWIMLANE_EFFORT_COLORS,
  AGENT_SWIMLANE_GEOMETRY,
  AGENT_SWIMLANE_MARK_SIZE,
  agentSwimlaneActivityLabel,
  agentSwimlaneColor,
  agentSwimlaneConnectorPath,
  agentSwimlaneElapsedMs,
  agentSwimlaneMark,
  agentSwimlaneOpenBarWidth,
  agentSwimlanePlayhead,
  agentSwimlaneProgressGradient,
  agentSwimlaneScale,
  agentSwimlaneStopTargets,
  agentSwimlaneTimelineText,
  deriveThreadAgentSwimlane,
  formatAgentSwimlaneRuntime,
  hiddenAgentSwimlanesAtom,
  layoutAgentSwimlane,
  withAgentSwimlaneHidden,
  type AgentSwimlane,
  type AgentSwimlaneBar,
  type AgentSwimlaneEffortLevel,
  type AgentSwimlaneLayout,
  type AgentSwimlaneStep,
} from "@t3tools/client-runtime/state/agent-swimlane";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftRightIcon,
  BotIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  CopyIcon,
  EyeOffIcon,
  ListChecksIcon,
  ListTreeIcon,
  MoreHorizontalIcon,
  RotateCwIcon,
  SquareIcon,
  WaypointsIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { observeResize } from "~/lib/observeResize";
import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { visibleClock } from "~/lib/visibleClock";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  useChildThreadInputs,
  useDescendantSubagentShells,
  useHiddenThreadKeys,
  useQuietThreadProjection,
  useQuietThreadShell,
  useReopenedRemoteTasks,
  useSubagentChildShellsComplete,
} from "~/state/entities";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { ComposerBanner } from "./ComposerBanner";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { ActivityShimmerOverlay } from "./TimelineRowParts";
import { toSubagentElapsedInput } from "./threadSubagentsPanel.logic";

type OpenThread = (
  threadId: ThreadId,
  environmentId?: EnvironmentId,
  intent?: SideThreadOpenIntent,
) => void;

interface AgentSwimlaneCardProps {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenThread: OpenThread;
}

/** The card's own colors and half-step sizes, which sit between the theme's tokens. */
const CARD_STYLE = {
  "--swimlane-blue": "#2f8cff",
  "--swimlane-hexagon": "light-dark(#2f6fff, #5c94ff)",
  "--swimlane-radius": `${AGENT_SWIMLANE_GEOMETRY.cornerRadius}px`,
  "--swimlane-text": "13px",
  "--swimlane-text-small": "12.5px",
  "--swimlane-fade-start": "calc(100% - 18px)",
  "--swimlane-fade-end": "calc(100% - 14px)",
} as CSSProperties;

export function AgentSwimlaneCard(props: AgentSwimlaneCardProps) {
  const enabled = useClientSettings((settings) => settings.agentSwimlaneCardEnabled);
  const key = threadKey(props.threadRef);
  const hidden = useAtomValue(hiddenAgentSwimlanesAtom).has(key);
  return enabled && !hidden ? <LiveAgentSwimlaneCard key={key} {...props} /> : null;
}

/** Brings a hidden card back. Renders nothing while the card shows or the experiment is off. */
export function ShowAgentSwimlaneButton({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const enabled = useClientSettings((settings) => settings.agentSwimlaneCardEnabled);
  const key = threadKey(threadRef);
  const hidden = useAtomValue(hiddenAgentSwimlanesAtom).has(key);
  if (!enabled || !hidden) return null;
  return (
    <Button size="xs" variant="ghost" onClick={() => setSwimlaneHidden(key, false)}>
      <WorkflowIcon />
      <T>Show swimlane card</T>
    </Button>
  );
}

function setSwimlaneHidden(key: string, hide: boolean) {
  appAtomRegistry.update(hiddenAgentSwimlanesAtom, (hidden) =>
    withAgentSwimlaneHidden(hidden, key, hide),
  );
}

function LiveAgentSwimlaneCard({ threadRef, onOpenThread }: AgentSwimlaneCardProps) {
  const messages = useMessages();
  const { environmentId } = threadRef;
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const shell = useQuietThreadShell(threadRef);
  const shells = useDescendantSubagentShells(threadRef);
  const childShellsComplete = useSubagentChildShellsComplete(threadRef);
  const reopenedRemoteTaskIds = useReopenedRemoteTasks(threadRef);
  const hiddenKeys = useHiddenThreadKeys();
  const childInputs = useChildThreadInputs(threadRef);
  const providers = useEnvironmentProvidersIgnoringCheckedAt().get(environmentId);

  const swimlane = deriveThreadAgentSwimlane({
    threadRef,
    title: shell?.title ?? projection?.thread.title ?? "",
    projection,
    shells,
    childShellsComplete,
    reopenedRemoteTaskIds,
    isThreadHidden: (id) => hiddenKeys.has(threadKey({ environmentId, threadId: id })),
    childInputs,
    providers,
    resolve: messages,
  });
  if (swimlane === null) return null;
  return (
    <SwimlaneCard
      threadRef={threadRef}
      swimlane={swimlane}
      parentThread={projection?.thread}
      providers={providers}
      onOpenThread={onOpenThread}
    />
  );
}

function SwimlaneCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly swimlane: AgentSwimlane;
  readonly parentThread: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath"> | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { swimlane, threadRef } = props;
  const { environmentId } = threadRef;
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const percent = Math.round(swimlane.progress * 100);
  const gradient = agentSwimlaneProgressGradient(swimlane.outcome === "completed");
  const runtime = (
    <span className="inline-flex items-center gap-1.5">
      <ClockIcon aria-hidden className="size-3.5 text-(--swimlane-blue)" />
      <span
        ref={tickTextContent(
          (nowMs) =>
            formatAgentSwimlaneRuntime(
              agentSwimlaneElapsedMs(swimlane, toServerClock(environmentId, nowMs)),
              messages,
            ),
          swimlane.running,
        )}
        className="tabular-nums"
      />
    </span>
  );

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        data-testid="agent-swimlane-card"
        role="region"
        aria-label={gt`Agent swimlanes`}
        density="spacious"
        className="px-4"
        style={CARD_STYLE}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !open || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          toggleRef.current?.focus();
        }}
      >
        <div className="relative">
          <button
            ref={toggleRef}
            type="button"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            aria-label={
              open
                ? gt`Hide swimlanes for ${{ title: swimlane.title }}`
                : gt`Show swimlanes for ${{ title: swimlane.title }}`
            }
            onClick={() => setOpen(!open)}
            className="absolute -inset-x-2 -inset-y-1 cursor-pointer rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
          />
          <div className="pointer-events-none relative">
            <div className="flex h-6.5 items-center gap-3">
              <HexagonMark />
              <span
                dir={textDirection(swimlane.title)}
                className="-ms-0.5 min-w-0 flex-1 truncate text-sm font-medium tracking-tight text-foreground"
              >
                {swimlane.title}
              </span>
              <span
                role="progressbar"
                aria-label={gt`Steps finished`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="h-[4.5px] w-18 shrink-0 overflow-hidden rounded-full bg-foreground/11"
              >
                <span
                  className="block h-full origin-left rounded-full transition-[clip-path] duration-500 motion-reduce:transition-none"
                  style={{
                    backgroundImage: `linear-gradient(90deg, ${gradient.colors
                      .map((color, index) => `${color} ${gradient.locations[index]! * 100}%`)
                      .join(", ")})`,
                    clipPath: `inset(0 ${100 - percent}% 0 0 round 99px)`,
                  }}
                />
              </span>
              <span className="min-w-8 shrink-0 text-right text-(length:--swimlane-text) tabular-nums text-muted-foreground">
                {percent}%
              </span>
              <span className="pointer-events-auto -mx-1.5 shrink-0">
                <SwimlaneMenu
                  threadRef={threadRef}
                  swimlane={swimlane}
                  open={open}
                  onToggle={() => setOpen(!open)}
                />
              </span>
            </div>
            {open ? null : (
              <div className="mt-2.5 flex items-center gap-2 ps-1.5">
                <ActiveAgents swimlane={swimlane} />
                <span className="ms-auto shrink-0 text-(length:--swimlane-text-small) text-muted-foreground">
                  {runtime}
                </span>
                <Roster swimlane={swimlane} />
              </div>
            )}
          </div>
        </div>
        {open ? (
          <div
            id={panelId}
            className="grid grid-rows-[1fr] opacity-100 transition-[grid-template-rows,opacity] duration-200 ease-out starting:grid-rows-[0fr] starting:opacity-0 motion-reduce:transition-none"
          >
            <div className="min-h-0 overflow-hidden">
              <SwimlaneTimeline
                key={swimlane.runStartMs}
                environmentId={environmentId}
                swimlane={swimlane}
                renderBar={(bar) => (
                  <SwimlaneBar
                    key={bar.step.id}
                    bar={bar}
                    environmentId={environmentId}
                    parentThread={props.parentThread}
                    providers={props.providers}
                    onOpenThread={props.onOpenThread}
                  />
                )}
              />
              <dl className="mt-3 grid grid-cols-2 gap-x-4.5 gap-y-2 @max-md:grid-cols-[auto_auto] @max-md:justify-between @max-md:gap-x-3 text-(length:--swimlane-text) @md:pe-8">
                <Fact label={<T>Effort</T>}>
                  <EffortBars level={swimlane.effort.level} />
                  {swimlane.effort.label ?? gt({ context: "reasoning effort not set" })`Default`}
                </Fact>
                <Fact label={<T>Handoffs</T>}>
                  <ArrowLeftRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
                  {swimlane.doneHandoffs}/{swimlane.totalHandoffs}
                </Fact>
                <Fact label={<T>Runtime</T>}>{runtime}</Fact>
                <Fact label={<T>Steps</T>}>
                  <ListChecksIcon aria-hidden className="size-3.5 text-muted-foreground" />
                  {swimlane.doneSteps}/{swimlane.totalSteps}
                </Fact>
              </dl>
            </div>
          </div>
        ) : null}
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function Fact(props: { readonly label: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center">
      <dt className="w-17 shrink-0 @max-md:w-15 text-(length:--swimlane-text-small) text-muted-foreground">
        {props.label}
      </dt>
      <dd className="flex min-w-0 items-center gap-1.5 truncate font-medium tabular-nums text-foreground [&>svg]:shrink-0">
        {props.children}
      </dd>
    </div>
  );
}

function HexagonMark() {
  return (
    <span className="flex size-6.5 shrink-0 items-center justify-center rounded-(--swimlane-radius) bg-(--swimlane-hexagon)/16 text-(--swimlane-hexagon)">
      <svg aria-hidden viewBox="0 0 16 16" className="size-4">
        {/* Even-odd leaves the center open, so the tile shows through whatever its color. */}
        <path
          fill="currentColor"
          fillRule="evenodd"
          d="M8 1.5 13.8 4.85v6.3L8 14.5 2.2 11.15v-6.3L8 1.5Zm0 4.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"
        />
      </svg>
    </span>
  );
}

/** Sets `--lane` and `--lane-text` for the theme in use, for everything drawn in a lane's color. */
const LANE_CLASS =
  "[--lane:var(--lane-light)] [--lane-text:var(--lane-text-light)] dark:[--lane:var(--lane-dark)] dark:[--lane-text:var(--lane-text-dark)]";

function laneStyle(lane: number): CSSProperties {
  const color = agentSwimlaneColor(lane);
  return {
    "--lane-light": color.light,
    "--lane-dark": color.dark,
    "--lane-text-light": color.lightText,
    "--lane-text-dark": color.darkText,
  } as CSSProperties;
}

function AgentMark({ lane, className }: { readonly lane: number; readonly className?: string }) {
  const { dot, dots } = agentSwimlaneMark(lane);
  return (
    <svg
      aria-hidden
      viewBox={`0 0 ${AGENT_SWIMLANE_MARK_SIZE} ${AGENT_SWIMLANE_MARK_SIZE}`}
      className={cn(LANE_CLASS, "size-3.5 shrink-0 fill-(--lane)", className)}
      style={laneStyle(lane)}
    >
      {dots.map(({ x, y }) => (
        <rect key={`${x}:${y}`} x={x} y={y} width={dot} height={dot} rx={0.6} />
      ))}
    </svg>
  );
}

function ActiveAgents({ swimlane }: { readonly swimlane: AgentSwimlane }) {
  const messages = useMessages();
  const label = agentSwimlaneActivityLabel(swimlane, messages);
  const lane = swimlane.agents.find((agent) => agent.active)?.lane ?? 0;
  return (
    <>
      <AgentMark lane={lane} />
      <span
        ref={swimlane.running ? observeVisibleAnimation : undefined}
        dir="auto"
        className={cn(
          "relative min-w-0 overflow-hidden text-(length:--swimlane-text) whitespace-nowrap",
          swimlane.outcome === "failed" ? "text-destructive" : "text-muted-foreground",
        )}
      >
        <span className="block truncate">{label}</span>
        {swimlane.running ? (
          <ActivityShimmerOverlay className="truncate">{label}</ActivityShimmerOverlay>
        ) : null}
      </span>
    </>
  );
}

function Roster({ swimlane }: { readonly swimlane: AgentSwimlane }) {
  const gt = useGT();
  const attention = new Set(
    swimlane.steps.flatMap((step) => (step.attention === null ? [] : [step.lane])),
  );
  // The pill holds six marks; the rest are a count, so many agents never push the name out.
  const shown = swimlane.agents.slice(0, swimlane.agents.length > 6 ? 5 : 6);
  const rest = swimlane.agents.length - shown.length;
  return (
    <span
      role="img"
      aria-label={
        attention.size > 0
          ? gt`${{ count: swimlane.agents.length }} agents, waiting for you`
          : gt`${{ count: swimlane.agents.length }} agents`
      }
      className="flex shrink-0 items-center gap-0.5 rounded-full border border-foreground/10 p-0.5"
    >
      {shown.map((agent) => (
        <span
          key={agent.id}
          className={cn(
            LANE_CLASS,
            "relative flex size-5.5 items-center justify-center rounded-full @max-md:not-first:-ms-2",
            agent.active ? "bg-(--lane)/16" : "opacity-42",
          )}
          style={laneStyle(agent.lane)}
        >
          <AgentMark lane={agent.lane} className="size-3" />
          {attention.has(agent.lane) ? (
            <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-warning" />
          ) : null}
        </span>
      ))}
      {rest > 0 ? (
        <span className="px-1 text-2xs text-muted-foreground tabular-nums">+{rest}</span>
      ) : null}
    </span>
  );
}

function EffortBars({ level }: { readonly level: AgentSwimlaneEffortLevel | null }) {
  const filled = level ?? 2;
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="size-4 shrink-0">
      {[4, 6.5, 9, 11.5].map((height, index) => (
        <rect
          key={height}
          x={2 + index * 3.4}
          y={14 - height}
          width={2.2}
          height={height}
          rx={0.8}
          className={index < filled ? undefined : "fill-foreground/18"}
          fill={index < filled ? AGENT_SWIMLANE_EFFORT_COLORS[level ?? 2] : undefined}
          opacity={index < filled && level === null ? 0.55 : undefined}
        />
      ))}
    </svg>
  );
}

function SwimlaneMenu(props: {
  readonly threadRef: ScopedThreadRef;
  readonly swimlane: AgentSwimlane;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const { swimlane, threadRef } = props;
  const { environmentId } = threadRef;
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canStopWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(environmentId),
  );
  const [stopping, setStopping] = useState(false);
  const targets = agentSwimlaneStopTargets(swimlane).filter((target) =>
    target.kind === "workflow" ? canStopWorkflow : canOperate,
  );
  const stopAll = async () => {
    setStopping(true);
    const results = await Promise.all(
      targets.map((target) =>
        target.kind === "workflow"
          ? stopWorkflow({ environmentId, input: target.input })
          : interruptTurn({ environmentId, input: target.input }),
      ),
    );
    setStopping(false);
    if (results.some((result) => result._tag === "Failure")) {
      toastManager.add({ type: "error", title: gt`Could not stop every subagent` });
    }
  };
  const copy = () => {
    void writeTextToClipboard(agentSwimlaneTimelineText(swimlane)).then(
      () => toastManager.add({ type: "success", title: gt`Timeline copied` }),
      () => toastManager.add({ type: "error", title: gt`Could not copy the timeline` }),
    );
  };
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-xs" variant="ghost" aria-label={gt`Swimlane actions`} />}
      >
        <MoreHorizontalIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={props.onToggle}>
          <WorkflowIcon />
          {props.open ? <T>Hide swimlanes</T> : <T>Show swimlanes</T>}
        </MenuItem>
        <MenuItem onClick={() => useRightPanelStore.getState().open(threadRef, "subagents")}>
          <ListTreeIcon />
          <T>Open Agents overview</T>
        </MenuItem>
        <MenuItem onClick={copy}>
          <CopyIcon />
          <T>Copy timeline</T>
        </MenuItem>
        <MenuItem onClick={() => setSwimlaneHidden(threadKey(threadRef), true)}>
          <EyeOffIcon />
          <T>Hide card</T>
        </MenuItem>
        {targets.length > 0 ? (
          <>
            <MenuSeparator />
            <MenuItem variant="destructive" disabled={stopping} onClick={() => void stopAll()}>
              <SquareIcon />
              <T>Stop active subagents</T>
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

const { axisHeight, laneHeight, barHeight, gutterWidth, anchorRadius } = AGENT_SWIMLANE_GEOMETRY;

/** Ticks once per pixel the playhead travels, so a long run zoomed out hardly paints at all. */
function playheadClock(view: Window, pxPerSec: number): ClockStore<number> {
  const reduced = view.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const periodMs = reduced ? 1000 : Math.min(1000, Math.max(33, 1000 / pxPerSec));
  return {
    getSnapshot: () => Date.now(),
    subscribe: (listener) => {
      let frame = 0;
      let timer = 0;
      const wait = () => {
        timer = view.setTimeout(() => {
          frame = view.requestAnimationFrame(() => {
            listener();
            wait();
          });
        }, periodMs);
      };
      wait();
      return () => {
        view.clearTimeout(timer);
        view.cancelAnimationFrame(frame);
      };
    },
  };
}

/** Moves everything that follows the clock through the DOM. React only lays out what holds still. */
function runPlayhead(
  viewport: HTMLElement,
  input: {
    readonly swimlane: AgentSwimlane;
    readonly layout: AgentSwimlaneLayout;
    readonly viewportWidth: number;
    readonly environmentId: EnvironmentId;
    readonly follow: { current: boolean };
    readonly onScale: (scale: number) => void;
  },
): () => void {
  const { swimlane, layout, viewportWidth, follow } = input;
  const canvas = viewport.querySelector<HTMLElement>("[data-swimlane-canvas]")!;
  const playhead = viewport.querySelector<HTMLElement>("[data-swimlane-playhead]")!;
  const openBars = [...viewport.querySelectorAll<HTMLElement>("[data-swimlane-open-x]")].map(
    (element) => ({ element, x: Number(element.dataset.swimlaneOpenX) }),
  );
  let target = 0;
  const apply = () => {
    const elapsedMs = agentSwimlaneElapsedMs(
      swimlane,
      toServerClock(input.environmentId, Date.now()),
    );
    const head = agentSwimlanePlayhead(layout, {
      elapsedMs,
      viewportWidth,
      running: swimlane.running,
    });
    canvas.style.width = `${head.canvasWidth}px`;
    playhead.style.transform = `translateX(${head.x}px)`;
    for (const { element, x } of openBars) {
      element.style.width = `${agentSwimlaneOpenBarWidth(x, head.x)}px`;
      element.style.setProperty("--reached", `${Math.max(0, head.x - x)}px`);
    }
    target = head.scrollX;
    if (follow.current) viewport.scrollLeft = target;
    input.onScale(agentSwimlaneScale(elapsedMs));
  };
  const onScroll = () => {
    // Scrolling away stops the pan; coming back to the playhead picks it up again.
    follow.current = Math.abs(viewport.scrollLeft - target) < 24;
    viewport.toggleAttribute("data-panned", viewport.scrollLeft > 0);
  };
  apply();
  onScroll();
  viewport.addEventListener("scroll", onScroll, { passive: true });
  const view = viewport.ownerDocument.defaultView ?? window;
  const stop = swimlane.running
    ? visibleClock(playheadClock(view, layout.pxPerSec), view).subscribe(apply)
    : undefined;
  return () => {
    viewport.removeEventListener("scroll", onScroll);
    stop?.();
  };
}

function SwimlaneTimeline(props: {
  readonly environmentId: EnvironmentId;
  readonly swimlane: AgentSwimlane;
  readonly renderBar: (bar: AgentSwimlaneBar) => ReactNode;
}) {
  const gt = useGT();
  const { swimlane, environmentId } = props;
  const viewportRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [scale, setScale] = useState(0);
  const layout = layoutAgentSwimlane(swimlane, { viewportWidth, scale });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the viewport node's width while mounted
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (viewport === null) return;
    setViewportWidth(viewport.clientWidth);
    return observeResize(viewport, () => setViewportWidth(viewport.clientWidth));
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the playhead timer and scroll listener that write to the timeline's DOM nodes
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (viewport === null || viewportWidth === 0) return;
    return runPlayhead(viewport, {
      swimlane,
      layout,
      viewportWidth,
      environmentId,
      follow: followRef,
      onScale: setScale,
    });
  }, [swimlane, layout, viewportWidth, environmentId]);

  return (
    // Many agents scroll inside the card; it must not push the conversation off screen.
    <div className="mt-3 grid max-h-[min(20rem,40dvh)] grid-cols-[2rem_minmax(0,1fr)] overflow-y-auto [scrollbar-width:thin]">
      <div style={{ paddingTop: axisHeight }}>
        {swimlane.agents.map((agent) => (
          <div
            key={agent.id}
            className={cn("flex items-center ps-1", !agent.started && "opacity-34")}
            style={{ height: laneHeight, width: gutterWidth }}
          >
            <AgentMark lane={agent.lane} />
            <span className="sr-only">{agent.name}</span>
          </div>
        ))}
      </div>
      <div
        ref={viewportRef}
        role="group"
        aria-label={gt`Timeline`}
        className="overflow-x-auto overflow-y-hidden overscroll-x-contain mask-r-from-(--swimlane-fade-end) data-panned:mask-l-from-(--swimlane-fade-start) [scrollbar-width:none]"
        style={{ height: layout.height }}
      >
        <div data-swimlane-canvas="" className="relative h-full overflow-clip">
          {layout.ticks.map((tick) => (
            <span
              key={tick.x}
              aria-hidden
              className="absolute inset-y-0 border-s border-foreground/7 ps-1.5 text-2xs/3.5 text-muted-foreground/72 tabular-nums"
              style={{ left: tick.x }}
            >
              {tick.label}
            </span>
          ))}
          <svg aria-hidden className="absolute inset-0 size-full overflow-visible" fill="none">
            {layout.connectors.map((connector) => (
              <path
                key={connector.id}
                d={agentSwimlaneConnectorPath(connector.points)}
                strokeWidth={1.5}
                className={connector.reached ? "stroke-(--swimlane-blue)" : "stroke-foreground/18"}
              />
            ))}
          </svg>
          {layout.bars.map(props.renderBar)}
          <svg
            aria-hidden
            className="pointer-events-none absolute inset-0 size-full overflow-visible fill-(--chat-composer-attached-surface)"
          >
            {layout.connectors.map((connector) => (
              <circle
                key={connector.id}
                cx={connector.points[0]![0]}
                cy={connector.points[0]![1]}
                r={anchorRadius}
                strokeWidth={1.5}
                className={connector.reached ? "stroke-(--swimlane-blue)" : "stroke-foreground/30"}
              />
            ))}
          </svg>
          <span
            data-swimlane-playhead=""
            aria-hidden
            className="pointer-events-none absolute top-4 bottom-0 left-0 w-[1.5px] bg-(--swimlane-blue)/75 before:absolute before:-top-0.5 before:left-1/2 before:size-1.5 before:-translate-x-1/2 before:rounded-full before:bg-(--swimlane-blue)"
          />
        </div>
      </div>
    </div>
  );
}

function StepIcon({ step }: { readonly step: AgentSwimlaneStep }) {
  const className = "size-3.5 shrink-0";
  if (step.attention !== null) return <CircleAlertIcon aria-hidden className={className} />;
  if (step.row === null) {
    return step.id === "orchestrator:0" ? (
      <WaypointsIcon aria-hidden className={className} />
    ) : (
      <RotateCwIcon aria-hidden className={className} />
    );
  }
  switch (step.state) {
    case "done":
      return <CheckIcon aria-hidden className={className} />;
    case "failed":
      return <XIcon aria-hidden className={className} />;
    case "stopped":
      return <SquareIcon aria-hidden className={className} />;
    case "waiting":
      return <ClockIcon aria-hidden className={className} />;
    case "pending":
    case "running":
      return <BotIcon aria-hidden className={className} />;
  }
}

function SwimlaneBar(props: {
  readonly bar: AgentSwimlaneBar;
  readonly environmentId: EnvironmentId;
  readonly parentThread: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath"> | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const { step, x, y, width } = props.bar;
  const { row, attention } = step;
  const open = step.endMs === null;
  const failed = step.state === "failed";
  const label =
    attention === "approval"
      ? gt`${{ agent: step.label }}: needs approval`
      : attention === "user_input"
        ? gt`${{ agent: step.label }}: needs input`
        : step.label;
  const content = (
    <span className="sticky left-0 inline-flex h-full max-w-full items-center gap-1.5 px-2.25 text-(length:--swimlane-text-small) font-medium">
      <StepIcon step={step} />
      <span dir="auto" className="truncate">
        {step.label}
      </span>
    </span>
  );
  const body = (
    <>
      <span className="absolute inset-0 overflow-clip rounded-(--swimlane-radius) border border-foreground/8 bg-foreground/5 text-start text-muted-foreground/85">
        {content}
      </span>
      {step.state === "pending" ? null : (
        <>
          {/* The same bar in the lane's color, cut off at the playhead. */}
          <span
            aria-hidden
            className={cn(
              "absolute inset-0 overflow-clip rounded-(--swimlane-radius) border border-(--lane)/36 bg-(--chat-composer-attached-surface) bg-linear-to-r from-(--lane)/10 to-(--lane)/23 text-start text-(--lane-text) [clip-path:inset(0_calc(100%-var(--reached))_0_0)] dark:from-(--lane)/15 dark:to-(--lane)/32",
              failed && "text-destructive",
            )}
          >
            {content}
          </span>
          {open ? (
            <span
              aria-hidden
              className="absolute inset-y-0.5 left-[calc(var(--reached)-2px)] w-0.5 rounded-full bg-(--lane)"
            />
          ) : null}
        </>
      )}
      {attention === null ? null : (
        <span
          aria-hidden
          className="absolute -inset-px rounded-lg border-2 border-warning bg-warning/12"
        />
      )}
    </>
  );
  const className = cn(
    LANE_CLASS,
    "absolute block rounded-(--swimlane-radius) outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
  );
  const style = {
    ...laneStyle(step.lane),
    left: x,
    top: y,
    height: barHeight,
    // An open bar is sized by the playhead, before paint and on every tick after.
    ...(open && step.state !== "pending" ? {} : { width, "--reached": "100%" }),
  } as CSSProperties;
  const openX = open && step.state !== "pending" ? { "data-swimlane-open-x": x } : {};

  if (row === null) {
    return (
      <span className={className} style={style} {...openX}>
        {body}
      </span>
    );
  }

  const remote = row.subagent?.remoteChild;
  const childRef =
    remote !== undefined
      ? scopeThreadRef(remote.environmentId, remote.threadId)
      : row.childThreadId === null
        ? null
        : scopeThreadRef(props.environmentId, row.childThreadId);
  const handlers =
    childRef === null
      ? {}
      : trigger((intent) => props.onOpenThread(childRef.threadId, childRef.environmentId, intent));
  const selection = row.subagent?.modelSelection ?? row.childShell?.modelSelection;
  const providerInstanceId =
    row.subagent?.providerInstanceId ?? selection?.instanceId ?? row.childShell?.providerInstanceId;
  const provider = props.providers?.find((entry) => entry.instanceId === providerInstanceId);
  return (
    <Tooltip>
      <TooltipTrigger
        delay={300}
        render={
          <button
            type="button"
            aria-label={label}
            aria-disabled={childRef === null}
            className={cn(className, childRef !== null && "cursor-pointer")}
            style={style}
            {...openX}
            {...handlers}
          />
        }
      >
        {body}
      </TooltipTrigger>
      {providerInstanceId === undefined ? null : (
        <ThreadHoverCardPopup side="top">
          <SubagentTooltipContent
            title={label}
            model={row.subagent?.model ?? null}
            providerInstanceId={providerInstanceId}
            origin={row.subagent?.origin ?? "app_owned"}
            modelSelection={selection}
            provider={provider}
            providers={props.providers}
            driver={row.subagent?.driver}
            elapsed={<AgentElapsed agent={toSubagentElapsedInput(row)} />}
            parentThread={props.parentThread}
            childThread={row.childShell ?? undefined}
            status={step.state === "waiting" ? "waiting" : row.status}
            result={row.subagent?.result}
            progress={row.subagent?.progress}
          />
        </ThreadHoverCardPopup>
      )}
    </Tooltip>
  );
}
