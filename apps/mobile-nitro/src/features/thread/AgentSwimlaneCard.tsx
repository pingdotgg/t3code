import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  AGENT_SWIMLANE_EFFORT_COLORS,
  AGENT_SWIMLANE_GEOMETRY,
  AGENT_SWIMLANE_MARK_SIZE,
  agentSwimlaneActivityLabel,
  agentSwimlaneColor,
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
  layoutAgentSwimlane,
  type AgentSwimlane,
  type AgentSwimlaneBar,
  type AgentSwimlaneConnector,
  type AgentSwimlaneEffortLevel,
  type AgentSwimlaneStep,
} from "@t3tools/client-runtime/state/agent-swimlane";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { subagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
} from "nitro-ui-renderer";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { DetailRoutes } from "../../routes.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
  threadFamilies,
} from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Shimmer } from "../../ui/Shimmer.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { confirmAction, copyText, showAlert } from "../../ui/uikit.ts";
import { useThreadContentInsets } from "./embedWidth.ts";
import { setSwimlaneHidden, useSwimlaneSetting } from "./agentSwimlaneVisibility.tsx";
import { useLinkedThreadReach } from "./ThreadAgentsScreen.tsx";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";

const { axisHeight, laneHeight, barHeight, gutterWidth, cornerRadius, anchorRadius } =
  AGENT_SWIMLANE_GEOMETRY;
const BLUE = "#2f8cff";
const PROGRESS_WIDTH = 72;
const CARD_MARGIN = 12;
const CARD_PADDING = 12;
const STROKE = 1.5;
/** Five lanes. More scroll inside the card, so it never pushes the conversation off screen. */
const TIMELINE_MAX_HEIGHT = axisHeight + laneHeight * 5 + 8;
const LEFT_TO_RIGHT = { start: { x: 0, y: 0.5 }, end: { x: 1, y: 0.5 } } as const;
const ROW = { flexDirection: "row", alignItems: "center" } as const;
const FILL = { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 } as const;

interface AgentSwimlaneCardProps {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenAgents: (() => void) | undefined;
}

/** Lines and tracks that have to show on every theme's card, unlike `subtle` and `borderSubtle`. */
const mutedColor = (theme: Theme) => (theme.appearance === "dark" ? "#ffffff2e" : "#0000002e");
const laneColor = (theme: Theme, lane: number) => agentSwimlaneColor(lane)[theme.appearance];

/** apps/mobile's AgentSwimlaneCard. */
export function AgentSwimlaneCard(props: AgentSwimlaneCardProps) {
  const { enabled, hidden } = useSwimlaneSetting(props.threadRef);
  return enabled && !hidden ? (
    <LiveAgentSwimlaneCard key={threadKey(props.threadRef)} {...props} />
  ) : null;
}

function LiveAgentSwimlaneCard({ threadRef, onOpenAgents }: AgentSwimlaneCardProps) {
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const projection =
    useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef))?.projection ?? null;
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const shells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  // The thread screen's `useThreadHasSubagents` keeps the family loaded.
  const childShellsComplete = useAtomValue(
    threadFamilies.familyAtom(environmentId, threadId),
    (result) => threadFamilyRead(result) === "settled",
  );
  const childInputs = useAtomValue(environmentThreadShells.childThreadInputsAtom(threadRef));
  const providers = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.providers;
  const title = shell?.title ?? projection?.thread.title ?? "";

  const swimlane = useMemo(
    () =>
      deriveThreadAgentSwimlane({
        threadRef,
        title,
        projection,
        shells,
        childShellsComplete,
        childInputs,
        providers,
        resolve: m,
      }),
    [childInputs, childShellsComplete, m, projection, providers, shells, threadRef, title],
  );
  if (swimlane === null) return null;
  return <SwimlaneCard threadRef={threadRef} swimlane={swimlane} onOpenAgents={onOpenAgents} />;
}

function SwimlaneCard({
  threadRef,
  swimlane,
  onOpenAgents,
}: AgentSwimlaneCardProps & { readonly swimlane: AgentSwimlane }) {
  const theme = useTheme();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const toggle = () => setOpen(!open);
  const percent = Math.round(swimlane.progress * 100);
  const gradient = agentSwimlaneProgressGradient(swimlane.outcome === "completed");
  const runtime = <Runtime environmentId={threadRef.environmentId} swimlane={swimlane} />;

  return (
    <View layout={{ paddingLeft: CARD_MARGIN, paddingRight: CARD_MARGIN, paddingBottom: 8 }}>
      <View
        layout={{
          paddingLeft: CARD_PADDING,
          paddingRight: CARD_PADDING,
          paddingTop: 10,
          paddingBottom: 10,
          borderWidth: 1,
        }}
        style={{ background: theme.screen, borderColor: theme.borderSubtle, cornerRadius: 12 }}
      >
        <View layout={{ ...ROW, gap: 8 }}>
          <Pressable onPress={toggle} layout={{ ...ROW, flex: 1, gap: 10 }}>
            <HexagonMark />
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.foreground}
              layout={{ flex: 1, minWidth: 0 }}
            >
              {swimlane.title}
            </Text>
            <View
              layout={{ width: PROGRESS_WIDTH, height: 4.5, overflow: "hidden" }}
              style={{ background: mutedColor(theme), cornerRadius: 2.25 }}
            >
              <View
                layout={{
                  width: (PROGRESS_WIDTH * percent) / 100,
                  height: 4.5,
                  overflow: "hidden",
                }}
                style={{ cornerRadius: 2.25 }}
              >
                <View
                  layout={{ width: PROGRESS_WIDTH, height: 4.5 }}
                  style={{ background: { type: "linear-gradient", ...gradient, ...LEFT_TO_RIGHT } }}
                />
              </View>
            </View>
            <Text
              fontSize={12}
              color={theme.muted}
              textAlign="end"
              layout={{ minWidth: 32, flexShrink: 0 }}
            >
              {`${percent}%`}
            </Text>
          </Pressable>
          <SwimlaneMenu
            threadRef={threadRef}
            swimlane={swimlane}
            open={open}
            onToggle={toggle}
            onOpenAgents={onOpenAgents}
          />
        </View>
        {open ? (
          <>
            <SwimlaneTimeline key={swimlane.runStartMs} threadRef={threadRef} swimlane={swimlane} />
            <View layout={{ gap: 8, paddingTop: 12 }}>
              <View layout={{ flexDirection: "row", gap: 16 }}>
                <Fact label={m(msg("Effort"))}>
                  <EffortBars level={swimlane.effort.level} />
                  <FactText>
                    {swimlane.effort.label ??
                      m(msg({ context: "reasoning effort not set" })`Default`)}
                  </FactText>
                </Fact>
                <Fact label={m(msg("Handoffs"))}>
                  <Icon name="arrow.left.arrow.right" size={13} color={theme.iconMuted} />
                  <FactText>{`${swimlane.doneHandoffs}/${swimlane.totalHandoffs}`}</FactText>
                </Fact>
              </View>
              <View layout={{ flexDirection: "row", gap: 16 }}>
                <Fact label={m(msg("Runtime"))}>{runtime}</Fact>
                <Fact label={m(msg("Steps"))}>
                  <Icon name="checklist" size={14} color={theme.iconMuted} />
                  <FactText>{`${swimlane.doneSteps}/${swimlane.totalSteps}`}</FactText>
                </Fact>
              </View>
            </View>
          </>
        ) : (
          <Pressable onPress={toggle} layout={{ ...ROW, gap: 8, paddingTop: 8, paddingLeft: 6 }}>
            <ActiveAgents swimlane={swimlane} />
            {runtime}
            <Roster swimlane={swimlane} />
          </Pressable>
        )}
      </View>
    </View>
  );
}

function Fact(props: { readonly label: string; readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={{ ...ROW, flex: 1, minWidth: 0 }}>
      <Text fontSize={12} color={theme.muted} layout={{ width: 72 }}>
        {props.label}
      </Text>
      <View layout={{ ...ROW, flex: 1, minWidth: 0, gap: 6 }}>{props.children}</View>
    </View>
  );
}

function FactText(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={12}
      fontWeight="medium"
      color={theme.foreground}
      layout={{ flexShrink: 1, minWidth: 0 }}
    >
      {props.children}
    </Text>
  );
}

function useSwimlaneElapsed(environmentId: EnvironmentId, swimlane: AgentSwimlane) {
  const nowMs = useSecondClock(swimlane.running);
  return agentSwimlaneElapsedMs(swimlane, toServerClock(environmentId, nowMs));
}

function Runtime(props: {
  readonly environmentId: EnvironmentId;
  readonly swimlane: AgentSwimlane;
}) {
  const theme = useTheme();
  const m = useMessages();
  const elapsedMs = useSwimlaneElapsed(props.environmentId, props.swimlane);
  return (
    <View layout={{ ...ROW, gap: 6, flexShrink: 0 }}>
      <Icon name="clock" size={13} color={BLUE} />
      <Text fontSize={12} color={theme.muted}>
        {formatAgentSwimlaneRuntime(elapsedMs, m)}
      </Text>
    </View>
  );
}

function HexagonMark() {
  const color = useTheme().appearance === "dark" ? "#5c94ff" : "#2f6fff";
  return (
    <View
      layout={{ width: 26, height: 26, alignItems: "center", justifyContent: "center" }}
      style={{ background: `${color}29`, cornerRadius }}
    >
      <Icon name="agent.hexagon" size={16} color={color} />
    </View>
  );
}

function AgentMark({ lane, size = 14 }: { readonly lane: number; readonly size?: number }) {
  const color = laneColor(useTheme(), lane);
  const { dot, dots } = agentSwimlaneMark(lane);
  const scale = size / AGENT_SWIMLANE_MARK_SIZE;
  return (
    <View layout={{ width: size, height: size, flexShrink: 0 }}>
      {dots.map(({ x, y }) => (
        <View
          key={`${x}:${y}`}
          layout={{
            position: "absolute",
            left: x * scale,
            top: y * scale,
            width: dot * scale,
            height: dot * scale,
          }}
          style={{ background: color, cornerRadius: 0.6 * scale }}
        />
      ))}
    </View>
  );
}

function ActiveAgents({ swimlane }: { readonly swimlane: AgentSwimlane }) {
  const theme = useTheme();
  const m = useMessages();
  const label = agentSwimlaneActivityLabel(swimlane, m);
  const copy = (color: string) => (
    <Text fontSize={12} color={color} layout={{ flexShrink: 1, minWidth: 0 }}>
      {label}
    </Text>
  );
  return (
    <>
      <AgentMark lane={swimlane.agents.find((agent) => agent.active)?.lane ?? 0} />
      <View layout={{ flex: 1, minWidth: 0, flexDirection: "row" }}>
        <Shimmer
          active={swimlane.running}
          base={copy(swimlane.outcome === "failed" ? theme.danger : theme.muted)}
          highlight={copy(theme.foreground)}
        />
      </View>
    </>
  );
}

function Roster({ swimlane }: { readonly swimlane: AgentSwimlane }) {
  const theme = useTheme();
  const attention = new Set(
    swimlane.steps.flatMap((step) => (step.attention === null ? [] : [step.lane])),
  );
  // A phone fits five marks beside the name; the rest are a count.
  const shown = swimlane.agents.slice(0, swimlane.agents.length > 5 ? 4 : 5);
  const rest = swimlane.agents.length - shown.length;
  return (
    <View
      layout={{ ...ROW, gap: 2, padding: 2, borderWidth: 1, flexShrink: 0 }}
      style={{ borderColor: theme.border, cornerRadius: 14 }}
    >
      {shown.map((agent) => (
        <View
          key={agent.id}
          layout={{ width: 22, height: 22, alignItems: "center", justifyContent: "center" }}
          style={
            agent.active
              ? { background: `${laneColor(theme, agent.lane)}29`, cornerRadius: 11 }
              : { opacity: 0.42 }
          }
        >
          <AgentMark lane={agent.lane} size={12} />
          {attention.has(agent.lane) ? (
            <View
              layout={{ position: "absolute", top: -1, right: -1, width: 8, height: 8 }}
              style={{ background: theme.warningForeground, cornerRadius: 4 }}
            />
          ) : null}
        </View>
      ))}
      {rest > 0 ? (
        <Text fontSize={11} color={theme.muted} layout={{ paddingLeft: 4, paddingRight: 4 }}>
          {`+${rest}`}
        </Text>
      ) : null}
    </View>
  );
}

function EffortBars({ level }: { readonly level: AgentSwimlaneEffortLevel | null }) {
  const muted = mutedColor(useTheme());
  const filled = level ?? 2;
  return (
    <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 1.2, height: 14 }}>
      {[4, 6.5, 9, 11.5].map((height, index) => (
        <View
          key={height}
          layout={{ width: 2.2, height }}
          style={{
            background: index < filled ? AGENT_SWIMLANE_EFFORT_COLORS[level ?? 2] : muted,
            opacity: index < filled && level === null ? 0.55 : 1,
            cornerRadius: 0.8,
          }}
        />
      ))}
    </View>
  );
}

function SwimlaneMenu(
  props: AgentSwimlaneCardProps & {
    readonly swimlane: AgentSwimlane;
    readonly open: boolean;
    readonly onToggle: () => void;
  },
) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { swimlane, threadRef } = props;
  const { environmentId } = threadRef;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canStopWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(environmentId),
  );
  const [stopping, setStopping] = useState(false);
  const targets = agentSwimlaneStopTargets(swimlane).filter((target) =>
    target.kind === "workflow" ? canStopWorkflow : canOperate,
  );
  const stopAll = async () => {
    const confirmed = await confirmAction({
      title: m(msg("Stop active subagents?")),
      message: m(msg("Every subagent still working in this thread stops.")),
      actionTitle: m(msg({ context: "verb, confirm button" })`Stop`),
      destructive: true,
    });
    if (!confirmed) return;
    setStopping(true);
    const results = await Promise.all(
      targets.map((target) =>
        target.kind === "workflow"
          ? runAtomCommand(appAtomRegistry, orchestrationEnvironment.stopWorkflow, {
              environmentId,
              input: target.input,
            })
          : runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, {
              environmentId,
              input: target.input,
            }),
      ),
    );
    setStopping(false);
    if (results.some((result) => result._tag === "Failure")) {
      void showAlert(m(msg("Could not stop every subagent")), "");
    }
  };
  const actions: Record<string, () => void> = {
    toggle: props.onToggle,
    agents: () =>
      props.onOpenAgents === undefined
        ? navigation.push("ThreadAgents", threadRef)
        : props.onOpenAgents(),
    copy: () => copyText(agentSwimlaneTimelineText(swimlane)),
    hide: () => setSwimlaneHidden(threadRef, true),
    stop: () => void stopAll(),
  };
  const item = (id: string, title: string, systemImage: string): MenuItem => ({
    id,
    title,
    systemImage,
    group: "",
    on: false,
  });
  return (
    <View layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}>
      <Icon name="ellipsis" size={18} color={theme.iconMuted} />
      <MenuOverlay
        accessibilityTitle={m(msg("Swimlane actions"))}
        items={[
          props.open
            ? item("toggle", m(msg("Hide swimlanes")), "chevron.down")
            : item("toggle", m(msg("Show swimlanes")), "chevron.up"),
          item("agents", m(msg("Open Agents overview")), "person.2"),
          item("copy", m(msg("Copy timeline")), "doc.on.doc"),
          item("hide", m(msg("Hide card")), "eye.slash"),
          ...(targets.length > 0
            ? [
                {
                  ...item("stop", m(msg("Stop active subagents")), "stop.fill"),
                  destructive: true,
                  disabled: stopping,
                },
              ]
            : []),
        ]}
        onSelect={(id) => actions[id]?.()}
      />
    </View>
  );
}

/** A horizontal pan. The renderer's ScrollView has no way to follow the playhead from JS. */
function useTimelinePan(input: { readonly offset: number; readonly onPan: (x: number) => void }) {
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });
  return useMemo(() => {
    let start = 0;
    const pan = new PanGestureRecognizer();
    pan.maximumNumberOfTouches = 1;
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      const { x, y } = recognizer.velocity(view);
      return Math.abs(x) > Math.abs(y);
    };
    pan.onPan = (recognizer, view) => {
      if (recognizer.state === GestureRecognizerState.Began) start = latest.current.offset;
      if (
        recognizer.state === GestureRecognizerState.Changed ||
        recognizer.state === GestureRecognizerState.Ended
      ) {
        latest.current.onPan(start - recognizer.translation(view).x);
      }
    };
    return [pan];
  }, []);
}

/**
 * ponytail: the timeline renders once a second while it is open and on screen. Animate the
 * playhead and the open bars natively if a second's step ever looks too coarse.
 */
function SwimlaneTimeline(props: {
  readonly threadRef: ScopedThreadRef;
  readonly swimlane: AgentSwimlane;
}) {
  const theme = useTheme();
  const { swimlane, threadRef } = props;
  const { contentWidth } = useThreadContentInsets();
  const viewportWidth = Math.max(
    0,
    contentWidth - 2 * (CARD_MARGIN + CARD_PADDING + 1) - gutterWidth,
  );
  // Null follows the playhead.
  const [panX, setPanX] = useState<number | null>(null);
  const openChild = useOpenSwimlaneChild(threadRef, swimlane);
  const elapsedMs = useSwimlaneElapsed(threadRef.environmentId, swimlane);
  const scale = agentSwimlaneScale(elapsedMs);
  const layout = useMemo(
    () => layoutAgentSwimlane(swimlane, { viewportWidth, scale }),
    [scale, swimlane, viewportWidth],
  );
  const head = agentSwimlanePlayhead(layout, {
    elapsedMs,
    viewportWidth,
    running: swimlane.running,
  });
  const maxOffset = head.canvasWidth - viewportWidth;
  const offset = Math.min(panX ?? head.scrollX, maxOffset);
  const gestureRecognizers = useTimelinePan({
    offset,
    // Panning away stops following; coming back to the playhead picks it up again.
    onPan: (x) =>
      setPanX(Math.abs(x - head.scrollX) < 12 ? null : Math.max(0, Math.min(x, maxOffset))),
  });
  const muted = mutedColor(theme);

  const timeline = (
    <View layout={{ flexDirection: "row", height: layout.height }}>
      <View layout={{ width: gutterWidth, paddingTop: axisHeight }}>
        {swimlane.agents.map((agent) => (
          <View
            key={agent.id}
            layout={{ height: laneHeight, justifyContent: "center", paddingLeft: 4 }}
            style={{ opacity: agent.started ? 1 : 0.34 }}
          >
            <AgentMark lane={agent.lane} />
          </View>
        ))}
      </View>
      <View
        gestureRecognizers={gestureRecognizers}
        layout={{ flex: 1, height: layout.height, overflow: "hidden" }}
      >
        <View
          layout={{
            position: "absolute",
            left: 0,
            top: 0,
            width: head.canvasWidth,
            height: layout.height,
          }}
          style={{ translateX: -offset }}
        >
          {layout.ticks
            .filter((tick) => tick.x < head.canvasWidth)
            .map((tick) => (
              <View key={tick.x} layout={{ position: "absolute", left: tick.x, top: 0, bottom: 0 }}>
                <View
                  layout={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 1 }}
                  style={{ background: theme.borderSubtle }}
                />
                <Text fontSize={11} color={theme.tertiary} layout={{ paddingLeft: 7 }}>
                  {tick.label}
                </Text>
              </View>
            ))}
          {layout.connectors.map((connector) => (
            <Connector
              key={connector.id}
              points={connector.points}
              color={connector.reached ? BLUE : muted}
            />
          ))}
          {layout.bars.map((bar) => (
            <SwimlaneBar
              key={bar.step.id}
              bar={bar}
              playheadX={head.x}
              onPress={openChild(bar.step)}
            />
          ))}
          {layout.connectors.map((connector) => (
            <View
              key={connector.id}
              isUserInteractionEnabled={false}
              layout={{
                position: "absolute",
                left: connector.points[0]![0] - anchorRadius - STROKE / 2,
                top: connector.points[0]![1] - anchorRadius - STROKE / 2,
                width: anchorRadius * 2 + STROKE,
                height: anchorRadius * 2 + STROKE,
                borderWidth: STROKE,
              }}
              style={{
                background: theme.screen,
                borderColor: connector.reached ? BLUE : muted,
                cornerRadius: anchorRadius + STROKE / 2,
              }}
            />
          ))}
          <View
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              left: head.x - 3,
              top: 14,
              bottom: 0,
              width: 6,
              alignItems: "center",
            }}
          >
            <View layout={{ width: 6, height: 6 }} style={{ background: BLUE, cornerRadius: 3 }} />
            <View layout={{ width: STROKE, flex: 1 }} style={{ background: `${BLUE}bf` }} />
          </View>
        </View>
        {offset > 0 ? <EdgeFade side="left" theme={theme} /> : null}
        <EdgeFade side="right" theme={theme} />
      </View>
    </View>
  );

  if (layout.height <= TIMELINE_MAX_HEIGHT) {
    return <View layout={{ paddingTop: 12 }}>{timeline}</View>;
  }
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ flex: undefined, height: TIMELINE_MAX_HEIGHT, marginTop: 12 }}
    >
      <ScrollViewContent>{timeline}</ScrollViewContent>
    </ScrollView>
  );
}

function EdgeFade({ side, theme }: { readonly side: "left" | "right"; readonly theme: Theme }) {
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", top: 0, bottom: 0, [side]: 0, width: 16 }}
      style={{
        background: {
          type: "linear-gradient",
          colors:
            side === "left" ? [theme.screen, theme.screenClear] : [theme.screenClear, theme.screen],
          ...LEFT_TO_RIGHT,
        },
      }}
    />
  );
}

/**
 * An orthogonal line with rounded corners, drawn with views: React Nitro has no runtime SVG. A
 * corner is one corner of a bordered box, cut out by a clipping parent as in `TreeRow`.
 */
function Connector(props: {
  readonly points: AgentSwimlaneConnector["points"];
  readonly color: string;
}) {
  const { points, color } = props;
  const half = STROKE / 2;
  const length = (index: number) => {
    const [fromX, fromY] = points[index]!;
    const [toX, toY] = points[index + 1]!;
    return Math.abs(toX - fromX) + Math.abs(toY - fromY);
  };
  const radiusAt = (index: number) =>
    index === 0 || index === points.length - 1
      ? 0
      : Math.min(cornerRadius, length(index - 1) / 2, length(index) / 2);
  return points.map(([x, y], index) => {
    const next = points[index + 1];
    if (next === undefined) return null;
    const horizontal = next[1] === y;
    const sign = Math.sign(horizontal ? next[0] - x : next[1] - y);
    const from = (horizontal ? x : y) + sign * radiusAt(index);
    const to = (horizontal ? next[0] : next[1]) - sign * radiusAt(index + 1);
    const start = Math.min(from, to);
    const extent = Math.abs(to - from);
    const radius = radiusAt(index);
    // The neighbor off this point's vertical, and the one off its horizontal, place the elbow.
    const previous = points[index - 1];
    const sideX = horizontal ? next[0] : (previous?.[0] ?? x);
    const sideY = horizontal ? (previous?.[1] ?? y) : next[1];
    const right = sideX > x;
    const down = sideY > y;
    return (
      <View key={`${x}:${y}`} isUserInteractionEnabled={false} layout={FILL}>
        <View
          layout={{
            position: "absolute",
            ...(horizontal
              ? { left: start, top: y - half, width: extent, height: STROKE }
              : { left: x - half, top: start, width: STROKE, height: extent }),
          }}
          style={{ background: color }}
        />
        {radius > 0 ? (
          <View
            layout={{
              position: "absolute",
              overflow: "hidden",
              left: right ? x - half : x + half - radius,
              top: down ? y - half : y + half - radius,
              width: radius,
              height: radius,
            }}
          >
            <View
              layout={{
                position: "absolute",
                [right ? "left" : "right"]: 0,
                [down ? "top" : "bottom"]: 0,
                width: radius * 3,
                height: radius * 3,
                borderWidth: STROKE,
              }}
              style={{ borderColor: color, cornerRadius: radius }}
            />
          </View>
        ) : null}
      </View>
    );
  });
}

/** Opens a step's agent in the inspector where the layout has one, else as its own screen. */
function useOpenSwimlaneChild(threadRef: ScopedThreadRef, swimlane: AgentSwimlane) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const { environmentId } = threadRef;
  const reach = useLinkedThreadReach(
    environmentId,
    swimlane.steps.flatMap(({ row }) => (row?.subagent == null ? [] : [row.subagent])),
  );
  return (step: AgentSwimlaneStep) => {
    const { row, label: title } = step;
    if (row === null) return undefined;
    const child =
      row.subagent !== null
        ? subagentThreadTarget(row.subagent, environmentId, reach.ownConnection, reach.isLinked)
        : row.childThreadId === null
          ? null
          : { environmentId, threadId: row.childThreadId };
    if (child === null) return undefined;
    return () => {
      const { linked, ...target } = child;
      if (linked !== undefined) {
        const params = { ...target, ...linked, title };
        if (openInspectorPreview === null) navigation.push("LinkedThread", params);
        else openInspectorPreview({ type: "linkedThread", ...params });
        return;
      }
      if (openInspectorPreview === null) {
        navigation.push("Thread", { ...target, title, subtitle: "" });
      } else {
        openInspectorPreview({ type: "thread", ...target, title });
      }
    };
  };
}

function stepIcon(step: AgentSwimlaneStep): string {
  if (step.attention !== null) return "exclamationmark.circle";
  if (step.row === null) {
    return step.id === "orchestrator:0" ? "arrow.triangle.branch" : "arrow.clockwise";
  }
  switch (step.state) {
    case "done":
      return "checkmark";
    case "failed":
      return "xmark";
    case "stopped":
      return "stop.fill";
    case "waiting":
      return "clock";
    case "pending":
    case "running":
      return "robot";
  }
}

function SwimlaneBar(props: {
  readonly bar: AgentSwimlaneBar;
  readonly playheadX: number;
  readonly onPress: (() => void) | undefined;
}) {
  const theme = useTheme();
  const { step, x, y } = props.bar;
  const dark = theme.appearance === "dark";
  const growing = step.endMs === null && step.state !== "pending";
  const width = growing ? agentSwimlaneOpenBarWidth(x, props.playheadX) : props.bar.width;
  const reached = step.state === "pending" ? 0 : growing ? Math.max(0, props.playheadX - x) : width;
  const color = agentSwimlaneColor(step.lane);
  const lane = laneColor(theme, step.lane);
  const text = step.state === "failed" ? theme.danger : dark ? color.darkText : color.lightText;
  const face = (tint: string) => (
    <View layout={{ ...ROW, height: barHeight - 2, gap: 6, paddingLeft: 8, paddingRight: 8 }}>
      <Icon name={stepIcon(step)} size={13} color={tint} />
      <Text fontSize={12} fontWeight="medium" color={tint} layout={{ flexShrink: 1, minWidth: 0 }}>
        {step.label}
      </Text>
    </View>
  );
  return (
    <Pressable
      onPress={() => props.onPress?.()}
      disabled={props.onPress === undefined}
      layout={{ position: "absolute", left: x, top: y, width, height: barHeight }}
    >
      <View
        layout={{ ...FILL, borderWidth: 1, overflow: "hidden" }}
        style={{ background: theme.subtle, borderColor: theme.border, cornerRadius }}
      >
        {face(theme.muted)}
      </View>
      {reached > 0 ? (
        // The same bar in the lane's color, cut off at the playhead.
        <View
          layout={{
            position: "absolute",
            left: 0,
            top: 0,
            bottom: 0,
            width: reached,
            overflow: "hidden",
          }}
          style={{
            background: theme.screen,
            cornerRadius,
            maskedCorners: growing
              ? ["topLeft", "bottomLeft"]
              : ["topLeft", "topRight", "bottomLeft", "bottomRight"],
          }}
        >
          <View
            layout={{ width, height: barHeight, borderWidth: 1, overflow: "hidden" }}
            style={{
              background: {
                type: "linear-gradient",
                colors: [`${lane}${dark ? "26" : "1a"}`, `${lane}${dark ? "52" : "3b"}`],
                ...LEFT_TO_RIGHT,
              },
              borderColor: `${lane}5c`,
              cornerRadius,
            }}
          >
            {face(text)}
          </View>
        </View>
      ) : null}
      {growing ? (
        <View
          layout={{ position: "absolute", left: reached - 2, top: 2, bottom: 2, width: 2 }}
          style={{ background: lane, cornerRadius: 1 }}
        />
      ) : null}
      {step.attention === null ? null : (
        <View
          layout={{ ...FILL, borderWidth: 2 }}
          style={{ borderColor: theme.warningForeground, cornerRadius }}
        />
      )}
    </Pressable>
  );
}
