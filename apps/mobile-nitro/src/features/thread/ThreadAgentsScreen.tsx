import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  formatSubagentDisplayTitle,
  subagentDetailPreview,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import {
  deriveWorkflowGroups,
  isActiveSubagentStatus,
  projectedSubagentsToRuntime,
  promptTitle,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  resolveSubagentPillSegment,
  resolveSubagentStopTarget,
  type SubagentThreadTarget,
  subagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import type {
  EnvironmentId,
  OrchestrationV2Subagent,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { confirmAction, showAlert } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { QueuedPill } from "./QueueSheet.tsx";
import { orderAgentsSheetRows } from "./threadAgentsPresentation.ts";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup.tsx";

type Subagent = OrchestrationV2Subagent;

const NO_LINK_NAMES = Atom.make(AsyncResult.initial<{ readonly links: [] }>());

/**
 * apps/mobile's useLinkedThreadReach: this app's own connections, and the links `environmentId`
 * holds, read only while a task runs somewhere this app is not connected to.
 */
export function useLinkedThreadReach(
  environmentId: EnvironmentId,
  subagents: ReadonlyArray<Pick<Subagent, "childThreadId" | "remoteChild">>,
) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const ownConnection = (id: EnvironmentId) => {
    const own = presentations.get(id);
    return own && { connected: own.connection.phase === "connected" };
  };
  const needsLinks = subagents.some(
    (subagent) =>
      subagent.childThreadId === null &&
      subagent.remoteChild !== undefined &&
      ownConnection(subagent.remoteChild.environmentId)?.connected !== true,
  );
  const offered = offersLinkedEnvironments(presentations.get(environmentId)?.serverConfig);
  const names = useAtomValue(
    needsLinks && offered ? peerLinkEnvironment.names({ environmentId, input: {} }) : NO_LINK_NAMES,
  );
  const linked = new Set(
    (AsyncResult.getOrElse(names, () => null)?.links ?? []).map((link) => link.environmentId),
  );
  return { ownConnection, isLinked: (id: EnvironmentId) => linked.has(id) };
}

function agentTitle(
  subagent: Pick<Subagent, "title" | "prompt" | "workflow">,
  resolve: MessageResolver,
): string {
  if (subagent.workflow?.name) return subagent.workflow.name;
  const title = subagent.title?.trim();
  if (title) return formatSubagentDisplayTitle(title);
  const prompt = subagent.prompt.trim();
  return prompt.length === 0 ? resolve(msg("Subagent")) : promptTitle(prompt);
}

function toneColor(theme: Theme, status: Subagent["status"]) {
  if (isActiveSubagentStatus(status)) return theme.working;
  if (status === "failed") return theme.danger;
  if (status === "completed") return theme.done;
  return theme.muted;
}

function elapsedLabel(subagent: Subagent, nowMs: number, resolve: MessageResolver): string | null {
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: subagent.status,
      startedAt: subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt),
      completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
    },
    nowMs,
  );
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, resolve);
}

/** apps/mobile's SubagentStopButton: interrupts the agent, or stops its whole workflow. */
function StopButton(props: { readonly environmentId: EnvironmentId; readonly subagent: Subagent }) {
  const theme = useTheme();
  const m = useMessages();
  const target = resolveSubagentStopTarget(props.subagent);
  const canStop = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const [stopping, setStopping] = useState(false);
  if (target === null || !canStop) return null;
  const workflow = target.kind === "workflow";
  const label = agentTitle(props.subagent, m);
  const stop = async () => {
    const confirmed = await confirmAction({
      title: workflow ? m(msg("Stop workflow?")) : m(msg("Stop agent?")),
      message: workflow
        ? m(msg`Every running agent in ${{ label }} stops.`)
        : m(msg`Stop ${{ label }}?`),
      actionTitle: m(msg({ context: "verb, confirm button" })`Stop`),
      destructive: true,
    });
    if (!confirmed) return;
    setStopping(true);
    const input = { environmentId: props.environmentId, input: target.input };
    const result = workflow
      ? await runAtomCommand(appAtomRegistry, orchestrationEnvironment.stopWorkflow, input)
      : await runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, input);
    setStopping(false);
    if (result._tag === "Failure") {
      void showAlert(
        workflow ? mNow(msg("Could not stop workflow")) : mNow(msg("Could not stop agent")),
        "",
      );
    }
  };
  return (
    <Pressable
      onPress={() => {
        if (!stopping) void stop();
      }}
      layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <View
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{
          background: theme.dangerBackground,
          cornerRadius: 16,
          opacity: stopping ? 0.4 : 1,
        }}
      >
        <Icon name="stop.fill" size={12} color={theme.danger} />
      </View>
    </Pressable>
  );
}

function AgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: Subagent;
  readonly target: SubagentThreadTarget | null;
  readonly nowMs: number;
  readonly onOpen: (target: SubagentThreadTarget, title: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { subagent, target } = props;
  const title = agentTitle(subagent, m);
  const color = toneColor(theme, subagent.status);
  const detail = subagentDetailPreview(subagent);
  const elapsed = elapsedLabel(subagent, props.nowMs, m);
  const body = (
    <View layout={{ flexDirection: "row", gap: 12, paddingTop: 14, paddingBottom: 14 }}>
      <View layout={{ paddingTop: 2 }}>
        <ProviderIcon driver={subagent.driver} size={16} />
      </View>
      <View layout={{ flex: 1, gap: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={{ flexShrink: 1 }}
          >
            {title}
          </Text>
          <Text fontSize={12} fontWeight="medium" color={color}>
            {summarizeSubagentStatuses([subagent.status], m)}
          </Text>
          {subagent.remoteChild === undefined ? null : (
            <Text
              fontSize={12}
              color={theme.muted}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={{ flexShrink: 1 }}
            >
              {m(msg`on ${{ label: subagent.remoteChild.label }}`)}
            </Text>
          )}
          <View layout={{ flex: 1 }} />
          {elapsed === null ? null : (
            <Text fontSize={12} color={theme.muted}>
              {elapsed}
            </Text>
          )}
          {target === null ? null : (
            <Icon name="chevron.right" size={12} color={theme.iconSubtle} />
          )}
        </View>
        {detail === null ? null : (
          <Text
            fontSize={12}
            color={subagent.status === "failed" ? theme.danger : theme.muted}
            numberOfLines={3}
          >
            {detail}
          </Text>
        )}
      </View>
    </View>
  );
  return (
    <View>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <View layout={{ flex: 1 }}>
          {target === null ? (
            body
          ) : (
            <Pressable onPress={() => props.onOpen(target, title)}>{body}</Pressable>
          )}
        </View>
        <StopButton environmentId={props.environmentId} subagent={subagent} />
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
    </View>
  );
}

/** apps/mobile's ThreadAgentsSheet: this turn's agents, opening their threads, with Stop. */
export interface ThreadAgentsInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export function ThreadAgentsScreen(props?: { readonly inspector?: ThreadAgentsInspectorProps }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["ThreadAgents"];
  const inspector = props?.inspector;
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const threadId = inspector?.threadId ?? routeParams.threadId;
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId,
    threadId,
  }));
  const turn = useAtomValue(environmentThreadDetails.turnSubagentsAtom(threadRef));
  const subagents = turn?.subagents ?? [];
  const workflowGroups = useMemo(
    () =>
      new Map(
        deriveWorkflowGroups(projectedSubagentsToRuntime(subagents), m).map((group) => [
          group.workflow.id,
          group,
        ]),
      ),
    [m, subagents],
  );
  const reach = useLinkedThreadReach(threadRef.environmentId, subagents);
  const live = (turn?.liveCount ?? 0) > 0;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);

  const open = (target: SubagentThreadTarget, title: string) => {
    if (target.linked !== undefined) {
      if (openInspectorPreview !== null) {
        openInspectorPreview({
          type: "linkedThread",
          viaEnvironmentId: target.linked.viaEnvironmentId,
          environmentId: target.environmentId,
          threadId: target.threadId,
          label: target.linked.label,
          title,
        });
        return;
      }
      navigation.push("LinkedThread", {
        viaEnvironmentId: target.linked.viaEnvironmentId,
        environmentId: target.environmentId,
        threadId: target.threadId,
        label: target.linked.label,
        title,
      });
      return;
    }
    if (openInspectorPreview !== null) {
      openInspectorPreview({
        type: "thread",
        environmentId: target.environmentId,
        threadId: target.threadId,
        title,
      });
      return;
    }
    navigation.replace("Thread", {
      environmentId: target.environmentId,
      threadId: target.threadId,
      title,
      subtitle: "",
    });
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {inspector === undefined ? null : <NavigationBar title={{ text: m(msg("Agents")) }} />}
      <ScrollPage paddingHorizontal={20} paddingBottom={24}>
        {subagents.length === 0 ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("No agents in this turn."))}
          </Text>
        ) : (
          orderAgentsSheetRows(subagents).map((subagent) => {
            const group = workflowGroups.get(subagent.id);
            return group === undefined ? (
              <AgentRow
                key={subagent.id}
                environmentId={threadRef.environmentId}
                subagent={subagent}
                target={subagentThreadTarget(
                  subagent,
                  threadRef.environmentId,
                  reach.ownConnection,
                  reach.isLinked,
                )}
                nowMs={nowMs}
                onOpen={open}
              />
            ) : (
              <ThreadWorkflowGroup
                key={subagent.id}
                environmentId={threadRef.environmentId}
                subagent={subagent}
                group={group}
                stopButton={
                  <StopButton environmentId={threadRef.environmentId} subagent={subagent} />
                }
                onOpen={(childThreadId: ThreadId, title: string) =>
                  open({ environmentId: threadRef.environmentId, threadId: childThreadId }, title)
                }
              />
            );
          })
        )}
      </ScrollPage>
    </View>
  );
}

/** Inline workflow cards rendered in the thread above the composer when workflows are active in the turn. */
export function ThreadInlineWorkflowCards(props: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const turn = useAtomValue(environmentThreadDetails.turnSubagentsAtom(props.threadRef));
  const subagents = turn?.subagents ?? [];
  const workflowEntries = useMemo(() => {
    const groups = new Map(
      deriveWorkflowGroups(projectedSubagentsToRuntime(subagents), m).map((group) => [
        group.workflow.id,
        group,
      ]),
    );
    return subagents.flatMap((subagent) => {
      const group = groups.get(subagent.id);
      return group === undefined ? [] : [{ subagent, group }];
    });
  }, [m, subagents]);

  if (workflowEntries.length === 0) return null;
  return (
    <View layout={{ paddingLeft: 12, paddingRight: 12 }}>
      {workflowEntries.map(({ subagent, group }) => (
        <ThreadWorkflowGroup
          key={subagent.id}
          environmentId={props.threadRef.environmentId}
          subagent={subagent}
          group={group}
          stopButton={
            <StopButton environmentId={props.threadRef.environmentId} subagent={subagent} />
          }
          onOpen={(childThreadId: ThreadId, title: string) => {
            if (openInspectorPreview !== null) {
              openInspectorPreview({
                type: "thread",
                environmentId: props.threadRef.environmentId,
                threadId: childThreadId,
                title,
              });
              return;
            }
            navigation.push("Thread", {
              environmentId: props.threadRef.environmentId,
              threadId: childThreadId,
              title,
              subtitle: "",
            });
          }}
        />
      ))}
    </View>
  );
}

/**
 * apps/mobile's floating status pills above the composer: this turn's agents ("2/3", opening the
 * agents screen) beside the queue.
 */
export function ThreadStatusPills(props: {
  readonly threadRef: ScopedThreadRef;
  readonly queuedCount: number;
  readonly onOpenAgents?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const turn = useAtomValue(environmentThreadDetails.turnSubagentsAtom(props.threadRef));
  const agents = resolveSubagentPillSegment(turn, m);
  if (agents === null) return <QueuedPill target={props.threadRef} count={props.queuedCount} />;
  return (
    <View layout={{ flexDirection: "row", justifyContent: "center", gap: 8 }}>
      <Pressable
        onPress={() =>
          props.onOpenAgents !== undefined
            ? props.onOpenAgents()
            : navigation.push("ThreadAgents", props.threadRef)
        }
        layout={{
          height: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
          borderWidth: 1,
        }}
        style={{ background: theme.glassFallback, cornerRadius: 22, borderColor: theme.border }}
      >
        <Icon
          name="person.2"
          size={13}
          color={(turn?.liveCount ?? 0) > 0 ? theme.working : theme.foreground}
        />
        <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
          {agents.label}
        </Text>
      </Pressable>
      <QueuedPill target={props.threadRef} count={props.queuedCount} />
    </View>
  );
}
