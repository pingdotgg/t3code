import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  formatSubagentDisplayTitle,
  subagentDetailPreview,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import { isActiveSubagentStatus, promptTitle } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadSubagentsOverview,
  hasAnyThreadSubagents,
  resolveOverviewSubagentStopTarget,
  type OverviewSubagentStopTarget,
  type SubagentThreadTarget,
  subagentThreadTarget,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ThreadId,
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
import { useInspectorPane } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useDeviceSupportEnabled, useThreadDevicePreviewCount } from "../../state/device.ts";
import { useServerBrowserEnabled, useThreadServerBrowserTabCount } from "../../state/preview.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
  threadFamilies,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { confirmAction, showAlert } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { BackgroundWorkLine } from "./ThreadBackgroundWorkScreen.tsx";
import { ThreadGuestShareBar, useThreadGuestShare } from "./ThreadGuestShareBar.tsx";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";
import { ThreadSideChatsSection } from "./ThreadSideChatsRow.tsx";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup.tsx";

type Subagent = OrchestrationV2Subagent;

const NO_LINK_NAMES = Atom.make(AsyncResult.initial<{ readonly links: [] }>());
const EMPTY_SUBAGENTS_SOURCE_ATOM = Atom.make<Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "subagents"
> | null>(null);
const EMPTY_DESCENDANT_SUBAGENTS_ATOM = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]);
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null);
const NO_FAMILY_MOUNT_ATOM = Atom.make(null);

function selectHasRunningSubagents(shell: EnvironmentThreadShell | null): boolean {
  return (shell?.runningSubagentCount ?? 0) > 0;
}

function useMountThreadFamily(threadRef: ScopedThreadRef | null, scope: "badge" | "sheet"): void {
  useAtomMount(
    threadRef === null
      ? NO_FAMILY_MOUNT_ATOM
      : threadFamilies.mountAtom(threadRef.environmentId, threadRef.threadId, scope),
  );
}

export function useThreadHasSubagents(threadRef: ScopedThreadRef | null): boolean {
  useMountThreadFamily(threadRef, "badge");
  const subagentsSource = useAtomValue(
    threadRef === null
      ? EMPTY_SUBAGENTS_SOURCE_ATOM
      : environmentThreadDetails.subagentsSourceAtom(threadRef),
  );
  const descendantShells = useAtomValue(
    threadRef === null
      ? EMPTY_DESCENDANT_SUBAGENTS_ATOM
      : environmentThreadShells.descendantSubagentsAtom(threadRef),
  );
  const hasRunningSubagent = useAtomValue(
    threadRef === null
      ? EMPTY_THREAD_SHELL_ATOM
      : environmentThreadShells.quietThreadShellAtom(threadRef),
    selectHasRunningSubagents,
  );
  return useMemo(() => {
    if (threadRef === null) return false;
    if (hasRunningSubagent) return true;
    return hasAnyThreadSubagents({
      currentThreadId: threadRef.threadId,
      projection: subagentsSource,
      shells: descendantShells,
    });
  }, [descendantShells, hasRunningSubagent, subagentsSource, threadRef]);
}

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

function rowTitle(row: ThreadSubagentOverviewRow, resolve: MessageResolver): string {
  if (row.subagent !== null) return agentTitle(row.subagent, resolve);
  const title = row.childShell?.title?.trim();
  return title ? formatSubagentDisplayTitle(title) : resolve(msg("Subagent"));
}

function toneColor(theme: Theme, status: Subagent["status"]) {
  if (isActiveSubagentStatus(status)) return theme.muted;
  if (status === "failed") return theme.danger;
  if (status === "completed") return theme.done;
  return theme.muted;
}

function elapsedLabel(
  timing: Pick<ThreadSubagentOverviewRow, "status" | "startedAt" | "completedAt">,
  nowMs: number,
  resolve: MessageResolver,
): string | null {
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: timing.status,
      startedAt: timing.startedAt === null ? null : DateTime.formatIso(timing.startedAt),
      completedAt: timing.completedAt === null ? null : DateTime.formatIso(timing.completedAt),
    },
    nowMs,
  );
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, resolve);
}

/** apps/mobile's SubagentStopButton: interrupts the agent, or stops its whole workflow. */
function StopButton(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: Subagent | null;
  readonly childThreadId?: ThreadId | null;
  readonly childShell?: OrchestrationV2ThreadShell | null;
  readonly active?: boolean;
  readonly stopTarget?: OverviewSubagentStopTarget | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const target =
    props.stopTarget !== undefined
      ? props.stopTarget
      : resolveOverviewSubagentStopTarget({
          subagent: props.subagent,
          childThreadId: props.childThreadId ?? props.subagent?.childThreadId ?? null,
          childShell: props.childShell ?? null,
          active: props.active ?? false,
        });
  const canStopWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const canInterrupt = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const [phase, setPhase] = useState<"idle" | "confirming" | "stopping">("idle");
  const workflow = target?.kind === "workflow";
  if (target === null || !(workflow ? canStopWorkflow : canInterrupt)) return null;
  const busy = phase !== "idle";
  const label =
    props.subagent !== null
      ? agentTitle(props.subagent, m)
      : props.childShell?.title?.trim() || m(msg("Subagent"));
  const stop = async () => {
    if (phase !== "idle") return;
    setPhase("confirming");
    try {
      const confirmed = await confirmAction({
        title: workflow ? m(msg("Stop workflow?")) : m(msg("Stop agent?")),
        message: workflow
          ? m(msg`Every running agent in ${{ label }} stops.`)
          : m(msg`Stop ${{ label }}?`),
        actionTitle: m(msg({ context: "verb, confirm button" })`Stop`),
        destructive: true,
      });
      if (!confirmed) return;
      setPhase("stopping");
      const result =
        target.kind === "workflow"
          ? await runAtomCommand(appAtomRegistry, orchestrationEnvironment.stopWorkflow, {
              environmentId: props.environmentId,
              input: target.input,
            })
          : await runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, {
              environmentId: props.environmentId,
              input: target.input,
            });
      if (result._tag === "Failure") {
        void showAlert(
          workflow ? mNow(msg("Could not stop workflow")) : mNow(msg("Could not stop agent")),
          "",
        );
      }
    } finally {
      setPhase("idle");
    }
  };
  return (
    <Pressable
      onPress={() => {
        if (!busy) void stop();
      }}
      layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <View
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{
          background: theme.dangerBackground,
          cornerRadius: 16,
          opacity: busy ? 0.4 : 1,
        }}
      >
        <Icon name="stop.fill" size={12} color={theme.danger} />
      </View>
    </Pressable>
  );
}

function AgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly row: ThreadSubagentOverviewRow;
  readonly target: SubagentThreadTarget | null;
  readonly nowMs: number;
  readonly onOpen: (target: SubagentThreadTarget, title: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { row, target } = props;
  const title = rowTitle(row, m);
  const color = toneColor(theme, row.status);
  const detail = row.subagent === null ? null : subagentDetailPreview(row.subagent);
  const elapsed = elapsedLabel(row, props.nowMs, m);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const driver =
    row.subagent?.driver ??
    (row.childShell === null
      ? undefined
      : providers.find((candidate) => candidate.instanceId === row.childShell?.providerInstanceId)
          ?.driver);
  const body = (
    <View layout={{ flexDirection: "row", gap: 12, paddingTop: 14, paddingBottom: 14 }}>
      {row.depth > 0 ? <View layout={{ width: 1 }} style={{ background: theme.border }} /> : null}
      <View layout={{ paddingTop: 2 }}>
        {driver === undefined ? (
          <Icon name="cpu" size={16} color={theme.iconMuted} />
        ) : (
          <ProviderIcon driver={driver} size={16} />
        )}
      </View>
      <View layout={{ flex: 1, gap: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          >
            {title}
          </Text>
          <Text fontSize={12} fontWeight="medium" color={color}>
            {summarizeSubagentStatuses([row.status], m)}
          </Text>
          {row.subagent?.remoteChild === undefined ? null : (
            <Text
              fontSize={12}
              color={theme.muted}
              numberOfLines={1}
              iosRenderer="label"
              layout={{ flexShrink: 1 }}
            >
              {m(msg`on ${{ label: row.subagent.remoteChild.label }}`)}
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
            color={row.status === "failed" ? theme.danger : theme.muted}
            numberOfLines={3}
          >
            {detail}
          </Text>
        )}
      </View>
    </View>
  );
  return (
    <View layout={{ paddingLeft: row.depth > 0 ? Math.min(row.depth, 4) * 16 : 0 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <View layout={{ flex: 1 }}>
          {target === null ? (
            body
          ) : (
            <Pressable onPress={() => props.onOpen(target, title)}>{body}</Pressable>
          )}
        </View>
        <StopButton
          environmentId={props.environmentId}
          subagent={row.rawSubagent ?? row.subagent}
          childThreadId={row.childThreadId}
          childShell={row.childShell}
          active={row.active}
          stopTarget={row.stopTarget}
        />
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
    </View>
  );
}

/** apps/mobile's ThreadAgentsSheet: all subagents across turns, nested children, opening threads, with Stop. */
export interface ThreadAgentsInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenBrowser: () => void;
  readonly onOpenDevice: () => void;
}

export function ThreadAgentsScreen(props?: { readonly inspector?: ThreadAgentsInspectorProps }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["ThreadAgents"];
  const inspector = props?.inspector;
  const inspectorPane = useInspectorPane();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const threadId = inspector?.threadId ?? routeParams.threadId;
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId,
    threadId,
  }));
  useMountThreadFamily(threadRef, "sheet");

  const subagentsSource = useAtomValue(environmentThreadDetails.subagentsSourceAtom(threadRef));
  const descendantShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  const sideChats = useAtomValue(environmentThreadShells.sideChatsAtom(threadRef));
  const childRequests = useAtomValue(environmentThreadShells.childThreadInputsAtom(threadRef));
  const hasBackgroundWork = useAtomValue(
    environmentThreadShells.threadShellAtom(threadRef),
    (shell) => (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const guestShare = useThreadGuestShare(threadRef);
  const browserEnabled = useServerBrowserEnabled(environmentId);
  const browserCount = useThreadServerBrowserTabCount({ ...threadRef, enabled: browserEnabled });
  const deviceEnabled = useDeviceSupportEnabled(environmentId);
  const deviceCount = useThreadDevicePreviewCount({ ...threadRef, enabled: deviceEnabled });
  const hasPreviews = browserCount > 0 || deviceCount > 0;
  const overview = useMemo(
    () =>
      deriveThreadSubagentsOverview({
        currentThreadId: threadRef.threadId,
        projection: subagentsSource,
        shells: descendantShells,
        resolve: m,
      }),
    [descendantShells, m, subagentsSource, threadRef.threadId],
  );
  const unlistedRequests = childRequests.filter(
    (child) =>
      !sideChats.some(
        (chat) => chat.environmentId === child.environmentId && chat.id === child.id,
      ) &&
      !overview.rows.some(
        (row) =>
          (environmentId === child.environmentId && row.childThreadId === child.id) ||
          (row.subagent?.remoteChild?.environmentId === child.environmentId &&
            row.subagent.remoteChild.threadId === child.id),
      ),
  );
  const reachSubagents = useMemo(
    () => [
      ...overview.rows.flatMap((row) => (row.subagent === null ? [] : [row.subagent])),
      ...[...overview.workflowMemberDescendants.values()].flatMap((descendants) =>
        descendants.flatMap((row) => (row.subagent === null ? [] : [row.subagent])),
      ),
    ],
    [overview.rows, overview.workflowMemberDescendants],
  );
  const reach = useLinkedThreadReach(threadRef.environmentId, reachSubagents);
  const live = overview.liveCount > 0;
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
          fromAgents: true,
        });
        return;
      }
      const linkedParams = {
        viaEnvironmentId: target.linked.viaEnvironmentId,
        environmentId: target.environmentId,
        threadId: target.threadId,
        label: target.linked.label,
        title,
      };
      if (inspector !== undefined && inspectorPane?.presentedInSheet) {
        inspectorPane.closeAndRun(() => navigation.push("LinkedThread", linkedParams));
        return;
      }
      navigation.push("LinkedThread", linkedParams);
      return;
    }
    if (openInspectorPreview !== null) {
      openInspectorPreview({
        type: "thread",
        environmentId: target.environmentId,
        threadId: target.threadId,
        title,
        fromAgents: true,
      });
      return;
    }
    const threadParams = {
      environmentId: target.environmentId,
      threadId: target.threadId,
      title,
      subtitle: "",
    };
    if (inspector !== undefined && inspectorPane?.presentedInSheet) {
      inspectorPane.closeAndRun(() => navigation.push("Thread", threadParams));
      return;
    }
    if (inspector === undefined) {
      // Replace the ThreadAgents formSheet so the child thread opens on the main stack, not inside the sheet.
      navigation.replace("Thread", threadParams);
      return;
    }
    navigation.push("Thread", threadParams);
  };

  const resolveRowTarget = (row: ThreadSubagentOverviewRow): SubagentThreadTarget | null => {
    if (row.subagent !== null) {
      return subagentThreadTarget(
        row.subagent,
        threadRef.environmentId,
        reach.ownConnection,
        reach.isLinked,
      );
    }
    return row.childThreadId === null
      ? null
      : { environmentId: threadRef.environmentId, threadId: row.childThreadId };
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {inspector === undefined ? null : (
        <NavigationBar title={{ text: m(msg("Thread activity")) }} />
      )}
      <ScrollPage paddingHorizontal={20} paddingBottom={24}>
        {overview.rows.length > 0 ? (
          <Text fontSize={12} color={theme.muted} layout={{ paddingTop: 16 }}>
            {m(msg("Agents"))}
          </Text>
        ) : null}
        {overview.rows.length === 0 &&
        sideChats.length === 0 &&
        childRequests.length === 0 &&
        !hasPreviews &&
        !guestShare &&
        !hasBackgroundWork ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("No agents yet"))}
          </Text>
        ) : (
          overview.rows.map((row) =>
            row.workflowGroup !== null && row.subagent !== null ? (
              <ThreadWorkflowGroup
                key={row.key}
                environmentId={threadRef.environmentId}
                subagent={row.rawSubagent ?? row.subagent}
                group={row.workflowGroup}
                memberDescendants={overview.workflowMemberDescendants}
                renderDescendant={(descendant) => (
                  <View key={descendant.key} layout={{ paddingLeft: 14, paddingRight: 14 }}>
                    <AgentRow
                      environmentId={threadRef.environmentId}
                      row={descendant}
                      target={resolveRowTarget(descendant)}
                      nowMs={nowMs}
                      onOpen={open}
                    />
                  </View>
                )}
                stopButton={
                  <StopButton
                    environmentId={threadRef.environmentId}
                    subagent={row.rawSubagent ?? row.subagent}
                    stopTarget={row.stopTarget}
                  />
                }
                onOpen={(childThreadId: ThreadId, title: string) =>
                  open({ environmentId: threadRef.environmentId, threadId: childThreadId }, title)
                }
              />
            ) : (
              <AgentRow
                key={row.key}
                environmentId={threadRef.environmentId}
                row={row}
                target={resolveRowTarget(row)}
                nowMs={nowMs}
                onOpen={open}
              />
            ),
          )
        )}
        {unlistedRequests.map((child) => (
          <Button
            key={`${child.environmentId}:${child.id}`}
            label={
              child.hasPendingApprovals
                ? m(msg`Open approval from ${{ title: child.title }}`)
                : m(msg`Open question from ${{ title: child.title }}`)
            }
            tone="text"
            onPress={() =>
              open({ environmentId: child.environmentId, threadId: child.id }, child.title)
            }
          />
        ))}
        <ThreadSideChatsSection
          sideChats={sideChats}
          onOpen={(threadId, title) => open({ environmentId, threadId }, title)}
        />
        {hasPreviews ? (
          <View layout={{ alignItems: "flex-start", paddingTop: 16 }}>
            <Text fontSize={12} color={theme.muted}>
              {m(msg("Previews"))}
            </Text>
            {browserCount > 0 ? (
              <Button
                label={m(msg("View browser"))}
                icon="globe"
                tone="text"
                onPress={
                  inspector?.onOpenBrowser ??
                  (() => navigation.push("ThreadBrowserPreview", threadRef))
                }
              />
            ) : null}
            {deviceCount > 0 ? (
              <Button
                label={m(msg("View device"))}
                icon="iphone"
                tone="text"
                onPress={
                  inspector?.onOpenDevice ??
                  (() => navigation.push("ThreadDevicePreview", threadRef))
                }
              />
            ) : null}
          </View>
        ) : null}
        <ThreadGuestShareBar threadRef={threadRef} canOperateThread={canOperate} />
        <BackgroundWorkLine threadRef={threadRef} canOperate={canOperate} />
      </ScrollPage>
    </View>
  );
}
