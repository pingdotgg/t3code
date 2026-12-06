import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  ContextAgentCommandError,
  type ContextAgentBoardAgent,
  type ContextAgentBoardCard,
  type ContextAgentCommand,
  type ContextAgentCommandResult,
  type ContextAgentDecision,
  type ContextAgentToolApproval,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";
import { ShieldQuestionIcon } from "lucide-react";
import { useState } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { contextAgentBoardEnvironment } from "../../state/contextAgentBoard";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button, InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { cardAgentTitle } from "./cardAgentPresentation";
import { DECISION_TITLES, decisionChoiceLabel } from "./goalBoardPresentation";

/** The thread whose board a wait is on, and whether this client may answer it. */
export interface WaitContext {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperate: boolean;
}

const isCommandError = Schema.is(ContextAgentCommandError);

type CommandOutcome =
  | { readonly _tag: "Done"; readonly result: ContextAgentCommandResult }
  | { readonly _tag: "Failed"; readonly reason: ContextAgentCommandError["reason"] | null };

/** What became of an answer, in a line; null when it needs no words. */
function outcomeText(outcome: CommandOutcome, resolve: MessageResolver): string | null {
  if (outcome._tag === "Done") {
    return outcome.result._tag === "CardCancelled" && outcome.result.requested
      ? resolve(msg("The card is running; the Goal's planner will cancel it."))
      : null;
  }
  return Match.value(outcome.reason).pipe(
    Match.when("unreachable", () => resolve(msg("context-agent did not answer. Try again."))),
    Match.when("facts_changed", () =>
      resolve(msg("The situation changed while you looked. Read it again and choose.")),
    ),
    Match.when("answer_conflict", () => resolve(msg("Another answer was recorded first."))),
    Match.when("not_waiting", () => resolve(msg("This no longer waits for you."))),
    Match.orElse(() => resolve(msg("context-agent refused the answer."))),
  );
}

/** Runs one command on the board, with whether it runs now and what became of the last one. */
function useBoardCommand(context: WaitContext) {
  const m = useMessages();
  const send = useOrchestrationCommand(contextAgentBoardEnvironment.command, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<CommandOutcome | null>(null);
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
  const text = outcome === null ? null : outcomeText(outcome, m);
  const status =
    text === null ? null : (
      <p
        role="status"
        className={cn(
          "text-xs",
          outcome?._tag === "Failed" ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {text}
      </p>
    );
  return { run, busy, status };
}

/** A file list the panel shows in a line; long ones end with how many more. */
const fileList = (files: ReadonlyArray<string>) => files.join(", ");

/** What the decision asks, from the facts the board read. */
function DecisionDetail({ decision }: { readonly decision: ContextAgentDecision }) {
  const gt = useGT();
  const detail = Match.valueTags(decision.question, {
    IntegrationConflict: ({ files }) =>
      gt(
        "Its work kept conflicting with the Goal branch in {files}. The merge is left in progress in the card's folder.",
        { files: fileList(files) },
      ),
    ImpactUnclear: ({ fromGoalVersion, toGoalVersion }) =>
      gt(
        "The planner could not tell what the change from Goal v{from} to v{to} means for this card.",
        { from: fromGoalVersion, to: toGoalVersion },
      ),
    RetryExhausted: ({ attempts }) =>
      gt("It failed {attempts} times without finishing.", { attempts }),
    ProtectedBranchMerge: ({ targetBranch, pullRequestAvailable }) =>
      pullRequestAvailable
        ? gt(
            "{branch} is protected, so the Goal never merges into it by itself. Open a pull request, or merge it yourself.",
            { branch: targetBranch },
          )
        : gt(
            "{branch} is protected, so the Goal never merges into it by itself. No pull request can be opened without the GitHub CLI; the Goal branch stays for you to merge.",
            { branch: targetBranch },
          ),
    MergeConflict: ({ targetBranch, files }) =>
      gt("Merging {branch} into the Goal branch conflicted in {files}.", {
        branch: targetBranch,
        files: fileList(files),
      }),
    FileOverlap: ({ otherCardId, files }) =>
      gt(
        "Card {card} of another Goal changed {files} and has not merged yet. Choose which goes first.",
        { card: otherCardId, files: fileList(files) },
      ),
  });
  return <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">{detail}</p>;
}

/** A card's decision with its answers; a client that cannot run the thread only reads it. */
export function DecisionPrompt(props: WaitContext & { readonly decision: ContextAgentDecision }) {
  const { decision } = props;
  const gt = useGT();
  const m = useMessages();
  const command = useBoardCommand(props);
  const kind = decision.question._tag;
  return (
    <div
      role="group"
      aria-label={m(DECISION_TITLES[kind])}
      data-card-decision={decision.requestId}
      className="flex flex-col gap-1.5"
    >
      <p className="font-medium text-foreground/85">{m(DECISION_TITLES[kind])}</p>
      <DecisionDetail decision={decision} />
      {decision.factsChanged ? (
        <p className="text-warning-foreground">{gt("The facts changed since it first asked.")}</p>
      ) : null}
      {props.canOperate ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {decision.choices.map((choice) => (
            <Button
              key={choice}
              size="xs"
              variant="outline"
              disabled={command.busy}
              onClick={() =>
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
            >
              {m(decisionChoiceLabel(kind, choice))}
            </Button>
          ))}
          {command.busy ? <Spinner size="xs" /> : null}
        </div>
      ) : null}
      {command.status}
    </div>
  );
}

/** Why a card waits for approval, as the reviewer put it, with Approve and Cancel. */
export function CardApprovalPrompt(props: WaitContext & { readonly card: ContextAgentBoardCard }) {
  const { card } = props;
  const gt = useGT();
  const command = useBoardCommand(props);
  const review = card.approval?.review ?? null;
  return (
    <div data-card-approval className="flex flex-col gap-1.5">
      <p className="font-medium text-foreground/85">
        {gt("The planner added this card while the board ran; it waits for your approval.")}
      </p>
      {review === null ? null : (
        <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
          {review.decision === "block"
            ? gt("The reviewer would block it: {reason}", { reason: review.reason })
            : gt("The reviewer asks you to decide: {reason}", { reason: review.reason })}
        </p>
      )}
      {props.canOperate ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            disabled={command.busy}
            onClick={() => void command.run({ _tag: "ApproveCard", cardId: card.id })}
          >
            {gt("Approve", { $context: "lets a context-agent card the planner added run" })}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={command.busy}
            onClick={() => void command.run({ _tag: "CancelCard", cardId: card.id })}
          >
            {gt("Cancel card", { $context: "refuses a context-agent card the planner added" })}
          </Button>
          {command.busy ? <Spinner size="xs" /> : null}
        </div>
      ) : null}
      {command.status}
    </div>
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
    <li data-tool-approval={approval.id} className="flex min-w-0 items-start gap-2 text-xs">
      <ShieldQuestionIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warning-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="text-foreground/85">
          <span className="font-medium">
            {props.agent === null ? approval.subagentId : cardAgentTitle(props.agent, m)}
          </span>
          {" · "}
          <span className="font-mono">{approval.toolName}</span>
        </p>
        <p className="font-mono break-all text-muted-foreground">{approval.detail}</p>
        <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
          {approval.askedBy === "every_call"
            ? gt("This tool asks on every call.")
            : gt("The review was unsure: {reason}", { reason: approval.reason })}
        </p>
        {props.canOperate ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              disabled={command.busy}
              onClick={() =>
                void command.run({
                  _tag: "AnswerApproval",
                  approvalId: approval.id,
                  approved: true,
                })
              }
            >
              {gt("Allow", { $context: "lets a context-agent agent's tool call run" })}
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={command.busy}
              onClick={() =>
                void command.run({
                  _tag: "AnswerApproval",
                  approvalId: approval.id,
                  approved: false,
                })
              }
            >
              {gt("Deny", { $context: "refuses a context-agent agent's tool call" })}
            </Button>
            {command.busy ? <Spinner size="xs" /> : null}
          </div>
        ) : null}
        {command.status}
      </div>
    </li>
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
    <section
      aria-labelledby="context-agent-board-waiting"
      data-board-waiting
      className="mx-3 flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/5 px-2.5 py-2"
    >
      <h3
        id="context-agent-board-waiting"
        className="text-2xs font-medium text-muted-foreground select-none"
      >
        {gt("Waiting for you", { $context: "heading of what a context-agent Goal asks a person" })}
      </h3>
      {props.decisions.map((decision) => (
        <div key={decision.requestId} className="text-xs">
          <DecisionPrompt {...props} decision={decision} />
        </div>
      ))}
      {props.approvals.length === 0 ? null : (
        <ul className="flex flex-col gap-2.5">
          {props.approvals.map((approval) => (
            <ToolApprovalRow
              key={approval.id}
              {...props}
              approval={approval}
              agent={props.agents.find((agent) => agent.id === approval.subagentId) ?? null}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** Restarts a board loop that stopped after repeated errors. */
export function RestartLoopAction(props: WaitContext) {
  const gt = useGT();
  const command = useBoardCommand(props);
  if (!props.canOperate) return null;
  return (
    <span className="ms-1 inline-flex flex-col">
      <InlineButton
        disabled={command.busy}
        onClick={() => void command.run({ _tag: "RestartLoop" })}
      >
        {gt("Restart", { $context: "restarts a context-agent board's stopped loop" })}
      </InlineButton>
      {command.status}
    </span>
  );
}
