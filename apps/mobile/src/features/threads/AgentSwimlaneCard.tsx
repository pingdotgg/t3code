import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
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
  type AgentSwimlaneStep,
} from "@t3tools/client-runtime/state/agent-swimlane";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  subagentThreadTarget,
  type SubagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, View, type ScrollViewInstance } from "react-native";
import Animated, { FadeIn, FadeInDown, FadeOut } from "react-native-reanimated";
import Svg, { Circle, Path, Rect } from "react-native-svg";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  useChildThreadInputs,
  useEnvironmentServerConfig,
  useQuietThreadShell,
} from "../../state/entities";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
  threadFamilies,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { ShimmeringWorkContent } from "./thread-work-log";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { useVisibleSecondClock } from "./use-visible-second-clock";

const { axisHeight, laneHeight, barHeight, gutterWidth, cornerRadius, anchorRadius } =
  AGENT_SWIMLANE_GEOMETRY;
const BLUE = "#2f8cff";
const PROGRESS_WIDTH = 72;
/** Five lanes. More scroll inside the card, so it never pushes the conversation off screen. */
const TIMELINE_MAX_HEIGHT = axisHeight + laneHeight * 5 + 8;

interface AgentSwimlaneCardProps {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenAgents: () => void;
}

function useSwimlaneSetting(threadRef: ScopedThreadRef) {
  const enabled = useAtomValue(
    mobilePreferencesAtom,
    (preferences) =>
      AsyncResult.isSuccess(preferences) && preferences.value.agentSwimlaneCardEnabled === true,
  );
  const hidden = useAtomValue(hiddenAgentSwimlanesAtom).has(threadKey(threadRef));
  return { enabled, hidden };
}

function setSwimlaneHidden(threadRef: ScopedThreadRef, hide: boolean) {
  appAtomRegistry.update(hiddenAgentSwimlanesAtom, (hidden) =>
    withAgentSwimlaneHidden(hidden, threadKey(threadRef), hide),
  );
}

export function AgentSwimlaneCard(props: AgentSwimlaneCardProps) {
  const { enabled, hidden } = useSwimlaneSetting(props.threadRef);
  return enabled && !hidden ? (
    <LiveAgentSwimlaneCard key={threadKey(props.threadRef)} {...props} />
  ) : null;
}

/** Brings a hidden card back. Renders nothing while the card shows or the experiment is off. */
export function ShowAgentSwimlaneButton({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { enabled, hidden } = useSwimlaneSetting(threadRef);
  if (!enabled || !hidden) return null;
  return (
    <View className="items-center pt-4">
      <Button
        size="compact"
        tone="secondary"
        icon="eye"
        label={gt`Show swimlane card`}
        onPress={() => setSwimlaneHidden(threadRef, false)}
      />
    </View>
  );
}

function LiveAgentSwimlaneCard({ threadRef, onOpenAgents }: AgentSwimlaneCardProps) {
  const messages = useMessages();
  const { environmentId, threadId } = threadRef;
  const projection =
    useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef))?.projection ?? null;
  const shell = useQuietThreadShell(threadRef);
  const shells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  // The thread screen's `useThreadHasSubagents` keeps the family loaded.
  const childShellsComplete = useAtomValue(
    threadFamilies.familyAtom(environmentId, threadId),
    (result) => threadFamilyRead(result) === "settled",
  );
  const childInputs = useChildThreadInputs(threadRef);
  const providers = useEnvironmentServerConfig(environmentId)?.providers;

  const swimlane = deriveThreadAgentSwimlane({
    threadRef,
    title: shell?.title ?? projection?.thread.title ?? "",
    projection,
    shells,
    childShellsComplete,
    childInputs,
    providers,
    resolve: messages,
  });
  if (swimlane === null) return null;
  return <SwimlaneCard threadRef={threadRef} swimlane={swimlane} onOpenAgents={onOpenAgents} />;
}

function SwimlaneCard({
  threadRef,
  swimlane,
  onOpenAgents,
}: AgentSwimlaneCardProps & { readonly swimlane: AgentSwimlane }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const toggle = () => {
    void Haptics.selectionAsync();
    setOpen(!open);
  };
  const percent = Math.round(swimlane.progress * 100);
  const gradient = agentSwimlaneProgressGradient(swimlane.outcome === "completed");
  const muted = useMutedColor();
  const runtime = <Runtime environmentId={threadRef.environmentId} swimlane={swimlane} />;

  return (
    <Animated.View
      className="shrink-0 mx-3 mb-2 rounded-xl border border-border-subtle bg-screen px-3 py-2.5"
      entering={FadeInDown.duration(180)}
      exiting={FadeOut.duration(120)}
    >
      <View className="flex-row items-center gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={
            open
              ? gt`Hide swimlanes for ${{ title: swimlane.title }}`
              : gt`Show swimlanes for ${{ title: swimlane.title }}`
          }
          accessibilityValue={{ min: 0, max: 100, now: percent }}
          className="min-w-0 flex-1 flex-row items-center gap-2.5 active:opacity-70"
          hitSlop={8}
          onPress={toggle}
        >
          <HexagonMark />
          <Text
            className="min-w-0 flex-1 font-t3-medium text-sm tracking-tight text-foreground"
            numberOfLines={1}
          >
            {swimlane.title}
          </Text>
          <View
            className="overflow-hidden rounded-full"
            style={{ width: PROGRESS_WIDTH, height: 4.5, backgroundColor: muted }}
          >
            <View className="h-full overflow-hidden rounded-full" style={{ width: `${percent}%` }}>
              <View
                style={{
                  width: PROGRESS_WIDTH,
                  height: 4.5,
                  experimental_backgroundImage: `linear-gradient(to right, ${gradient.colors
                    .map((color, index) => `${color} ${gradient.locations[index]! * 100}%`)
                    .join(", ")})`,
                }}
              />
            </View>
          </View>
          <Text className="min-w-8 text-right text-xs tabular-nums text-foreground-muted">
            {percent}%
          </Text>
        </Pressable>
        <SwimlaneMenu
          threadRef={threadRef}
          swimlane={swimlane}
          open={open}
          onToggle={() => setOpen(!open)}
          onOpenAgents={onOpenAgents}
        />
      </View>
      {open ? (
        <Animated.View entering={FadeIn.duration(160)}>
          <SwimlaneTimeline key={swimlane.runStartMs} threadRef={threadRef} swimlane={swimlane} />
          <View className="mt-3 gap-2">
            <View className="flex-row gap-4">
              <Fact label={gt`Effort`}>
                <EffortBars level={swimlane.effort.level} />
                <FactText>
                  {swimlane.effort.label ?? gt({ context: "reasoning effort not set" })`Default`}
                </FactText>
              </Fact>
              <Fact label={gt`Handoffs`}>
                <SymbolView
                  name="arrow.left.arrow.right"
                  size={13}
                  tintColorClassName="accent-icon-muted"
                />
                <FactText>
                  {swimlane.doneHandoffs}/{swimlane.totalHandoffs}
                </FactText>
              </Fact>
            </View>
            <View className="flex-row gap-4">
              <Fact label={gt`Runtime`}>{runtime}</Fact>
              <Fact label={gt`Steps`}>
                <ChecklistIcon />
                <FactText>
                  {swimlane.doneSteps}/{swimlane.totalSteps}
                </FactText>
              </Fact>
            </View>
          </View>
        </Animated.View>
      ) : (
        <Pressable
          className="mt-2 flex-row items-center gap-2 pl-1.5 active:opacity-70"
          onPress={toggle}
        >
          <ActiveAgents swimlane={swimlane} />
          {runtime}
          <Roster swimlane={swimlane} />
        </Pressable>
      )}
    </Animated.View>
  );
}

function Fact(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <View accessible className="min-w-0 flex-1 flex-row items-center">
      <Text className="w-18 text-xs text-foreground-muted" numberOfLines={1}>
        {props.label}
      </Text>
      <View className="min-w-0 flex-1 flex-row items-center gap-1.5">{props.children}</View>
    </View>
  );
}

function FactText(props: { readonly children: ReactNode }) {
  return (
    <Text
      className="min-w-0 shrink font-t3-medium text-xs tabular-nums text-foreground"
      numberOfLines={1}
    >
      {props.children}
    </Text>
  );
}

function useSwimlaneNow(environmentId: EnvironmentId, swimlane: AgentSwimlane) {
  const nowMs = useVisibleSecondClock(swimlane.running);
  return agentSwimlaneElapsedMs(swimlane, toServerClock(environmentId, nowMs));
}

function Runtime(props: {
  readonly environmentId: EnvironmentId;
  readonly swimlane: AgentSwimlane;
}) {
  const messages = useMessages();
  const elapsedMs = useSwimlaneNow(props.environmentId, props.swimlane);
  return (
    <View className="flex-row items-center gap-1.5">
      <SymbolView name="clock" size={13} tintColor={BLUE} />
      <Text className="text-xs tabular-nums text-foreground-muted">
        {formatAgentSwimlaneRuntime(elapsedMs, messages)}
      </Text>
    </View>
  );
}

function useIsDark() {
  return useAppearancePreferences().themeAppearance === "dark";
}

/** Lines and tracks that have to show on every theme's card, unlike `subtle` and `border-subtle`. */
function useMutedColor() {
  return useIsDark() ? "#ffffff2e" : "#0000002e";
}

function HexagonMark() {
  const color = useIsDark() ? "#5c94ff" : "#2f6fff";
  return (
    <View
      className="items-center justify-center"
      style={{ width: 26, height: 26, borderRadius: cornerRadius, backgroundColor: `${color}29` }}
    >
      <Svg width={16} height={16} viewBox="0 0 16 16">
        <Path
          fill={color}
          fillRule="evenodd"
          d="M8 1.5 13.8 4.85v6.3L8 14.5 2.2 11.15v-6.3L8 1.5Zm0 4.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"
        />
      </Svg>
    </View>
  );
}

function AgentMark({ lane, size = 14 }: { readonly lane: number; readonly size?: number }) {
  const color = agentSwimlaneColor(lane)[useIsDark() ? "dark" : "light"];
  const { dot, dots } = agentSwimlaneMark(lane);
  return (
    <Svg
      width={size}
      height={size}
      viewBox={`0 0 ${AGENT_SWIMLANE_MARK_SIZE} ${AGENT_SWIMLANE_MARK_SIZE}`}
    >
      {dots.map(({ x, y }) => (
        <Rect key={`${x}:${y}`} x={x} y={y} width={dot} height={dot} rx={0.6} fill={color} />
      ))}
    </Svg>
  );
}

function ActiveAgents({ swimlane }: { readonly swimlane: AgentSwimlane }) {
  const messages = useMessages();
  const { themeVariables } = useAppearancePreferences();
  const label = agentSwimlaneActivityLabel(swimlane, messages);
  return (
    <>
      <AgentMark lane={swimlane.agents.find((agent) => agent.active)?.lane ?? 0} />
      {swimlane.running ? (
        <ShimmeringWorkContent
          compact
          icon="robot"
          iconSubtleColor={themeVariables["--color-icon-subtle"]}
          label={label}
          showIcon={false}
        />
      ) : (
        <Text
          className={cn(
            "min-w-0 flex-1 text-xs",
            swimlane.outcome === "failed" ? "text-danger-foreground" : "text-foreground-muted",
          )}
          numberOfLines={1}
        >
          {label}
        </Text>
      )}
    </>
  );
}

function Roster({ swimlane }: { readonly swimlane: AgentSwimlane }) {
  const gt = useGT();
  const dark = useIsDark();
  const attention = new Set(
    swimlane.steps.flatMap((step) => (step.attention === null ? [] : [step.lane])),
  );
  // A phone fits five marks beside the name; the rest are a count.
  const shown = swimlane.agents.slice(0, swimlane.agents.length > 5 ? 4 : 5);
  const rest = swimlane.agents.length - shown.length;
  return (
    <View
      accessible
      accessibilityLabel={
        attention.size > 0
          ? gt`${{ count: swimlane.agents.length }} agents, waiting for you`
          : gt`${{ count: swimlane.agents.length }} agents`
      }
      className="flex-row items-center gap-0.5 rounded-full border border-border p-0.5"
    >
      {shown.map((agent) => (
        <View
          key={agent.id}
          className="items-center justify-center rounded-full"
          style={{
            width: 22,
            height: 22,
            opacity: agent.active ? 1 : 0.42,
            backgroundColor: agent.active
              ? `${agentSwimlaneColor(agent.lane)[dark ? "dark" : "light"]}29`
              : undefined,
          }}
        >
          <AgentMark lane={agent.lane} size={12} />
          {attention.has(agent.lane) ? (
            <View className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-warning-foreground" />
          ) : null}
        </View>
      ))}
      {rest > 0 ? (
        <Text className="px-1 text-2xs tabular-nums text-foreground-muted">+{rest}</Text>
      ) : null}
    </View>
  );
}

function EffortBars({ level }: { readonly level: AgentSwimlaneEffortLevel | null }) {
  const muted = useMutedColor();
  const filled = level ?? 2;
  return (
    <Svg width={16} height={16} viewBox="0 0 16 16">
      {[4, 6.5, 9, 11.5].map((height, index) => (
        <Rect
          key={height}
          x={2 + index * 3.4}
          y={14 - height}
          width={2.2}
          height={height}
          rx={0.8}
          fill={index < filled ? AGENT_SWIMLANE_EFFORT_COLORS[level ?? 2] : muted}
          opacity={index < filled && level === null ? 0.55 : 1}
        />
      ))}
    </Svg>
  );
}

/** Neither symbol set has a checklist, so it is drawn. */
function ChecklistIcon() {
  const { themeVariables } = useAppearancePreferences();
  return (
    <Svg width={14} height={14} viewBox="0 0 24 24">
      <Path
        d="m3 17 2 2 4-4M3 7l2 2 4-4M13 6h8M13 12h8M13 18h8"
        fill="none"
        stroke={themeVariables["--color-icon-muted"]}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function SwimlaneMenu(
  props: AgentSwimlaneCardProps & {
    readonly swimlane: AgentSwimlane;
    readonly open: boolean;
    readonly onToggle: () => void;
  },
) {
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
      Dialog.alert(gt`Could not stop every subagent`);
    }
  };
  const actions = {
    toggle: props.onToggle,
    agents: props.onOpenAgents,
    copy: () => copyTextWithHaptic(agentSwimlaneTimelineText(swimlane), { target: "timeline" }),
    hide: () => setSwimlaneHidden(threadRef, true),
    stop: () =>
      Dialog.confirm({
        title: gt`Stop active subagents?`,
        message: gt`Every subagent still working in this thread stops.`,
        confirmText: gt({ context: "verb, confirm button" })`Stop`,
        destructive: true,
        onConfirm: () => void stopAll(),
      }),
  };
  return (
    <Menu
      isAnchoredToRight
      accessibilityRole="button"
      accessibilityLabel={gt`Swimlane actions`}
      actions={[
        {
          id: "toggle",
          title: props.open ? gt`Hide swimlanes` : gt`Show swimlanes`,
          image: props.open ? "chevron.down" : "chevron.up",
        },
        { id: "agents", title: gt`Open Agents overview`, image: "person.2" },
        { id: "copy", title: gt`Copy timeline`, image: "doc.on.doc" },
        { id: "hide", title: gt`Hide card`, image: "eye.slash" },
        ...(targets.length > 0
          ? [
              {
                id: "stop",
                title: gt`Stop active subagents`,
                image: "stop.fill",
                attributes: { destructive: true, disabled: stopping },
              },
            ]
          : []),
      ]}
      onPressAction={({ nativeEvent }) => actions[nativeEvent.event as keyof typeof actions]?.()}
    >
      <View className="h-8 w-8 items-center justify-center">
        <SymbolView name="ellipsis" size={18} tintColorClassName="accent-icon-muted" />
      </View>
    </Menu>
  );
}

/**
 * ponytail: the timeline renders once a second while it is open and visible. Move the playhead and
 * the open bars with native-driven values if a second's step ever looks too coarse.
 */
function SwimlaneTimeline(props: {
  readonly threadRef: ScopedThreadRef;
  readonly swimlane: AgentSwimlane;
}) {
  const gt = useGT();
  const { swimlane, threadRef } = props;
  const { themeVariables } = useAppearancePreferences();
  const muted = useMutedColor();
  const [viewportWidth, setViewportWidth] = useState(0);
  const [panned, setPanned] = useState(false);
  const scrollRef = useRef<ScrollViewInstance>(null);
  // Scrolling away stops the pan; coming back to the playhead picks it up again.
  const followRef = useRef(true);
  const openChild = useOpenSwimlaneChild(threadRef, swimlane);
  const elapsedMs = useSwimlaneNow(threadRef.environmentId, swimlane);
  const layout = layoutAgentSwimlane(swimlane, {
    viewportWidth,
    scale: agentSwimlaneScale(elapsedMs),
  });
  const head = agentSwimlanePlayhead(layout, {
    elapsedMs,
    viewportWidth,
    running: swimlane.running,
  });
  const settle = (offset: number) => {
    followRef.current = Math.abs(offset - head.scrollX) < 24;
  };

  return (
    <ScrollView
      className="mt-3"
      style={{ maxHeight: TIMELINE_MAX_HEIGHT }}
      nestedScrollEnabled
      bounces={false}
      keyboardShouldPersistTaps="handled"
    >
      <View className="flex-row">
        <View style={{ width: gutterWidth, paddingTop: axisHeight }}>
          {swimlane.agents.map((agent) => (
            <View
              key={agent.id}
              accessible
              accessibilityLabel={agent.name}
              className="justify-center pl-1"
              style={{ height: laneHeight, opacity: agent.started ? 1 : 0.34 }}
            >
              <AgentMark lane={agent.lane} />
            </View>
          ))}
        </View>
        <View
          className="min-w-0 flex-1"
          style={{ height: layout.height }}
          onLayout={(event) => setViewportWidth(event.nativeEvent.layout.width)}
        >
          <ScrollView
            ref={scrollRef}
            horizontal
            accessibilityLabel={gt`Timeline`}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            showsHorizontalScrollIndicator={false}
            onContentSizeChange={() => {
              if (followRef.current)
                scrollRef.current?.scrollTo({ x: head.scrollX, animated: false });
            }}
            onScroll={(event) => setPanned(event.nativeEvent.contentOffset.x > 1)}
            scrollEventThrottle={32}
            onScrollEndDrag={(event) => settle(event.nativeEvent.contentOffset.x)}
            onMomentumScrollEnd={(event) => settle(event.nativeEvent.contentOffset.x)}
          >
            <View style={{ width: head.canvasWidth, height: layout.height }}>
              {layout.ticks.map((tick) => (
                <View
                  key={tick.x}
                  accessible={false}
                  importantForAccessibility="no-hide-descendants"
                  className="absolute inset-y-0 border-l border-border-subtle pl-1.5"
                  style={{ left: tick.x }}
                >
                  <Text className="text-2xs tabular-nums text-foreground-tertiary">
                    {tick.label}
                  </Text>
                </View>
              ))}
              <Svg
                pointerEvents="none"
                width={head.canvasWidth}
                height={layout.height}
                style={{ position: "absolute" }}
              >
                {layout.connectors.map((connector) => (
                  <Path
                    key={connector.id}
                    d={agentSwimlaneConnectorPath(connector.points)}
                    fill="none"
                    stroke={connector.reached ? BLUE : muted}
                    strokeWidth={1.5}
                  />
                ))}
              </Svg>
              {layout.bars.map((bar) => (
                <SwimlaneBar
                  key={bar.step.id}
                  bar={bar}
                  playheadX={head.x}
                  onPress={openChild(bar.step)}
                />
              ))}
              <Svg
                pointerEvents="none"
                width={head.canvasWidth}
                height={layout.height}
                style={{ position: "absolute" }}
              >
                {layout.connectors.map((connector) => (
                  <Circle
                    key={connector.id}
                    cx={connector.points[0]![0]}
                    cy={connector.points[0]![1]}
                    r={anchorRadius}
                    fill={themeVariables["--color-screen"]}
                    stroke={connector.reached ? BLUE : muted}
                    strokeWidth={1.5}
                  />
                ))}
              </Svg>
              <View
                pointerEvents="none"
                className="absolute bottom-0 items-center"
                style={{ left: head.x - 3, top: 14, width: 6 }}
              >
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: BLUE }} />
                <View style={{ width: 1.5, flex: 1, backgroundColor: `${BLUE}bf` }} />
              </View>
            </View>
          </ScrollView>
          {panned ? (
            <View
              pointerEvents="none"
              className="absolute inset-y-0 left-0 w-4.5 bg-linear-to-r from-screen to-transparent"
            />
          ) : null}
          <View
            pointerEvents="none"
            className="absolute inset-y-0 right-0 w-3.5 bg-linear-to-r from-transparent to-screen"
          />
        </View>
      </View>
    </ScrollView>
  );
}

/** Opens a step's agent beside the thread where the layout has room for it, else as its own screen. */
function useOpenSwimlaneChild(threadRef: ScopedThreadRef, swimlane: AgentSwimlane) {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const reach = useLinkedThreadReach(
    threadRef.environmentId,
    swimlane.steps.flatMap(({ row }) => (row?.subagent == null ? [] : [row.subagent])),
  );
  const open = (child: SubagentThreadTarget, title: string) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      openLinkedRead(child, child.linked, title, { source: threadRef });
      return;
    }
    const { environmentId, threadId } = child;
    if (openInspector(threadRef, { type: "thread", environmentId, threadId })) return;
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
  };
  return (step: AgentSwimlaneStep) => {
    const { row } = step;
    if (row === null) return undefined;
    const child =
      row.subagent !== null
        ? subagentThreadTarget(
            row.subagent,
            threadRef.environmentId,
            reach.ownConnection,
            reach.isLinked,
          )
        : row.childThreadId === null
          ? null
          : { environmentId: threadRef.environmentId, threadId: row.childThreadId };
    return child === null ? undefined : () => open(child, step.label);
  };
}

function stepIcon(step: AgentSwimlaneStep): AppSymbolName {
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
  const gt = useGT();
  const dark = useIsDark();
  const { themeVariables } = useAppearancePreferences();
  const { step, x, y } = props.bar;
  const { attention } = step;
  const growing = step.endMs === null && step.state !== "pending";
  const width = growing ? agentSwimlaneOpenBarWidth(x, props.playheadX) : props.bar.width;
  const reached = step.state === "pending" ? 0 : growing ? Math.max(0, props.playheadX - x) : width;
  const color = agentSwimlaneColor(step.lane);
  const lane = dark ? color.dark : color.light;
  const text =
    step.state === "failed"
      ? themeVariables["--color-danger-foreground"]
      : dark
        ? color.darkText
        : color.lightText;
  const face = (tint: string) => (
    <View className="h-full flex-row items-center gap-1.5 px-2">
      <SymbolView name={stepIcon(step)} size={13} tintColor={tint} />
      <Text
        className="min-w-0 shrink font-t3-medium text-xs"
        style={{ color: tint }}
        numberOfLines={1}
      >
        {step.label}
      </Text>
    </View>
  );
  return (
    <Pressable
      accessibilityRole={props.onPress ? "button" : undefined}
      accessibilityLabel={
        attention === "approval"
          ? gt`${{ agent: step.label }}: needs approval`
          : attention === "user_input"
            ? gt`${{ agent: step.label }}: needs input`
            : step.label
      }
      className="absolute"
      style={{ left: x, top: y, width, height: barHeight }}
      disabled={props.onPress === undefined}
      hitSlop={{ top: 4, bottom: 4 }}
      onPress={props.onPress}
    >
      <View
        className="absolute inset-0 overflow-hidden border border-border bg-subtle"
        style={{ borderRadius: cornerRadius }}
      >
        {face(themeVariables["--color-foreground-muted"])}
      </View>
      {reached > 0 ? (
        // The same bar in the lane's color, cut off at the playhead.
        <View
          className="absolute inset-y-0 left-0 overflow-hidden bg-screen"
          style={{
            width: reached,
            borderTopLeftRadius: cornerRadius,
            borderBottomLeftRadius: cornerRadius,
            borderTopRightRadius: growing ? 0 : cornerRadius,
            borderBottomRightRadius: growing ? 0 : cornerRadius,
          }}
        >
          <View
            className="h-full overflow-hidden border"
            style={{
              width,
              borderRadius: cornerRadius,
              borderColor: `${lane}5c`,
              experimental_backgroundImage: `linear-gradient(to right, ${lane}${dark ? "26" : "1a"} 0%, ${lane}${dark ? "52" : "3b"} 100%)`,
            }}
          >
            {face(text)}
          </View>
        </View>
      ) : null}
      {growing ? (
        <View
          className="absolute rounded-full"
          style={{ top: 2, bottom: 2, left: reached - 2, width: 2, backgroundColor: lane }}
        />
      ) : null}
      {attention === null ? null : (
        <View
          pointerEvents="none"
          className="absolute -inset-px border-2 border-warning-foreground"
          style={{ borderRadius: cornerRadius + 1 }}
        />
      )}
    </Pressable>
  );
}
