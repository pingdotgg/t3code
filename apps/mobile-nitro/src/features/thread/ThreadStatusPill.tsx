import { useAtomValue } from "@effect/atom-react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
import { connectionUnavailableLabel } from "@t3tools/client-runtime/state/thread-notices";
import { forceStopNotice } from "@t3tools/client-runtime/state/thread-execution";
import { resolveSubagentPillSegment } from "@t3tools/client-runtime/state/thread-subagents";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, part, plural } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { Fragment, type ReactNode, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { reconnectEnvironment } from "../settings/EnvironmentRows.tsx";
import { openQueueSheet } from "./QueueSheet.tsx";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";
import { useThreadTurnSubagents } from "./ThreadAgentsScreen.tsx";

const SEGMENT_LAYOUT = {
  height: 44,
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
  paddingLeft: 12,
  paddingRight: 12,
  flexShrink: 0,
} as const;
const STATUS_LAYOUT = {
  ...SEGMENT_LAYOUT,
  paddingLeft: 16,
  paddingRight: 16,
  flexShrink: 1,
  minWidth: 0,
} as const;

interface PillStatus {
  readonly key: string;
  readonly icon: ReactNode;
  readonly label: string;
  readonly onPress?: () => void;
  readonly accessibilityTitle?: string;
  readonly action: {
    readonly label: string;
    readonly accessibilityTitle: string;
    readonly disabled: boolean;
    readonly onPress: () => void;
  } | null;
}

/** A Stop the agent has not finished yet, with Force stop once it stopped answering. */
function useStopStatus(threadRef: ScopedThreadRef): PillStatus | null {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const stop = useAtomValue(environmentThreadDetails.runStopAtom(threadRef));
  const hasBackgroundWork = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(threadRef),
    (shell) => (shell?.pendingBackgroundTasks.length ?? 0) > 0,
  );
  const permitted = useAtomValue(
    orchestrationEnvironment.forceStopThread.permissionAtom(environmentId),
  );
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.threadForceStop === true,
  );
  const [forcing, setForcing] = useState(false);
  // A background Stop matters only while that work is still pending.
  if (stop === null || (stop.background && !hasBackgroundWork)) return null;

  // The run that ignored Stop, so a confirmation left open cannot hit a newer run.
  const forceStop = async (runId: RunId) => {
    const confirmed = await confirmAlert({
      title: m(msg("Force stop the agent?")),
      message: m(
        msg(
          "It has not answered Stop. Force stop ends the turn and kills the agent's processes, unless other working threads share them.",
        ),
      ),
      confirmTitle: m(msg("Force stop")),
      destructive: true,
    });
    if (!confirmed) return;
    setForcing(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      orchestrationEnvironment.forceStopThread,
      { environmentId, input: { threadId, runId } },
      { reportFailure: false },
    );
    setForcing(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        alert(mNow(msg("Could not force stop the agent")), "");
      }
      return;
    }
    const notice = forceStopNotice(result.value, mNow);
    if (notice !== null) alert(notice.title, notice.detail ?? "");
  };
  const unresponsive = stop.state === "unresponsive";
  return {
    key: "stop",
    icon: unresponsive ? (
      <Icon name="exclamationmark.triangle" size={13} color={theme.warningForeground} />
    ) : (
      <ActivityIndicator layout={{ width: 20, height: 20 }} />
    ),
    label: unresponsive ? m(msg("Not responding to Stop")) : m(msg("Stopping…")),
    action:
      unresponsive && permitted && supported
        ? {
            label: forcing ? m(msg("Force stopping...")) : m(msg("Force stop")),
            accessibilityTitle: m(msg("Force stop the agent")),
            disabled: forcing,
            onPress: () => void forceStop(stop.runId),
          }
        : null,
  };
}

/** An environment that stays out of reach until it is reconnected, which a tap does. */
function useConnectionStatus(threadRef: ScopedThreadRef): PillStatus | null {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId } = threadRef;
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  if (presentation === null) return null;
  const { connection } = presentation;
  const label = connectionUnavailableLabel(
    {
      connectionError: connectionErrorText(connection, m),
      connectionState: connection.phase,
      environmentLabel: presentation.entry.target.label,
    },
    m,
  );
  if (label === null) return null;
  return {
    key: "connection",
    icon: (
      <View
        layout={{ width: 8, height: 8, flexShrink: 0 }}
        style={{ background: theme.danger, cornerRadius: 4 }}
      />
    ),
    label,
    onPress: () => reconnectEnvironment(environmentId),
    action: null,
  };
}

/** An agent or side chat of this thread that waits for the user; a tap opens it. */
function useChildInputStatus(threadRef: ScopedThreadRef): PillStatus | null {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const children = useAtomValue(environmentThreadShells.childThreadInputsAtom(threadRef));
  const child = children[0];
  if (child === undefined) return null;
  return {
    key: "child-input",
    icon: <Icon name="text.bubble" size={13} color={theme.foreground} />,
    label: childThreadInputsTitle(children, m),
    accessibilityTitle: child.hasPendingApprovals
      ? m(msg`Open approval from ${{ title: child.title }}`)
      : m(msg`Open question from ${{ title: child.title }}`),
    onPress: () => {
      const target = { environmentId: child.environmentId, threadId: child.id, title: child.title };
      if (openInspectorPreview !== null) openInspectorPreview({ type: "thread", ...target });
      else navigation.push("Thread", { ...target, subtitle: "" });
    },
    action: null,
  };
}

/**
 * apps/mobile's FloatingWorkingControl: one capsule above the composer, with at most one status
 * and then this turn's agents ("2/3") and the queue.
 */
export function ThreadStatusPill(props: {
  readonly threadRef: ScopedThreadRef;
  readonly queuedCount: number;
  readonly hasSubagents: boolean;
  /** This thread's own question or approval is open, which comes before a child's. */
  readonly requestPending: boolean;
  readonly onOpenAgents?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const turn = useThreadTurnSubagents(props.threadRef);
  const agents = props.hasSubagents ? resolveSubagentPillSegment(turn, m) : null;
  const connection = useConnectionStatus(props.threadRef);
  const stop = useStopStatus(props.threadRef);
  const childInput = useChildInputStatus(props.threadRef);
  const status = connection ?? stop ?? (props.requestPending ? null : childInput);

  const segments: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  if (status !== null) {
    segments.push({
      key: status.key,
      node:
        status.onPress === undefined ? (
          <View layout={STATUS_LAYOUT}>
            {status.icon}
            <PillText shrink>{status.label}</PillText>
          </View>
        ) : (
          <Pressable
            onPress={status.onPress}
            {...(status.accessibilityTitle === undefined
              ? {}
              : { accessibilityTitle: status.accessibilityTitle })}
            layout={STATUS_LAYOUT}
          >
            {status.icon}
            <PillText shrink>{status.label}</PillText>
          </Pressable>
        ),
    });
    const { action } = status;
    if (action !== null) {
      segments.push({
        key: `${status.key}:action`,
        node: (
          <Pressable
            disabled={action.disabled}
            onPress={action.onPress}
            accessibilityTitle={action.accessibilityTitle}
            layout={SEGMENT_LAYOUT}
            style={{ opacity: action.disabled ? 0.5 : 1 }}
          >
            <PillText>{action.label}</PillText>
          </Pressable>
        ),
      });
    }
  }
  if (agents !== null) {
    segments.push({
      key: "agents",
      node: (
        <Pressable
          onPress={() =>
            props.onOpenAgents !== undefined
              ? props.onOpenAgents()
              : navigation.push("ThreadAgents", props.threadRef)
          }
          accessibilityTitle={m(msg`Open agents, ${{ agents: agents.accessibilityLabel }}`)}
          layout={SEGMENT_LAYOUT}
        >
          <Icon name="person.2" size={13} color={theme.foreground} />
          <PillText>{agents.label}</PillText>
        </Pressable>
      ),
    });
  }
  if (props.queuedCount > 0) {
    const count = props.queuedCount;
    segments.push({
      key: "queue",
      node: (
        <Pressable onPress={() => openQueueSheet(props.threadRef)} layout={SEGMENT_LAYOUT}>
          <Icon name="list.number" size={13} color={theme.foreground} />
          <PillText>{m(msg`${plural({ count }, { other: part`${{ count }} queued` })}`)}</PillText>
        </Pressable>
      ),
    });
  }
  if (segments.length === 0) return null;
  return (
    <View layout={{ alignItems: "center", paddingLeft: 12, paddingRight: 12 }}>
      <GlassSurface
        cornerRadius={22}
        interactive
        layout={{ height: 44, maxWidth: "100%", flexDirection: "row", alignItems: "center" }}
      >
        {segments.map(({ key, node }, index) => (
          <Fragment key={key}>
            {index === 0 ? null : (
              <View
                layout={{ width: 1, height: 16, flexShrink: 0 }}
                style={{ background: theme.border }}
              />
            )}
            {node}
          </Fragment>
        ))}
      </GlassSurface>
    </View>
  );
}

function PillText(props: { readonly children: string; readonly shrink?: boolean }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={12}
      fontWeight="medium"
      color={theme.foreground}
      numberOfLines={1}
      iosRenderer="label"
      layout={{ flexShrink: props.shrink === true ? 1 : 0 }}
    >
      {props.children}
    </Text>
  );
}
