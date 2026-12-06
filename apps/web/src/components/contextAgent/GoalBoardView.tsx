import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type ContextAgentBoardAgent,
  type ContextAgentBoardCard,
  type ContextAgentBoardOutcome,
  type ContextAgentCardStatus,
  type ContextAgentDecision,
  type ContextAgentGoalBoard,
  type ContextAgentOutcomeState,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  BanIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleXIcon,
  ClockIcon,
  type LucideIcon,
  MessageCircleQuestionIcon,
  PauseIcon,
  ShieldCheckIcon,
  TargetIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { contextAgentBoardEnvironment } from "../../state/contextAgentBoard";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { threadRelationshipStatusLabel } from "../chat/ThreadRelationshipIcon";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { cardAgentRoleLabel, cardAgentTitle } from "./cardAgentPresentation";
import {
  BOARD_CARD_GROUP_LABELS,
  type BoardCardGroup,
  CARD_FAILURE_LABELS,
  CARD_STOP_LABELS,
  cardCurrentAgent,
  GOAL_BOARD_STATE_LABELS,
  goalBoardState,
  groupBoardCards,
  MERGE_STATE_LABELS,
  OUTCOME_STATE_LABELS,
} from "./goalBoardPresentation";
import {
  CardApprovalPrompt,
  DecisionPrompt,
  RestartLoopAction,
  type WaitContext,
  WaitingSection,
} from "./GoalBoardWaits";

/** A statement longer than this starts folded to a few lines. */
const LONG_STATEMENT = 280;

const CARD_STATUS_ICONS = {
  backlog: CircleDashedIcon,
  ready: CircleDashedIcon,
  in_progress: CircleDotIcon,
  verify: ShieldCheckIcon,
  human_decision: MessageCircleQuestionIcon,
  done: CircleCheckIcon,
  blocked: BanIcon,
} satisfies Record<ContextAgentCardStatus, LucideIcon>;

const OUTCOME_STATE_ICONS = {
  unplanned: CircleDashedIcon,
  in_progress: CircleDotIcon,
  awaiting_check: ClockIcon,
  met: CircleCheckIcon,
  not_met: CircleXIcon,
} satisfies Record<ContextAgentOutcomeState, LucideIcon>;

interface BoardContext extends WaitContext {
  readonly board: ContextAgentGoalBoard;
  readonly agents: ReadonlyArray<ContextAgentBoardAgent>;
  readonly decisions: ReadonlyArray<ContextAgentDecision>;
}

function PanelMessage({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function GoalStatement({ statement }: { readonly statement: string }) {
  const gt = useGT();
  const long = statement.length > LONG_STATEMENT;
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-start gap-0.5">
      <p
        className={cn(
          "whitespace-pre-wrap wrap-anywhere text-sm text-foreground/90",
          long && !open && "line-clamp-4",
        )}
      >
        {statement}
      </p>
      {long ? (
        <InlineButton tone="muted" onClick={() => setOpen(!open)}>
          {open ? gt("Show less") : gt("Show more")}
        </InlineButton>
      ) : null}
    </div>
  );
}

function GoalHeader({ board }: { readonly board: ContextAgentGoalBoard }) {
  const gt = useGT();
  const m = useMessages();
  const state = goalBoardState(board);
  return (
    <header className="flex shrink-0 flex-col gap-1.5 border-b border-border/60 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <TargetIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {gt("Goal", { $context: "heading of a context-agent Goal's board" })}
        </h2>
        <span
          className={cn(
            "shrink-0 text-xs",
            state === "stopped" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {m(GOAL_BOARD_STATE_LABELS[state])}
        </span>
      </div>
      {board.goal === null ? null : <GoalStatement statement={board.goal.statement} />}
      {board.targetBranch === null ? null : (
        <p className="truncate text-xs text-muted-foreground">
          {gt("Merges into {branch}", { branch: board.targetBranch })}
        </p>
      )}
    </header>
  );
}

function Notice(props: {
  readonly icon: LucideIcon;
  readonly tone?: "warning";
  readonly children: ReactNode;
}) {
  const Icon = props.icon;
  return (
    <li className="flex min-w-0 items-start gap-2 text-xs text-muted-foreground">
      <Icon
        aria-hidden
        className={cn(
          "mt-px size-3.5 shrink-0",
          props.tone === "warning" && "text-warning-foreground",
        )}
      />
      <div className="min-w-0 flex-1">{props.children}</div>
    </li>
  );
}

/** What the board's loop, its planner and the Goal's merge need a person to know. */
function BoardNotices(props: BoardContext) {
  const { board } = props;
  const gt = useGT();
  const m = useMessages();
  const notices: Array<ReactNode> = [];
  if (board.paused) {
    notices.push(
      <Notice key="paused" icon={PauseIcon}>
        {gt("Paused: no new card starts; cards already running finish.")}
      </Notice>,
    );
  }
  if (board.loop !== "healthy") {
    notices.push(
      <Notice key="loop" icon={TriangleAlertIcon} tone="warning">
        {board.loop === "retrying" ? (
          gt("The board hit errors and is trying again.")
        ) : (
          <>
            <span>{gt("The board stopped after repeated errors and waits for a restart.")}</span>
            <RestartLoopAction {...props} />
          </>
        )}
      </Notice>,
    );
  }
  if (board.plannerStalled) {
    notices.push(
      <Notice key="planner" icon={TriangleAlertIcon} tone="warning">
        {gt(
          "The planner stopped: several tries met no new outcome. A message in this thread wakes it.",
        )}
      </Notice>,
    );
  }
  if (board.merge !== null) {
    const merge = board.merge;
    notices.push(
      <Notice key="merge" icon={PullRequestGlyph.merged}>
        <p>
          {m(MERGE_STATE_LABELS[merge.state])}
          {merge.url === null ? null : (
            <>
              {" · "}
              <a
                href={merge.url}
                target="_blank"
                rel="noreferrer noopener"
                className="text-foreground underline-offset-2 hover:underline"
              >
                {gt("Open the pull request")}
              </a>
            </>
          )}
        </p>
        {merge.note === null ? null : (
          <p className="mt-0.5 whitespace-pre-wrap wrap-anywhere">{merge.note}</p>
        )}
      </Notice>,
    );
  }
  if (notices.length === 0) return null;
  return <ul className="flex flex-col gap-1.5 px-3 pt-2.5">{notices}</ul>;
}

function OutcomeRow({ outcome }: { readonly outcome: ContextAgentBoardOutcome }) {
  const m = useMessages();
  const Icon = OUTCOME_STATE_ICONS[outcome.state];
  return (
    <li className="flex min-w-0 items-start gap-2">
      <Icon
        aria-hidden
        className={cn(
          "mt-0.5 size-3.5 shrink-0 text-muted-foreground",
          outcome.state === "met" && "text-success-foreground",
          outcome.state === "not_met" && "text-destructive",
        )}
      />
      <div className="min-w-0 flex-1">
        <p className="wrap-anywhere text-sm text-foreground/90">
          <span className="me-1.5 font-mono text-2xs text-muted-foreground">{outcome.id}</span>
          {outcome.text}
        </p>
        <p className="text-xs text-muted-foreground">
          {m(OUTCOME_STATE_LABELS[outcome.state])}
          {outcome.summary === null ? null : `: ${outcome.summary}`}
        </p>
      </div>
    </li>
  );
}

function SectionHeading({ id, children }: { readonly id: string; readonly children: ReactNode }) {
  return (
    <h3 id={id} className="px-3 pb-1 text-2xs font-medium text-muted-foreground select-none">
      {children}
    </h3>
  );
}

/** One card's task and folder, read when the card is opened. */
function CardTask(props: BoardContext & { readonly cardId: string }) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    contextAgentBoardEnvironment.card({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, cardId: props.cardId },
    }),
  );
  if (!query.isSuccess) {
    return query.error === null ? (
      <p className="flex items-center gap-1.5 text-muted-foreground">
        <Spinner size="xs" />
        <T>Loading the card…</T>
      </p>
    ) : (
      <p className="text-destructive">
        <T>Could not load the card's task.</T>
      </p>
    );
  }
  const details = query.data;
  if (details === null) return null;
  return (
    <>
      {details.description.trim() === "" ? null : (
        <p className="whitespace-pre-wrap wrap-anywhere text-foreground/85">
          {details.description}
        </p>
      )}
      {details.acceptanceCriteria.length === 0 ? null : (
        <div>
          <p className="font-medium text-muted-foreground">{gt("Done when")}</p>
          <ul className="ms-4 list-disc text-foreground/85">
            {details.acceptanceCriteria.map((criterion, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- criteria have no identity besides position
              <li key={index} className="wrap-anywhere">
                {criterion}
              </li>
            ))}
          </ul>
        </div>
      )}
      {details.folder === null ? null : (
        <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-muted-foreground">
          <dt>{gt("Folder")}</dt>
          <dd className="min-w-0 font-mono break-all">{details.folder.path}</dd>
          {details.folder.branch === null ? null : (
            <>
              <dt>{gt("Branch")}</dt>
              <dd className="min-w-0 font-mono break-all">{details.folder.branch}</dd>
            </>
          )}
        </dl>
      )}
    </>
  );
}

function CardDetails(props: BoardContext & { readonly card: ContextAgentBoardCard }) {
  const { card, board } = props;
  const gt = useGT();
  const m = useMessages();
  const agent = cardCurrentAgent(card, props.agents);
  const numbers = new Map(board.cards.map((other) => [other.id, `#${other.number}`]));
  return (
    <div
      id={`context-agent-card-${card.id}`}
      className="ms-8 me-2 mb-2 flex flex-col gap-2 text-xs"
    >
      {card.stop === null ? null : (
        <div className="flex flex-col gap-0.5">
          <p className="font-medium text-foreground/85">
            {m(CARD_STOP_LABELS[card.stop.reason])}
            {card.stop.failure === null ? null : ` · ${m(CARD_FAILURE_LABELS[card.stop.failure])}`}
          </p>
          {card.stop.note === null ? null : (
            <p className="whitespace-pre-wrap wrap-anywhere border-s-2 border-border ps-2 text-muted-foreground">
              {card.stop.note}
            </p>
          )}
        </div>
      )}
      {card.failures === 0 ? null : (
        <p className="text-muted-foreground">
          {gt("Failed attempts: {count}", { count: card.failures })}
        </p>
      )}
      {agent === null ? null : (
        <p className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <span className="truncate">
            {cardAgentRoleLabel(agent.role, m)} · {threadRelationshipStatusLabel(agent.status, m)}
          </span>
          <InlineButton
            onClick={() =>
              useRightPanelStore
                .getState()
                .openContextAgent(scopeThreadRef(props.environmentId, props.threadId), {
                  subagentId: agent.id,
                  title: cardAgentTitle(agent, m),
                })
            }
          >
            {gt("Open agent", { $context: "opens a context-agent card agent's conversation" })}
          </InlineButton>
        </p>
      )}
      {card.outcomes.length === 0 ? null : (
        <p className="text-muted-foreground">
          {gt("Serves {outcomes}", { outcomes: card.outcomes.join(", ") })}
        </p>
      )}
      {card.dependsOn.length === 0 ? null : (
        <p className="text-muted-foreground">
          {gt("After {cards}", {
            cards: card.dependsOn.map((id) => numbers.get(id) ?? id).join(", "),
          })}
        </p>
      )}
      <CardTask {...props} cardId={card.id} />
    </div>
  );
}

function CardRow(props: BoardContext & { readonly card: ContextAgentBoardCard }) {
  const { card } = props;
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const Icon = CARD_STATUS_ICONS[card.status];
  const working = props.agents.some(
    (agent) => agent.cardId === card.id && agent.status === "running",
  );
  const decision = props.decisions.find((open) => open.cardId === card.id) ?? null;
  return (
    <li className="flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? `context-agent-card-${card.id}` : undefined}
        onClick={() => setOpen(!open)}
        className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1 text-left outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-white/[0.08]"
      >
        {working ? (
          <Spinner size="xs" className="shrink-0" role="presentation" aria-hidden />
        ) : (
          <Icon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground",
              card.status === "done" && "text-success-foreground",
              card.status === "blocked" && "text-destructive",
            )}
          />
        )}
        <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
          #{card.number}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-foreground/90">{card.title}</span>
        {card.held ? (
          <span className="shrink-0 text-2xs text-muted-foreground">
            {gt("On hold", { $context: "a context-agent card put on hold" })}
          </span>
        ) : null}
        {card.stop === null ? null : (
          <span className="shrink-0 text-2xs text-warning-foreground">
            {m(CARD_STOP_LABELS[card.stop.reason])}
          </span>
        )}
      </button>
      {decision === null && card.approval === null ? null : (
        // What waits for a person shows without opening the card.
        <div className="ms-8 me-2 mb-2 flex flex-col gap-2 text-xs">
          {decision === null ? null : <DecisionPrompt {...props} decision={decision} />}
          {card.approval === null ? null : <CardApprovalPrompt {...props} />}
        </div>
      )}
      {open ? <CardDetails {...props} /> : null}
    </li>
  );
}

function CardGroupSection(props: BoardContext & { readonly group: BoardCardGroup }) {
  const { group } = props;
  const m = useMessages();
  // Finished cards matter least once the board runs; their group starts folded.
  const [open, setOpen] = useState(group.key !== "done");
  const label = m(BOARD_CARD_GROUP_LABELS[group.key]);
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <section aria-label={label} data-card-group={group.key} className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <Chevron aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{label}</span>
        <span className="tabular-nums">{group.cards.length}</span>
      </button>
      {open ? (
        <ul className="flex flex-col">
          {group.cards.map((card) => (
            <CardRow key={card.id} {...props} card={card} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * A context-agent thread's Goal board, read-only: the Goal and how it stands, its outcomes, and
 * the Plan's cards grouped by where they stand. A card opens to its details and task; its agent
 * opens as a tab of its own.
 */
export function GoalBoardView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const query = useEnvironmentQuery(
    contextAgentBoardEnvironment.board({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  if (!query.isSuccess) {
    return (
      <PanelMessage>
        {query.error === null ? (
          <>
            <Spinner size="sm" />
            <T>Loading the board…</T>
          </>
        ) : (
          <T>Could not load the board.</T>
        )}
      </PanelMessage>
    );
  }
  const update = query.data;
  if (update === null) {
    return (
      <PanelMessage>
        <T>This thread has no context-agent board.</T>
      </PanelMessage>
    );
  }
  const board = update.board ?? null;
  if (board === null) {
    return (
      <PanelMessage>
        <T>No Goal yet. Its board shows here once the thread has a Goal.</T>
      </PanelMessage>
    );
  }
  const decisions = update.decisions ?? [];
  const context: BoardContext = {
    ...props,
    canOperate,
    board,
    agents: update.agents,
    decisions,
  };
  const groups = groupBoardCards(board.cards);
  const onBoard = new Set(board.cards.map((card) => card.id));
  return (
    <div className="flex h-full min-h-0 flex-col">
      <GoalHeader board={board} />
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain pb-3">
        <BoardNotices {...context} />
        <WaitingSection
          {...context}
          approvals={update.approvals ?? []}
          // A merge's decision, or one of a card no longer on the Plan, has no row to show it.
          decisions={decisions.filter((decision) => !onBoard.has(decision.cardId))}
        />
        {board.outcomes.length === 0 ? null : (
          <section aria-labelledby="context-agent-board-outcomes" className="pt-2.5">
            <SectionHeading id="context-agent-board-outcomes">
              <T context="heading of a context-agent Goal's outcomes">Outcomes</T>
            </SectionHeading>
            <ul className="flex flex-col gap-2 px-3">
              {board.outcomes.map((outcome) => (
                <OutcomeRow key={outcome.id} outcome={outcome} />
              ))}
            </ul>
          </section>
        )}
        <section aria-labelledby="context-agent-board-cards" className="px-1 pt-1">
          <SectionHeading id="context-agent-board-cards">
            <T context="heading of a context-agent Goal's cards">Cards</T>
          </SectionHeading>
          {groups.length === 0 ? (
            <p className="px-2.5 text-sm text-muted-foreground">
              <T>No cards yet.</T>
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              {groups.map((group) => (
                <CardGroupSection key={group.key} {...context} group={group} />
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
