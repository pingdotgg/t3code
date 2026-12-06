import { useAtomValue } from "@effect/atom-react";
import {
  buildWorkflowFeed,
  buildWorkflowTimeline,
  canToggleWorkflowThreadSidebar,
  workflowRunChildren,
  workflowAgentSummary,
  isOwnWorkflowAnswer,
  workflowAnswer,
  workflowWithdrawal,
  type WorkflowBeat,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type WorkflowRunDetail,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  applyOptimisticThreadUpdates,
  type OptimisticThreadShellUpdate,
} from "@t3tools/client-runtime/state/threads";
import { Atom } from "effect/reactivity";
import { T, Var, useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment, threadFamilies } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";

export function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  Dialog.alert(title, String(squashAtomCommandFailure(result)));
}

/** Markdown's emphasis marks, which plain text would show as asterisks and backticks. */
export const plain = (text: string) => text.replace(/\*\*|__|`/g, "");

export function Card(props: { readonly tone?: "input" | "failed"; readonly children: ReactNode }) {
  return (
    <View
      className={cn(
        "gap-2 rounded-2xl border p-4",
        props.tone === "input"
          ? "border-warning-border bg-warning"
          : props.tone === "failed"
            ? "border-danger-border bg-danger/5"
            : "border-border bg-card",
      )}
    >
      {props.children}
    </View>
  );
}

export function Facts(props: {
  readonly facts: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}) {
  if (props.facts.length === 0) return null;
  return (
    <View className="flex-row flex-wrap gap-1.5">
      {props.facts.map((fact) => (
        <View key={fact.label} className="max-w-full flex-row gap-1 rounded-md bg-subtle px-2 py-1">
          <Text className="text-xs text-foreground-muted">{fact.label}</Text>
          <Text className="shrink font-t3-medium text-xs text-foreground">{fact.value}</Text>
        </View>
      ))}
    </View>
  );
}

/**
 * How this device opens a step's thread from a run on `environmentId`: directly where it is paired,
 * else read-only through the run's environment when that links to it. Null where it can do neither.
 */
export function useWorkflowThreadOpener(
  environmentId: EnvironmentId,
  openDirect: (thread: ScopedThreadRef) => void,
  options?: { readonly replace?: boolean },
) {
  const { presentationById } = useEnvironments();
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const openLinkedRead = useOpenLinkedThreadRead();
  return (thread: NonNullable<WorkflowBeat["thread"]>): (() => void) | null => {
    const ref = scopeThreadRef(
      thread.environmentId === null ? environmentId : EnvironmentId.make(thread.environmentId),
      ThreadId.make(thread.threadId),
    );
    const own = presentationById.get(ref.environmentId);
    const label = linkedEnvironments.get(ref.environmentId);
    const open = resolveLinkedThreadOpen({
      environmentId: ref.environmentId,
      viaEnvironmentId: environmentId,
      own: own && { connected: own.connection.phase === "connected" },
      linked: label !== undefined,
    });
    if (open === "unavailable") return null;
    if (open === "linked" && label !== undefined) {
      return () => openLinkedRead(ref, { viaEnvironmentId: environmentId, label }, null, options);
    }
    return () => openDirect(ref);
  };
}

const NO_FAMILY_THREAD = Atom.make<OrchestrationV2ThreadShell | null>(null);
const NO_PENDING_THREAD_UPDATES = Atom.make<ReadonlyArray<OptimisticThreadShellUpdate>>([]);

function WorkflowStepSidebarButton(props: {
  readonly environmentId: EnvironmentId;
  readonly thread: NonNullable<WorkflowBeat["thread"]>;
}) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const { presentationById } = useEnvironments();
  const ref = scopeThreadRef(
    props.thread.environmentId === null
      ? props.environmentId
      : EnvironmentId.make(props.thread.environmentId),
    ThreadId.make(props.thread.threadId),
  );
  const connected = presentationById.get(ref.environmentId)?.connection.phase === "connected";
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(ref.environmentId));
  const supportsPromotion = serverConfig?.environment.capabilities.threadWorkflowPromotion === true;
  const shell = useThreadShell(connected ? ref : null);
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
  const setWorkflowListed = useAtomCommand(threadEnvironment.setWorkflowListed, {
    reportFailure: false,
  });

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
    const result = await setWorkflowListed({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, listed: !listed },
    });
    if (result._tag === "Success" && fromFamily) {
      threadFamilies.refresh(appAtomRegistry, ref.environmentId, ref.threadId);
    }
    setPending(false);
    reportFailure(gt`Could not update sidebar visibility`, result);
  };

  return (
    <Button
      size="compact"
      tone="secondary"
      disabled={!canOperate || pending}
      label={listed ? gt`Hide from sidebar` : gt`Show in sidebar`}
      onPress={() => void toggle()}
    />
  );
}

/** All of one step, as its sheet shows it: what it said, its facts, and where to read more. */
export function BeatCard(props: {
  readonly environmentId: EnvironmentId;
  readonly beat: WorkflowBeat;
  /** This device's session on the run's environment: an answer it gave reads as yours. */
  readonly sessionId: string | null;
  /** Null where this device cannot open the step's thread. */
  readonly onOpenThread: ((thread: NonNullable<WorkflowBeat["thread"]>) => void) | null;
  readonly onOpenRun: (runId: string) => void;
}) {
  const { beat } = props;
  const opener = props.onOpenThread;
  const thread = opener === null ? null : beat.thread;
  const child = beat.childRun;
  const summary = workflowAgentSummary(beat);
  const answer = beat.kind === "ask" ? workflowAnswer(beat.result) : null;
  const withdrawal = beat.kind === "ask" ? workflowWithdrawal(beat.result) : null;
  const running = beat.status === "running";
  const gt = useGT();
  return (
    <Card>
      <View className="flex-row items-center gap-2">
        {/* The sheet's title names the step. */}
        <View className="flex-1" />
        <Text
          className={cn(
            "text-xs",
            beat.status === "failed" ? "text-danger-foreground" : "text-foreground-muted",
          )}
        >
          {running
            ? gt({ context: "workflow step status" })`Working`
            : beat.status === "failed"
              ? gt({ context: "workflow step status" })`Failed`
              : gt({ context: "workflow step status" })`Done`}
        </Text>
      </View>
      {answer === null ? null : (
        <Text className="text-sm text-foreground">
          {answer.reason === null
            ? gt`Answered ${{ choice: answer.choice }}`
            : gt`Answered ${{ choice: answer.choice }}: ${{ reason: answer.reason }}`}
        </Text>
      )}
      {answer?.answeredAt == null ? null : (
        <Text className="text-xs text-foreground-muted">
          {isOwnWorkflowAnswer(answer, props.sessionId) ? (
            <T>
              by you,{" "}
              <Var>
                <RelativeTime timestamp={answer.answeredAt} />
              </Var>
            </T>
          ) : answer.answeredBy === null ? (
            <T>
              answered{" "}
              <Var>
                <RelativeTime timestamp={answer.answeredAt} />
              </Var>
            </T>
          ) : (
            <T>
              by <Var>{answer.answeredBy}</Var>,{" "}
              <Var>
                <RelativeTime timestamp={answer.answeredAt} />
              </Var>
            </T>
          )}
        </Text>
      )}
      {withdrawal === null ? null : (
        <Text className="text-sm text-foreground">
          {withdrawal.reason === null
            ? gt`Withdrawn by ${{ by: withdrawal.by }}.`
            : gt`Withdrawn by ${{ by: withdrawal.by }}: ${{ reason: withdrawal.reason }}`}
        </Text>
      )}
      {child === null ? null : (
        <Text className="text-sm text-foreground-secondary" numberOfLines={2}>
          {child.title}
        </Text>
      )}
      {summary.said === null ? null : (
        <Text className="text-sm text-foreground">{plain(summary.said)}</Text>
      )}
      {beat.status === "failed" && beat.detail !== null ? (
        <Text className="text-sm text-danger-foreground">{beat.detail}</Text>
      ) : null}
      {answer === null ? <Facts facts={summary.facts} /> : null}
      {thread === null && child === null ? null : (
        <View className="flex-row flex-wrap gap-2 pt-1">
          {thread === null ? null : (
            <>
              <Button
                size="compact"
                label={
                  running
                    ? gt`Watch live`
                    : gt({ context: "button, opens the agent's conversation" })`Transcript`
                }
                onPress={() => opener?.(thread)}
              />
              <WorkflowStepSidebarButton
                key={`${thread.environmentId ?? props.environmentId}:${thread.threadId}`}
                environmentId={props.environmentId}
                thread={thread}
              />
            </>
          )}
          {child === null ? null : (
            <Button
              size="compact"
              label={gt`Open run`}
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
