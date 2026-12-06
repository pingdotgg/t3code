import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  applyOptimisticThreadUpdates,
  type OptimisticThreadShellUpdate,
} from "@t3tools/client-runtime/state/threads";
import { relativeTime } from "@t3tools/client-runtime/state/thread-list";
import {
  buildWorkflowFeed,
  buildWorkflowTimeline,
  canToggleWorkflowThreadSidebar,
  workflowRunChildren,
  isOwnWorkflowAnswer,
  workflowAgentSummary,
  workflowAnswer,
  workflowChip,
  workflowWithdrawal,
  type WorkflowBeat,
  type WorkflowRunNode,
  type WorkflowRunTone,
} from "@t3tools/client-runtime/workflows";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type WorkflowRunDetail,
} from "@t3tools/contracts";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState, type ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { environmentSession, serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "../../state/threads.ts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { Button } from "../../ui/Button.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

/** apps/mobile's reportFailure: a failed command's error in an alert; interruptions stay quiet. */
export function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  void showAlert(title, String(squashAtomCommandFailure(result)));
}

/** apps/mobile's formatEnvironmentQueryError: what a failed read says. */
export function workflowQueryError(cause: Cause.Cause<unknown>, resolve: MessageResolver): string {
  if (Cause.hasInterruptsOnly(cause)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : resolve(msg("The environment request failed."));
}

/** Markdown's emphasis marks, which plain text would show as asterisks and backticks. */
export const plain = (text: string) => text.replace(/\*\*|__|`/g, "");

/** apps/mobile's WORKFLOW_TONE_CLASS. */
export function workflowToneColor(theme: Theme, tone: WorkflowRunTone): string {
  switch (tone) {
    case "input":
      return theme.warningForeground;
    case "failed":
      return theme.danger;
    case "working":
      return theme.primary;
    default:
      return theme.muted;
  }
}

/** apps/mobile's WorkflowChip: the same few colours every time for one workflow. */
export function WorkflowChip(props: { readonly name: string }) {
  const theme = useTheme();
  const chip = workflowChip(props.name);
  const tones = [
    { surface: themeColorWithAlpha(theme.primary, 0.15), text: theme.primary },
    { surface: themeColorWithAlpha(theme.warningBackground, 0.2), text: theme.warningForeground },
    { surface: themeColorWithAlpha(theme.dangerBackground, 0.15), text: theme.danger },
    { surface: theme.subtleStrong, text: theme.secondary },
    { surface: themeColorWithAlpha(theme.foreground, 0.1), text: theme.foreground },
  ];
  const tone = tones[chip.tone % tones.length] ?? tones[0]!;
  return (
    <View
      layout={{ width: 24, height: 20, alignItems: "center", justifyContent: "center" }}
      style={{ background: tone.surface, cornerRadius: 6 }}
    >
      <Text fontSize={10} fontWeight="bold" color={tone.text}>
        {chip.letters}
      </Text>
    </View>
  );
}

/** apps/mobile's RelativeTime as text; the screens re-render with every change to their run. */
export function timeAgo(timestamp: string, resolve: MessageResolver): string {
  return relativeTime(timestamp, Date.now(), resolve);
}

export function Card(props: { readonly tone?: "input" | "failed"; readonly children: ReactNode }) {
  const theme = useTheme();
  const colors =
    props.tone === "input"
      ? { background: theme.warningBackground, border: theme.warningBorder }
      : props.tone === "failed"
        ? {
            background: themeColorWithAlpha(theme.dangerBackground, 0.05),
            border: theme.dangerBorder,
          }
        : { background: theme.card, border: theme.border };
  return (
    <View
      layout={{ gap: 8, padding: 16, borderWidth: 1 }}
      style={{ background: colors.background, borderColor: colors.border, cornerRadius: 16 }}
    >
      {props.children}
    </View>
  );
}

export function Facts(props: {
  readonly facts: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}) {
  const theme = useTheme();
  if (props.facts.length === 0) return null;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {props.facts.map((fact) => (
        <View
          key={fact.label}
          layout={{
            flexDirection: "row",
            gap: 4,
            flexShrink: 1,
            paddingLeft: 8,
            paddingRight: 8,
            paddingTop: 4,
            paddingBottom: 4,
          }}
          style={{ background: theme.subtle, cornerRadius: 6 }}
        >
          <Text fontSize={12} color={theme.muted}>
            {fact.label}
          </Text>
          <Text
            fontSize={12}
            fontWeight="medium"
            color={theme.foreground}
            layout={{ flexShrink: 1 }}
          >
            {fact.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** This device's session on `environmentId`: an answer it gave reads as yours. */
export function useWorkflowSessionId(environmentId: EnvironmentId): string | null {
  return useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    (result) => AsyncResult.getOrElse(result, () => null)?.sessionId ?? null,
  );
}

const NO_LINK_NAMES = Atom.make(AsyncResult.initial<{ readonly links: [] }>());

/** How a step's thread opens: in this app's own connection, or read-only through a link. */
export type WorkflowThreadOpen =
  | { readonly kind: "direct"; readonly ref: ScopedThreadRef }
  | {
      readonly kind: "linked";
      readonly ref: ScopedThreadRef;
      readonly viaEnvironmentId: EnvironmentId;
      readonly label: string;
    };

/**
 * apps/mobile's useWorkflowThreadOpener: how this device opens a step's thread from a run on
 * `environmentId`: directly where it is paired, else read-only through the run's environment when
 * that links to it. Null where it can do neither.
 */
export function useWorkflowThreadTarget(environmentId: EnvironmentId) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const offered = offersLinkedEnvironments(presentations.get(environmentId)?.serverConfig);
  const names = useAtomValue(
    offered ? peerLinkEnvironment.names({ environmentId, input: {} }) : NO_LINK_NAMES,
  );
  const links = AsyncResult.getOrElse(names, () => null)?.links ?? [];
  return (thread: NonNullable<WorkflowBeat["thread"]>): WorkflowThreadOpen | null => {
    const ref = scopeThreadRef(
      thread.environmentId === null ? environmentId : EnvironmentId.make(thread.environmentId),
      ThreadId.make(thread.threadId),
    );
    const own = presentations.get(ref.environmentId);
    const link = links.find((candidate) => candidate.environmentId === ref.environmentId);
    const how = resolveLinkedThreadOpen({
      environmentId: ref.environmentId,
      viaEnvironmentId: environmentId,
      own: own && { connected: own.connection.phase === "connected" },
      linked: link !== undefined,
    });
    if (how === "unavailable") return null;
    if (how === "linked" && link !== undefined) {
      return { kind: "linked", ref, viaEnvironmentId: environmentId, label: link.label };
    }
    return { kind: "direct", ref };
  };
}

const NO_SHELL = Atom.make(null);
const NO_FAMILY_THREAD = Atom.make<OrchestrationV2ThreadShell | null>(null);
const NO_PENDING_THREAD_UPDATES = Atom.make<ReadonlyArray<OptimisticThreadShellUpdate>>([]);

function WorkflowStepSidebarButton(props: {
  readonly environmentId: EnvironmentId;
  readonly thread: NonNullable<WorkflowBeat["thread"]>;
}) {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const ref = scopeThreadRef(
    props.thread.environmentId === null
      ? props.environmentId
      : EnvironmentId.make(props.thread.environmentId),
    ThreadId.make(props.thread.threadId),
  );
  const connected = presentations.get(ref.environmentId)?.connection.phase === "connected";
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(ref.environmentId));
  const supportsPromotion = serverConfig?.environment.capabilities.threadWorkflowPromotion === true;
  const shell = useAtomValue(connected ? environmentThreadShells.threadShellAtom(ref) : NO_SHELL);
  // The shell can omit older settled threads; their family read still carries the row.
  const rawFamilyThread = useAtomValue(
    connected && supportsPromotion && shell === null
      ? threadFamilies.familyThreadAtom(ref.environmentId, ref.threadId)
      : NO_FAMILY_THREAD,
  );
  const pendingUpdates = useAtomValue(
    rawFamilyThread !== null
      ? threadEnvironment.pendingThreadUpdatesAtom(ref.environmentId, ref.threadId)
      : NO_PENDING_THREAD_UPDATES,
  );
  const thread = shell ?? applyOptimisticThreadUpdates(rawFamilyThread, pendingUpdates);
  const canOperate = useEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope);

  if (
    !connected ||
    !canToggleWorkflowThreadSidebar(thread, serverConfig?.environment.capabilities)
  ) {
    return null;
  }

  const listed = thread.lineage.workflowStep !== true;
  const toggle = async () => {
    if (pending || !canOperate) return;
    const fromFamily = shell === null;
    setPending(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.setWorkflowListed,
      { environmentId: ref.environmentId, input: { threadId: ref.threadId, listed: !listed } },
      { reportFailure: false },
    );
    if (result._tag === "Success" && fromFamily) {
      threadFamilies.refresh(appAtomRegistry, ref.environmentId, ref.threadId);
    }
    setPending(false);
    reportFailure(m(msg("Could not update sidebar visibility")), result);
  };

  return (
    <Button
      compact
      tone="secondary"
      disabled={!canOperate || pending}
      label={listed ? m(msg("Hide from sidebar")) : m(msg("Show in sidebar"))}
      onPress={() => void toggle()}
    />
  );
}

/** apps/mobile's BeatCard: all of one step, as its sheet shows it. */
export function BeatCard(props: {
  readonly environmentId: EnvironmentId;
  readonly beat: WorkflowBeat;
  readonly sessionId: string | null;
  /** Null where this device cannot open the step's thread. */
  readonly onOpenThread: (() => void) | null;
  readonly onOpenRun: (runId: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { beat } = props;
  const opener = props.onOpenThread;
  const child = beat.childRun;
  const summary = workflowAgentSummary(beat);
  const answer = beat.kind === "ask" ? workflowAnswer(beat.result) : null;
  const withdrawal = beat.kind === "ask" ? workflowWithdrawal(beat.result) : null;
  const running = beat.status === "running";
  const answeredAt = answer?.answeredAt ?? null;
  return (
    <Card>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {/* The sheet's title names the step. */}
        <View layout={{ flex: 1 }} />
        <Text fontSize={12} color={beat.status === "failed" ? theme.danger : theme.muted}>
          {running
            ? m(msg({ context: "workflow step status" })`Working`)
            : beat.status === "failed"
              ? m(msg({ context: "workflow step status" })`Failed`)
              : m(msg({ context: "workflow step status" })`Done`)}
        </Text>
      </View>
      {answer === null ? null : (
        <Text fontSize={14} color={theme.foreground}>
          {answer.reason === null
            ? m(msg`Answered ${{ choice: answer.choice }}`)
            : m(msg`Answered ${{ choice: answer.choice }}: ${{ reason: answer.reason }}`)}
        </Text>
      )}
      {answer === null || answeredAt === null ? null : (
        <Text fontSize={12} color={theme.muted}>
          {isOwnWorkflowAnswer(answer, props.sessionId)
            ? m(msg`by you, ${{ time: timeAgo(answeredAt, m) }}`)
            : answer.answeredBy === null
              ? m(msg`answered ${{ time: timeAgo(answeredAt, m) }}`)
              : m(msg`by ${{ who: answer.answeredBy }}, ${{ time: timeAgo(answeredAt, m) }}`)}
        </Text>
      )}
      {withdrawal === null ? null : (
        <Text fontSize={14} color={theme.foreground}>
          {withdrawal.reason === null
            ? m(msg`Withdrawn by ${{ by: withdrawal.by }}.`)
            : m(msg`Withdrawn by ${{ by: withdrawal.by }}: ${{ reason: withdrawal.reason }}`)}
        </Text>
      )}
      {child === null ? null : (
        <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
          {child.title}
        </Text>
      )}
      {summary.said === null ? null : (
        <Text fontSize={14} color={theme.foreground}>
          {plain(summary.said)}
        </Text>
      )}
      {beat.status === "failed" && beat.detail !== null ? (
        <Text fontSize={14} color={theme.danger}>
          {beat.detail}
        </Text>
      ) : null}
      {answer === null ? <Facts facts={summary.facts} /> : null}
      {opener === null && child === null ? null : (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 4 }}>
          {opener === null ? null : (
            <Button
              compact
              label={
                running
                  ? m(msg("Watch live"))
                  : m(msg({ context: "button, opens the agent's conversation" })`Transcript`)
              }
              onPress={opener}
            />
          )}
          {opener === null || beat.thread === null ? null : (
            <WorkflowStepSidebarButton
              key={`${beat.thread.environmentId ?? props.environmentId}:${beat.thread.threadId}`}
              environmentId={props.environmentId}
              thread={beat.thread}
            />
          )}
          {child === null ? null : (
            <Button
              compact
              label={m(msg("Open run"))}
              onPress={() => props.onOpenRun(child.runId)}
            />
          )}
        </View>
      )}
    </Card>
  );
}

/**
 * A run's steps in the order they are read. The clock is the run's own: a finished step's times
 * are fixed, and one under way ends at the run's last change, which is exact enough for an order.
 */
export const workflowRunFeedOf = (
  node: WorkflowRunNode,
  detail: Pick<WorkflowRunDetail, "steps" | "children">,
) =>
  buildWorkflowFeed(
    buildWorkflowTimeline({
      run: node.run,
      steps: detail.steps,
      children: workflowRunChildren(node, detail),
      nowMs: Date.parse(node.run.updatedAt),
    }),
  );

/** The page title for a run: its workflow's name, else "Run". */
export const workflowRunTitle = (workflow: string | undefined, resolve: MessageResolver) =>
  workflow ?? resolve(msg({ context: "noun, page title for one workflow run" })`Run`);
