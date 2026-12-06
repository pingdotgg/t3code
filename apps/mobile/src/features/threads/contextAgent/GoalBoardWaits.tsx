import {
  type BoardCommandOutcome,
  boardCommandOutcomeText,
  cardAgentTitle,
  DECISION_TITLES,
  decisionChoiceLabel,
  decisionDetailText,
} from "@t3tools/client-runtime/context-agent-board-presentation";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  ContextAgentCommandError,
  type ContextAgentBoardAgent,
  type ContextAgentBoardCard,
  type ContextAgentCommand,
  type ContextAgentDecision,
  type ContextAgentToolApproval,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../lib/cn";
import { contextAgentBoardEnvironment } from "../../../state/contextAgentBoard";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { GoalBoardTarget } from "./goalBoardTarget";

/** The thread whose board a wait is on, and whether this client may answer it. */
export interface WaitContext extends GoalBoardTarget {
  readonly canOperate: boolean;
}

const isCommandError = Schema.is(ContextAgentCommandError);

/** Runs one command on the board, with whether it runs now and what became of the last one. */
function useBoardCommand(context: WaitContext) {
  const m = useMessages();
  const send = useAtomCommand(contextAgentBoardEnvironment.command, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<BoardCommandOutcome | null>(null);
  const run = async (command: ContextAgentCommand) => {
    if (busy) return;
    setBusy(true);
    setOutcome(null);
    const result = await send({
      environmentId: context.environmentId,
      input: { threadId: context.threadId, command },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setOutcome({ _tag: "Done", result: result.value });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = Option.getOrNull(Cause.findErrorOption(result.cause));
    setOutcome({ _tag: "Failed", reason: isCommandError(error) ? error.reason : null });
  };
  const text = outcome === null ? null : boardCommandOutcomeText(outcome, m);
  const status =
    text === null ? null : (
      <Text
        accessibilityLiveRegion="polite"
        className={cn(
          "text-xs",
          outcome?._tag === "Failed" ? "text-danger-foreground" : "text-foreground-muted",
        )}
      >
        {text}
      </Text>
    );
  return { run, busy, status };
}

function AnswerRow(props: { readonly busy: boolean; readonly children: ReactNode }) {
  return (
    <View className="flex-row flex-wrap items-center gap-2">
      {props.children}
      {props.busy ? <AppActivityIndicator size="small" /> : null}
    </View>
  );
}

/** A card's decision with its answers; a client that cannot run the thread only reads it. */
export function DecisionPrompt(props: WaitContext & { readonly decision: ContextAgentDecision }) {
  const { decision } = props;
  const gt = useGT();
  const m = useMessages();
  const command = useBoardCommand(props);
  const kind = decision.question._tag;
  return (
    <View className="gap-1.5">
      <Text className="font-t3-medium text-sm text-foreground">{m(DECISION_TITLES[kind])}</Text>
      <Text selectable className="text-xs leading-normal text-foreground-muted">
        {decisionDetailText(decision.question, m)}
      </Text>
      {decision.factsChanged ? (
        <Text className="text-xs text-warning-foreground">
          {gt("The facts changed since it first asked.")}
        </Text>
      ) : null}
      {props.canOperate ? (
        <AnswerRow busy={command.busy}>
          {decision.choices.map((choice) => (
            <Button
              key={choice}
              size="compact"
              tone="secondary"
              label={m(decisionChoiceLabel(kind, choice))}
              disabled={command.busy}
              onPress={() =>
                void command.run({
                  _tag: "AnswerDecision",
                  requestId: decision.requestId,
                  goalInstanceId: decision.goalInstanceId,
                  cardId: decision.cardId,
                  factsSeq: decision.factsSeq,
                  kind,
                  choice,
                })
              }
            />
          ))}
        </AnswerRow>
      ) : null}
      {command.status}
    </View>
  );
}

/** Why a card waits for approval, as the reviewer put it, with Approve and Cancel. */
export function CardApprovalPrompt(props: WaitContext & { readonly card: ContextAgentBoardCard }) {
  const { card } = props;
  const gt = useGT();
  const command = useBoardCommand(props);
  const review = card.approval?.review ?? null;
  return (
    <View className="gap-1.5">
      <Text className="font-t3-medium text-sm text-foreground">
        {gt("The planner added this card while the board ran; it waits for your approval.")}
      </Text>
      {review === null ? null : (
        <Text selectable className="text-xs leading-normal text-foreground-muted">
          {review.decision === "block"
            ? gt("The reviewer would block it: {reason}", { reason: review.reason })
            : gt("The reviewer asks you to decide: {reason}", { reason: review.reason })}
        </Text>
      )}
      {props.canOperate ? (
        <AnswerRow busy={command.busy}>
          <Button
            size="compact"
            tone="primary"
            label={gt("Approve", { $context: "lets a context-agent card the planner added run" })}
            disabled={command.busy}
            onPress={() => void command.run({ _tag: "ApproveCard", cardId: card.id })}
          />
          <Button
            size="compact"
            tone="secondary"
            label={gt("Cancel card", {
              $context: "refuses a context-agent card the planner added",
            })}
            disabled={command.busy}
            onPress={() => void command.run({ _tag: "CancelCard", cardId: card.id })}
          />
        </AnswerRow>
      ) : null}
      {command.status}
    </View>
  );
}

/** One of the Goal's agents' tool calls that waits for a person. */
function ToolApprovalRow(
  props: WaitContext & {
    readonly approval: ContextAgentToolApproval;
    readonly agent: ContextAgentBoardAgent | null;
  },
) {
  const { approval } = props;
  const gt = useGT();
  const m = useMessages();
  const command = useBoardCommand(props);
  return (
    <View className="flex-row gap-2">
      <SymbolView
        name="exclamationmark.shield"
        size={14}
        tintColorClassName="accent-warning-foreground"
      />
      <View className="min-w-0 flex-1 gap-1">
        <Text className="text-sm text-foreground">
          <Text className="font-t3-medium">
            {props.agent === null ? approval.subagentId : cardAgentTitle(props.agent, m)}
          </Text>
          {" · "}
          <Text className="font-mono text-xs">{approval.toolName}</Text>
        </Text>
        <Text selectable className="font-mono text-xs text-foreground-muted">
          {approval.detail}
        </Text>
        <Text className="text-xs leading-normal text-foreground-muted">
          {approval.askedBy === "every_call"
            ? gt("This tool asks on every call.")
            : gt("The review was unsure: {reason}", { reason: approval.reason })}
        </Text>
        {props.canOperate ? (
          <AnswerRow busy={command.busy}>
            <Button
              size="compact"
              tone="primary"
              label={gt("Allow", { $context: "lets a context-agent agent's tool call run" })}
              disabled={command.busy}
              onPress={() =>
                void command.run({
                  _tag: "AnswerApproval",
                  approvalId: approval.id,
                  approved: true,
                })
              }
            />
            <Button
              size="compact"
              tone="secondary"
              label={gt("Deny", { $context: "refuses a context-agent agent's tool call" })}
              disabled={command.busy}
              onPress={() =>
                void command.run({
                  _tag: "AnswerApproval",
                  approvalId: approval.id,
                  approved: false,
                })
              }
            />
          </AnswerRow>
        ) : null}
        {command.status}
      </View>
    </View>
  );
}

/**
 * What waits for a person outside the card list: the agents' tool calls, and decisions about
 * the Goal itself or a card no longer on the Plan.
 */
export function WaitingSection(
  props: WaitContext & {
    readonly approvals: ReadonlyArray<ContextAgentToolApproval>;
    readonly decisions: ReadonlyArray<ContextAgentDecision>;
    readonly agents: ReadonlyArray<ContextAgentBoardAgent>;
  },
) {
  const gt = useGT();
  if (props.approvals.length === 0 && props.decisions.length === 0) return null;
  return (
    <View className="gap-3 rounded-[20px] border border-warning-border bg-card-alt p-4">
      <Text
        accessibilityRole="header"
        className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary"
      >
        {gt("Waiting for you", { $context: "heading of what a context-agent Goal asks a person" })}
      </Text>
      {props.decisions.map((decision) => (
        <DecisionPrompt key={decision.requestId} {...props} decision={decision} />
      ))}
      {props.approvals.map((approval) => (
        <ToolApprovalRow
          key={approval.id}
          {...props}
          approval={approval}
          agent={props.agents.find((agent) => agent.id === approval.subagentId) ?? null}
        />
      ))}
    </View>
  );
}

/** Restarts a board loop that stopped after repeated errors. */
export function RestartLoopAction(props: WaitContext) {
  const gt = useGT();
  const command = useBoardCommand(props);
  if (!props.canOperate) return null;
  return (
    <View className="items-start gap-1">
      <Button
        size="compact"
        tone="secondary"
        label={gt("Restart", { $context: "restarts a context-agent board's stopped loop" })}
        loading={command.busy}
        onPress={() => void command.run({ _tag: "RestartLoop" })}
      />
      {command.status}
    </View>
  );
}
