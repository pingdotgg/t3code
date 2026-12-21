import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import {
  isAtomCommandInterrupted,
  atomCommandFailureMessage,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  answeredAgo,
  answeredByAgo,
  answeredByYouAgo,
  formatRelativeTimeSentence,
} from "@t3tools/client-runtime/relative-time";
import {
  buildWorkflowFeed,
  buildWorkflowTimeline,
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
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
  type WorkflowRunDetail,
} from "@t3tools/contracts";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { environmentSession } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

/** apps/mobile's reportFailure: a failed command's error in an alert; interruptions stay quiet. */
export function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  void showAlert(title, atomCommandFailureMessage(result, mNow));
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
    const ref = workflowThreadRef(environmentId, thread);
    const own = presentations.get(ref.environmentId);
    return workflowThreadOpen(
      environmentId,
      ref,
      own && { connected: own.connection.phase === "connected" },
      links.find((candidate) => candidate.environmentId === ref.environmentId)?.label,
    );
  };
}

const NO_CONNECTION_PHASE_ATOM = Atom.make<undefined>(undefined);
const NO_PRESENTATION_ATOM = Atom.make<undefined>(undefined);

/**
 * `useWorkflowThreadTarget` for the one thread a step shows. It watches only that thread's
 * environment, and none when the thread is on the run's own environment.
 */
export function useWorkflowStepThreadTarget(
  environmentId: EnvironmentId,
  thread: WorkflowBeat["thread"] | undefined,
): WorkflowThreadOpen | null {
  const ref = thread == null ? null : workflowThreadRef(environmentId, thread);
  const other = ref === null || ref.environmentId === environmentId ? null : ref.environmentId;
  const connected = useAtomValue(
    other === null ? NO_CONNECTION_PHASE_ATOM : environmentPresentations.connectionPhaseAtom(other),
    (phase) => (phase === undefined ? undefined : phase === "connected"),
  );
  const offered = useAtomValue(
    other === null || connected === true
      ? NO_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
    (presentation) => offersLinkedEnvironments(presentation?.serverConfig),
  );
  const names = useAtomValue(
    offered ? peerLinkEnvironment.names({ environmentId, input: {} }) : NO_LINK_NAMES,
  );
  if (ref === null) return null;
  const links = AsyncResult.getOrElse(names, () => null)?.links ?? [];
  return workflowThreadOpen(
    environmentId,
    ref,
    connected === undefined ? undefined : { connected },
    links.find((candidate) => candidate.environmentId === ref.environmentId)?.label,
  );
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

function workflowThreadOpen(
  viaEnvironmentId: EnvironmentId,
  ref: ScopedThreadRef,
  own: { readonly connected: boolean } | undefined,
  label: string | undefined,
): WorkflowThreadOpen | null {
  const how = resolveLinkedThreadOpen({
    environmentId: ref.environmentId,
    viaEnvironmentId,
    own,
    linked: label !== undefined,
  });
  if (how === "unavailable") return null;
  if (how === "linked" && label !== undefined) {
    return { kind: "linked", ref, viaEnvironmentId, label };
  }
  return { kind: "direct", ref };
}

/** apps/mobile's BeatCard: all of one step, as its sheet shows it. */
export function BeatCard(props: {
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
          {formatRelativeTimeSentence(
            answeredAt,
            isOwnWorkflowAnswer(answer, props.sessionId)
              ? answeredByYouAgo
              : answer.answeredBy === null
                ? answeredAgo
                : answeredByAgo(answer.answeredBy),
            m,
          )}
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
        <View layout={{ flexDirection: "row", gap: 8, paddingTop: 4 }}>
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
