import {
  BOARD_CARD_GROUP_LABELS,
  type BoardCardGroup,
  CARD_FAILURE_LABELS,
  CARD_STOP_LABELS,
  cardAgentRoleLabel,
  cardAgentsByState,
  cardAgentTitle,
  cardCurrentAgent,
  GOAL_BOARD_STATE_LABELS,
  goalBoardState,
  groupBoardCards,
  MERGE_STATE_LABELS,
  OUTCOME_STATE_LABELS,
} from "@t3tools/client-runtime/context-agent-board-presentation";
import {
  AuthOrchestrationOperateScope,
  type ContextAgentBoardAgent,
  type ContextAgentBoardCard,
  type ContextAgentBoardOutcome,
  type ContextAgentCardStatus,
  type ContextAgentDecision,
  type ContextAgentGoalBoard,
  type ContextAgentOutcomeState,
  type ContextAgentToolApproval,
} from "@t3tools/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { type AppSymbolName, SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { cn } from "../../../lib/cn";
import { tryOpenWebLink } from "../../../lib/openExternalUrl";
import { contextAgentBoardEnvironment } from "../../../state/contextAgentBoard";
import { useEnvironmentQuery } from "../../../state/query";
import { useEnvironmentScope } from "../../../state/session";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import { SubagentStatusDot } from "../SubagentStatusDot";
import { BOARD_AGENT_STATUS, type GoalBoardTarget, useGoalBoard } from "./goalBoardTarget";
import {
  CardApprovalPrompt,
  DecisionPrompt,
  RestartLoopAction,
  type WaitContext,
  WaitingSection,
} from "./GoalBoardWaits";

/** A statement longer than this starts folded to a few lines. */
const LONG_STATEMENT = 280;

const CARD_STATUS_SYMBOLS = {
  backlog: "circle.dashed",
  ready: "circle.dashed",
  in_progress: "circle.inset.filled",
  verify: "eye",
  human_decision: "questionmark.bubble",
  done: "checkmark.circle",
  blocked: "slash.circle",
} satisfies Record<ContextAgentCardStatus, AppSymbolName>;

const OUTCOME_STATE_SYMBOLS = {
  unplanned: "circle.dashed",
  in_progress: "circle.inset.filled",
  awaiting_check: "clock",
  met: "checkmark.circle",
  not_met: "xmark.circle.fill",
} satisfies Record<ContextAgentOutcomeState, AppSymbolName>;

/** Opens one of the board's agents as a sheet of its own. */
type OpenAgent = (agent: ContextAgentBoardAgent, title: string) => void;

interface BoardContext extends WaitContext {
  readonly board: ContextAgentGoalBoard;
  readonly agents: ReadonlyArray<ContextAgentBoardAgent>;
  readonly decisions: ReadonlyArray<ContextAgentDecision>;
  readonly onOpenAgent: OpenAgent;
}

function SectionHeading(props: { readonly children: ReactNode }) {
  return (
    <Text
      accessibilityRole="header"
      className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary"
    >
      {props.children}
    </Text>
  );
}

function SheetMessage(props: { readonly busy?: boolean; readonly children: ReactNode }) {
  return (
    <View className="flex-row items-center justify-center gap-2 pt-6">
      {props.busy ? <AppActivityIndicator size="small" /> : null}
      <Text className="text-center text-sm text-foreground-muted">{props.children}</Text>
    </View>
  );
}

/** A header row that folds and unfolds what follows it. */
function FoldHeader(props: {
  readonly label: string;
  readonly count: number;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.open }}
      onPress={props.onToggle}
      className="min-h-9 flex-row items-center gap-1.5 active:opacity-70"
    >
      <SymbolView
        name={props.open ? "chevron.down" : "chevron.right"}
        size={11}
        tintColorClassName="accent-foreground-muted"
      />
      <Text className="min-w-0 shrink font-t3-medium text-xs text-foreground-secondary">
        {props.label}
      </Text>
      <Text className="text-xs tabular-nums text-foreground-muted">{props.count}</Text>
    </Pressable>
  );
}

function GoalHeader({ board }: { readonly board: ContextAgentGoalBoard }) {
  const gt = useGT();
  const m = useMessages();
  const state = goalBoardState(board);
  const statement = board.goal?.statement ?? null;
  const long = statement !== null && statement.length > LONG_STATEMENT;
  const [open, setOpen] = useState(false);
  return (
    <View className="gap-1.5">
      <View className="flex-row items-center gap-2">
        <SymbolView name="target" size={14} tintColorClassName="accent-foreground-muted" />
        <Text accessibilityRole="header" className="flex-1 font-t3-bold text-sm text-foreground">
          {gt("Goal", { $context: "heading of a context-agent Goal's board" })}
        </Text>
        <Text
          className={cn(
            "text-xs",
            state === "stopped" ? "text-danger-foreground" : "text-foreground-muted",
          )}
        >
          {m(GOAL_BOARD_STATE_LABELS[state])}
        </Text>
      </View>
      {statement === null ? null : (
        <View className="items-start gap-0.5">
          <Text
            selectable
            numberOfLines={long && !open ? 4 : undefined}
            className="text-sm leading-normal text-foreground"
          >
            {statement}
          </Text>
          {long ? (
            <Button
              size="compact"
              tone="text"
              label={open ? gt("Show less") : gt("Show more")}
              onPress={() => setOpen(!open)}
            />
          ) : null}
        </View>
      )}
      {board.targetBranch === null ? null : (
        <Text numberOfLines={1} className="text-xs text-foreground-muted">
          {gt("Merges into {branch}", { branch: board.targetBranch })}
        </Text>
      )}
    </View>
  );
}

function Notice(props: {
  readonly icon: AppSymbolName;
  readonly warning?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <View className="flex-row gap-2">
      <SymbolView
        name={props.icon}
        size={13}
        tintColorClassName={props.warning ? "accent-warning-foreground" : "accent-foreground-muted"}
      />
      <View className="min-w-0 flex-1 gap-1">{props.children}</View>
    </View>
  );
}

/** What the board's loop, its planner and the Goal's merge need a person to know. */
function BoardNotices(props: BoardContext) {
  const { board } = props;
  const gt = useGT();
  const m = useMessages();
  const merge = board.merge;
  if (!board.paused && board.loop === "healthy" && !board.plannerStalled && merge === null) {
    return null;
  }
  return (
    <View className="gap-2.5">
      {board.paused ? (
        <Notice icon="pause">
          <Text className="text-xs text-foreground-muted">
            {gt("Paused: no new card starts; cards already running finish.")}
          </Text>
        </Notice>
      ) : null}
      {board.loop === "healthy" ? null : (
        <Notice icon="exclamationmark.triangle" warning>
          <Text className="text-xs text-foreground-muted">
            {board.loop === "retrying"
              ? gt("The board hit errors and is trying again.")
              : gt("The board stopped after repeated errors and waits for a restart.")}
          </Text>
          {board.loop === "stopped" ? <RestartLoopAction {...props} /> : null}
        </Notice>
      )}
      {board.plannerStalled ? (
        <Notice icon="exclamationmark.triangle" warning>
          <Text className="text-xs text-foreground-muted">
            {gt(
              "The planner stopped: several tries met no new outcome. A message in this thread wakes it.",
            )}
          </Text>
        </Notice>
      ) : null}
      {merge === null ? null : (
        <Notice icon={PullRequestGlyph.merged}>
          <Text className="text-xs text-foreground-muted">
            {m(MERGE_STATE_LABELS[merge.state])}
          </Text>
          {merge.note === null ? null : (
            <Text selectable className="text-xs text-foreground-muted">
              {merge.note}
            </Text>
          )}
          {merge.url === null ? null : (
            <Button
              size="compact"
              tone="text"
              icon="arrow.up.right"
              label={gt("Open the pull request")}
              onPress={() => void tryOpenWebLink(merge.url ?? "", "pull-request")}
            />
          )}
        </Notice>
      )}
    </View>
  );
}

function CardAgentRow(props: {
  readonly agent: ContextAgentBoardAgent;
  readonly onOpen: OpenAgent;
}) {
  const { agent } = props;
  const gt = useGT();
  const m = useMessages();
  const title = cardAgentTitle(agent, m);
  const status = BOARD_AGENT_STATUS[agent.status];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={gt("Opens this agent's conversation")}
      onPress={() => props.onOpen(agent, title)}
      className="min-h-11 flex-row items-center gap-2.5 py-2 active:opacity-70"
    >
      <SubagentStatusDot tone={status.tone} placement="sheet" />
      <View className="min-w-0 flex-1">
        <Text numberOfLines={1} className="text-sm text-foreground">
          {title}
        </Text>
        {agent.role === "card" ? null : (
          <Text numberOfLines={1} className="text-xs text-foreground-muted">
            {cardAgentRoleLabel(agent.role, m)}
          </Text>
        )}
      </View>
      <Text
        className={cn(
          "text-xs",
          agent.status === "failed" ? "text-danger-foreground" : "text-foreground-muted",
        )}
      >
        {m(status.label)}
      </Text>
      <SymbolView name="chevron.right" size={11} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

/**
 * The agents the Goal runs on its board, running ones first. A row opens the agent's
 * conversation; finished ones start folded.
 */
function CardAgentsSection(props: {
  readonly agents: ReadonlyArray<ContextAgentBoardAgent>;
  readonly onOpenAgent: OpenAgent;
}) {
  const gt = useGT();
  const [finishedOpen, setFinishedOpen] = useState(false);
  const { running, finished } = cardAgentsByState(props.agents);
  return (
    <View className="gap-1">
      <SectionHeading>
        {running.length > 0
          ? gt("Card agents · {runningCount} running", { runningCount: running.length })
          : gt("Card agents", {
              $context: "thread details section: agents a context-agent Goal runs",
            })}
      </SectionHeading>
      {props.agents.length === 0 ? (
        <Text className="py-2 text-sm text-foreground-muted">{gt("No card agents yet.")}</Text>
      ) : null}
      {running.map((agent) => (
        <CardAgentRow key={agent.id} agent={agent} onOpen={props.onOpenAgent} />
      ))}
      {finished.length === 0 ? null : (
        <>
          <FoldHeader
            label={gt("Finished card agents")}
            count={finished.length}
            open={finishedOpen}
            onToggle={() => setFinishedOpen(!finishedOpen)}
          />
          {finishedOpen
            ? finished.map((agent) => (
                <CardAgentRow key={agent.id} agent={agent} onOpen={props.onOpenAgent} />
              ))
            : null}
        </>
      )}
    </View>
  );
}

function OutcomeRow({ outcome }: { readonly outcome: ContextAgentBoardOutcome }) {
  const m = useMessages();
  return (
    <View className="flex-row gap-2">
      <SymbolView
        name={OUTCOME_STATE_SYMBOLS[outcome.state]}
        size={13}
        tintColorClassName={
          outcome.state === "met"
            ? "accent-adaptive-emerald-600-400"
            : outcome.state === "not_met"
              ? "accent-danger-foreground"
              : "accent-foreground-muted"
        }
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text selectable className="text-sm text-foreground">
          <Text className="font-mono text-2xs text-foreground-muted">{outcome.id} </Text>
          {outcome.text}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {m(OUTCOME_STATE_LABELS[outcome.state])}
          {outcome.summary === null ? null : `: ${outcome.summary}`}
        </Text>
      </View>
    </View>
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
      <View className="flex-row items-center gap-1.5">
        <AppActivityIndicator size="small" />
        <Text className="text-xs text-foreground-muted">
          <T>Loading the card…</T>
        </Text>
      </View>
    ) : (
      <Text className="text-xs text-danger-foreground">
        <T>Could not load the card's task.</T>
      </Text>
    );
  }
  const details = query.data;
  if (details === null) return null;
  return (
    <>
      {details.description.trim() === "" ? null : (
        <Text selectable className="text-xs leading-normal text-foreground">
          {details.description}
        </Text>
      )}
      {details.acceptanceCriteria.length === 0 ? null : (
        <View className="gap-0.5">
          <Text className="font-t3-medium text-xs text-foreground-secondary">
            {gt("Done when")}
          </Text>
          {details.acceptanceCriteria.map((criterion, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- criteria have no identity besides position
            <Text key={index} selectable className="text-xs leading-normal text-foreground">
              {`• ${criterion}`}
            </Text>
          ))}
        </View>
      )}
      {details.folder === null ? null : (
        <View className="gap-0.5">
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Folder")}: <Text className="font-mono">{details.folder.path}</Text>
          </Text>
          {details.folder.branch === null ? null : (
            <Text selectable className="text-xs text-foreground-muted">
              {gt("Branch")}: <Text className="font-mono">{details.folder.branch}</Text>
            </Text>
          )}
        </View>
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
    <View className="gap-2 pb-2 pl-6">
      {card.stop === null ? null : (
        <View className="gap-0.5">
          <Text className="font-t3-medium text-xs text-foreground">
            {m(CARD_STOP_LABELS[card.stop.reason])}
            {card.stop.failure === null ? null : ` · ${m(CARD_FAILURE_LABELS[card.stop.failure])}`}
          </Text>
          {card.stop.note === null ? null : (
            <Text
              selectable
              className="border-l-2 border-border pl-2 text-xs leading-normal text-foreground-muted"
            >
              {card.stop.note}
            </Text>
          )}
        </View>
      )}
      {card.failures === 0 ? null : (
        <Text className="text-xs text-foreground-muted">
          {gt("Failed attempts: {count}", { count: card.failures })}
        </Text>
      )}
      {agent === null ? null : (
        <View className="flex-row flex-wrap items-center gap-x-2">
          <Text className="text-xs text-foreground-muted">
            {cardAgentRoleLabel(agent.role, m)} · {m(BOARD_AGENT_STATUS[agent.status].label)}
          </Text>
          <Button
            size="compact"
            tone="text"
            label={gt("Open agent", {
              $context: "opens a context-agent card agent's conversation",
            })}
            onPress={() => props.onOpenAgent(agent, cardAgentTitle(agent, m))}
          />
        </View>
      )}
      {card.outcomes.length === 0 ? null : (
        <Text className="text-xs text-foreground-muted">
          {gt("Serves {outcomes}", { outcomes: card.outcomes.join(", ") })}
        </Text>
      )}
      {card.dependsOn.length === 0 ? null : (
        <Text className="text-xs text-foreground-muted">
          {gt("After {cards}", {
            cards: card.dependsOn.map((id) => numbers.get(id) ?? id).join(", "),
          })}
        </Text>
      )}
      <CardTask {...props} cardId={card.id} />
    </View>
  );
}

function CardRow(props: BoardContext & { readonly card: ContextAgentBoardCard }) {
  const { card } = props;
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const working = props.agents.some(
    (agent) => agent.cardId === card.id && agent.status === "running",
  );
  const decision = props.decisions.find((waiting) => waiting.cardId === card.id) ?? null;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => {
          void Haptics.selectionAsync();
          setOpen(!open);
        }}
        className="min-h-10 flex-row items-center gap-2 py-1.5 active:opacity-70"
      >
        <View className="w-4 items-center">
          {working ? (
            <AppActivityIndicator size="small" />
          ) : (
            <SymbolView
              name={CARD_STATUS_SYMBOLS[card.status]}
              size={13}
              tintColorClassName={
                card.status === "done"
                  ? "accent-adaptive-emerald-600-400"
                  : card.status === "blocked"
                    ? "accent-danger-foreground"
                    : "accent-foreground-muted"
              }
            />
          )}
        </View>
        <Text className="font-mono text-2xs tabular-nums text-foreground-muted">
          #{card.number}
        </Text>
        <Text
          numberOfLines={open ? undefined : 1}
          className="min-w-0 flex-1 text-sm text-foreground"
        >
          {card.title}
        </Text>
        {card.held ? (
          <Text className="text-2xs text-foreground-muted">
            {gt("On hold", { $context: "a context-agent card put on hold" })}
          </Text>
        ) : null}
        {card.stop === null ? null : (
          <Text numberOfLines={1} className="max-w-28 text-2xs text-warning-foreground">
            {m(CARD_STOP_LABELS[card.stop.reason])}
          </Text>
        )}
      </Pressable>
      {decision === null && card.approval === null ? null : (
        // What waits for a person shows without opening the card.
        <View className="gap-2 pb-2 pl-6">
          {decision === null ? null : <DecisionPrompt {...props} decision={decision} />}
          {card.approval === null ? null : <CardApprovalPrompt {...props} />}
        </View>
      )}
      {open ? <CardDetails {...props} /> : null}
    </View>
  );
}

function CardGroupSection(props: BoardContext & { readonly group: BoardCardGroup }) {
  const { group } = props;
  const m = useMessages();
  // Finished cards matter least once the board runs; their group starts folded.
  const [open, setOpen] = useState(group.key !== "done");
  return (
    <View>
      <FoldHeader
        label={m(BOARD_CARD_GROUP_LABELS[group.key])}
        count={group.cards.length}
        open={open}
        onToggle={() => setOpen(!open)}
      />
      {open ? group.cards.map((card) => <CardRow key={card.id} {...props} card={card} />) : null}
    </View>
  );
}

/** The Goal, its outcomes and the Plan's cards, with what waits for a person on them. */
function GoalBoard(
  props: BoardContext & { readonly approvals: ReadonlyArray<ContextAgentToolApproval> },
) {
  const { board } = props;
  const groups = groupBoardCards(board.cards);
  const onBoard = new Set(board.cards.map((card) => card.id));
  return (
    <>
      <GoalHeader board={board} />
      <BoardNotices {...props} />
      <WaitingSection
        {...props}
        approvals={props.approvals}
        // A merge's decision, or one of a card no longer on the Plan, has no row to show it.
        decisions={props.decisions.filter((decision) => !onBoard.has(decision.cardId))}
      />
      <CardAgentsSection agents={props.agents} onOpenAgent={props.onOpenAgent} />
      {board.outcomes.length === 0 ? null : (
        <View className="gap-2">
          <SectionHeading>
            <T context="heading of a context-agent Goal's outcomes">Outcomes</T>
          </SectionHeading>
          {board.outcomes.map((outcome) => (
            <OutcomeRow key={outcome.id} outcome={outcome} />
          ))}
        </View>
      )}
      <View className="gap-1">
        <SectionHeading>
          <T context="heading of a context-agent Goal's cards">Cards</T>
        </SectionHeading>
        {groups.length === 0 ? (
          <Text className="py-2 text-sm text-foreground-muted">
            <T>No cards yet.</T>
          </Text>
        ) : (
          groups.map((group) => <CardGroupSection key={group.key} {...props} group={group} />)
        )}
      </View>
    </>
  );
}

/**
 * A context-agent thread's Goal board and card agents: the Goal and how it stands, what waits for
 * the user, the agents the board runs, the outcomes and the Plan's cards. An agent opens as a sheet
 * of its own; a client that can operate the thread answers what waits here.
 */
export function ContextAgentBoardSheet({ route }: StaticScreenProps<GoalBoardTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const query = useGoalBoard(target);
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const openAgent: OpenAgent = (agent, title) => {
    void Haptics.selectionAsync();
    navigation.navigate("ContextAgentCardAgent", { ...target, subagentId: agent.id, title });
  };
  const update = query.isSuccess ? query.data : undefined;
  const board = update?.board ?? null;
  const body =
    update === undefined ? (
      query.error === null ? (
        <SheetMessage busy>
          <T>Loading the board…</T>
        </SheetMessage>
      ) : (
        <SheetMessage>
          <T>Could not load the board.</T>
        </SheetMessage>
      )
    ) : update === null ? (
      <SheetMessage>
        <T>This thread has no context-agent board.</T>
      </SheetMessage>
    ) : board === null ? (
      <>
        <SheetMessage>
          <T>No Goal yet. Its board shows here once the thread has a Goal.</T>
        </SheetMessage>
        {update.agents.length === 0 ? null : (
          <CardAgentsSection agents={update.agents} onOpenAgent={openAgent} />
        )}
      </>
    ) : (
      <GoalBoard
        {...target}
        canOperate={canOperate}
        board={board}
        agents={update.agents}
        decisions={update.decisions ?? []}
        approvals={update.approvals ?? []}
        onOpenAgent={openAgent}
      />
    );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt("Goal board")} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          // UIKit must inset content beneath the floating translucent iOS header.
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-5 px-5 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {body}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
