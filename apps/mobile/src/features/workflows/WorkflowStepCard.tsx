import {
  buildWorkflowFeed,
  buildWorkflowTimeline,
  workflowRunChildren,
  workflowAgentSummary,
  isOwnWorkflowAnswer,
  workflowAnswer,
  workflowWithdrawal,
  type WorkflowBeat,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import {
  answeredAgo,
  answeredByAgo,
  answeredByYouAgo,
} from "@t3tools/client-runtime/relative-time";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import {
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
  type WorkflowRunDetail,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  atomCommandFailureMessage,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { getMessages, useGT } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";

export function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  void getMessages().then((m) => {
    Dialog.alert(title, atomCommandFailureMessage(result, m));
  });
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
    const ref = workflowThreadRef(environmentId, thread);
    const own = presentationById.get(ref.environmentId);
    return workflowThreadAction({
      viaEnvironmentId: environmentId,
      ref,
      own: own && { connected: own.connection.phase === "connected" },
      label: linkedEnvironments.get(ref.environmentId),
      openDirect,
      openLinkedRead,
      options,
    });
  };
}

const NO_CONNECTION_PHASE_ATOM = Atom.make<undefined>(undefined);

/**
 * `useWorkflowThreadOpener` for the one thread a step shows. It watches only that thread's
 * environment, and none when the thread is on the run's own environment.
 */
export function useWorkflowStepThreadOpener(
  environmentId: EnvironmentId,
  thread: WorkflowBeat["thread"],
  openDirect: (thread: ScopedThreadRef) => void,
  options?: { readonly replace?: boolean },
): (() => void) | null {
  const ref = thread === null ? null : workflowThreadRef(environmentId, thread);
  const other = ref === null || ref.environmentId === environmentId ? null : ref.environmentId;
  const connected = useAtomValue(
    other === null ? NO_CONNECTION_PHASE_ATOM : environmentPresentations.connectionPhaseAtom(other),
    (phase) => (phase === undefined ? undefined : phase === "connected"),
  );
  const linkedEnvironments = useLinkedEnvironments(
    other === null || connected === true ? null : environmentId,
  );
  const openLinkedRead = useOpenLinkedThreadRead();
  if (ref === null) return null;
  return workflowThreadAction({
    viaEnvironmentId: environmentId,
    ref,
    own: connected === undefined ? undefined : { connected },
    label: linkedEnvironments.get(ref.environmentId),
    openDirect,
    openLinkedRead,
    options,
  });
}

function workflowThreadRef(
  environmentId: EnvironmentId,
  thread: NonNullable<WorkflowBeat["thread"]>,
): ScopedThreadRef {
  return scopeThreadRef(
    thread.environmentId === null ? environmentId : EnvironmentId.make(thread.environmentId),
    ThreadId.make(thread.threadId),
  );
}

function workflowThreadAction(input: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly ref: ScopedThreadRef;
  readonly own: { readonly connected: boolean } | undefined;
  readonly label: string | undefined;
  readonly openDirect: (thread: ScopedThreadRef) => void;
  readonly openLinkedRead: ReturnType<typeof useOpenLinkedThreadRead>;
  readonly options: { readonly replace?: boolean } | undefined;
}): (() => void) | null {
  const { viaEnvironmentId, ref, label } = input;
  const open = resolveLinkedThreadOpen({
    environmentId: ref.environmentId,
    viaEnvironmentId,
    own: input.own,
    linked: label !== undefined,
  });
  if (open === "unavailable") return null;
  if (open === "linked" && label !== undefined) {
    return () => input.openLinkedRead(ref, { viaEnvironmentId, label }, null, input.options);
  }
  return () => input.openDirect(ref);
}

/** All of one step, as its sheet shows it: what it said, its facts, and where to read more. */
export function BeatCard(props: {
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
          <RelativeTime
            timestamp={answer.answeredAt}
            sentence={
              isOwnWorkflowAnswer(answer, props.sessionId)
                ? answeredByYouAgo
                : answer.answeredBy === null
                  ? answeredAgo
                  : answeredByAgo(answer.answeredBy)
            }
          />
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
        <View className="flex-row gap-2 pt-1">
          {thread === null ? null : (
            <Button
              size="compact"
              label={
                running
                  ? gt`Watch live`
                  : gt({ context: "button, opens the agent's conversation" })`Transcript`
              }
              onPress={() => opener?.(thread)}
            />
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
