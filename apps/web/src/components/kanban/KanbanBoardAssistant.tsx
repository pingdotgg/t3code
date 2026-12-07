import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { newMessageId } from "../../lib/utils";
import { readThreadShell, useProjects } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  KanbanAssistantInput,
  OpenAssistantThreadButton,
  useKanbanAssistant,
} from "./KanbanAssistant";
import {
  KANBAN_ASSISTANT_INSTRUCTIONS,
  parseKanbanOps,
  replyProse,
  type KanbanOp,
} from "./kanbanAssistant.logic";
import { KANBAN_COLUMNS, type KanbanBoard, type KanbanBoardCard } from "./kanbanBoard.logic";
import { recordKanbanAiChange } from "./kanbanHistory";
import type { KanbanReviewEntry } from "./kanbanReviewRequests";
import { startKanbanCardThread } from "./KanbanStartThread";
import { type KanbanCardKey, kanbanProjectKey, manualCardKey, useKanbanStore } from "./kanbanStore";

type BoardCard = KanbanBoardCard<EnvironmentThreadShell, KanbanReviewEntry>;
type Projects = ReturnType<typeof useProjects>;

export const BOARD_ASSISTANT_SLOT = "board";

/** Why the last reply's refused operations were refused, kept while the board is open. */
const useSkipped = create<{ reasons: ReadonlyArray<string> }>(() => ({ reasons: [] }));

const threadKeyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/** The board as the assistant reads it: every open card, the projects, and the columns. */
function boardContext(
  board: KanbanBoard<EnvironmentThreadShell, KanbanReviewEntry>,
  projects: Projects,
  baseBranchByProject: Readonly<Record<string, string>>,
): string {
  const cards = KANBAN_COLUMNS.flatMap((column) => board.columns[column]).map((card) => ({
    key: card.key,
    column: card.column,
    title: card.manual?.title ?? card.thread?.title ?? card.review?.title ?? "",
    notes: card.manual?.notes.slice(0, 800) || undefined,
    trelloUrl: card.manual?.trelloUrl ?? undefined,
    mergeRequestUrl: card.manual?.mergeRequestUrl ?? card.review?.url ?? undefined,
    thread:
      card.thread === null
        ? undefined
        : {
            key: threadKeyOf(card.thread),
            title: card.thread.title,
            project: projects.find(
              (project) =>
                project.environmentId === card.thread?.environmentId &&
                project.id === card.thread.projectId,
            )?.title,
            run: card.thread.latestRun?.status ?? null,
          },
    reviewAuthor: card.review?.author?.login,
  }));
  const projectList = projects
    .filter((project) => project.archivedAt == null && !project.isScratch)
    .map((project) => ({
      id: kanbanProjectKey(project),
      title: project.title,
      defaultBaseBranch: baseBranchByProject[kanbanProjectKey(project)] ?? null,
    }));
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing text, read by the assistant, not shown in the UI
  return `Board:\n${JSON.stringify({ columns: KANBAN_COLUMNS, projects: projectList, cards })}\n\nMy request:`;
}

/**
 * The input bar under the board. Requests go to the board AI's hidden thread with the board as
 * JSON; the operations in its reply are checked and applied as one history entry.
 */
export function KanbanBoardAssistant(props: {
  readonly board: KanbanBoard<EnvironmentThreadShell, KanbanReviewEntry>;
}) {
  const gt = useGT();
  const projects = useProjects();
  const baseBranchByProject = useKanbanStore((state) => state.baseBranchByProject);
  const handledReplyId = useKanbanStore(
    (state) => state.assistantThreads[BOARD_ASSISTANT_SLOT]?.handledReplyId ?? null,
  );
  const markHandled = useKanbanStore((state) => state.markAssistantReplyHandled);
  const assistant = useKanbanAssistant(BOARD_ASSISTANT_SLOT, "Board assistant");
  const handleNewThread = useNewThreadHandler();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: true });

  const allCards: ReadonlyArray<BoardCard> = [
    ...KANBAN_COLUMNS.flatMap((column) => props.board.columns[column]),
    ...props.board.archived,
  ];
  const findCard = (id: string): BoardCard | undefined =>
    allCards.find(
      (card) => card.key === id || card.manual?.id === id || card.key === manualCardKey(id),
    );
  const findThread = (id: string): EnvironmentThreadShell | null => {
    const card = findCard(id);
    if (card?.thread) return card.thread;
    const ref = parseScopedThreadKey(id.startsWith("thread:") ? id.slice("thread:".length) : id);
    return ref === null ? null : readThreadShell(ref);
  };

  const apply = (ops: ReadonlyArray<KanbanOp>): string[] => {
    const errors: string[] = [];
    const store = useKanbanStore.getState();
    let startedThread = false;
    for (const op of ops) {
      switch (op.op) {
        case "add_card":
          store.addCard(
            {
              title: op.title,
              notes: op.notes,
              images: [],
              trelloUrl: op.trelloUrl,
              mergeRequestUrl: op.mergeRequestUrl,
            },
            op.column,
          );
          break;
        case "edit_card": {
          const manual = findCard(op.cardId)?.manual;
          if (!manual) {
            errors.push(gt`No card written by hand has the key ${{ key: op.cardId }}.`);
            break;
          }
          const { op: _op, cardId: _cardId, ...changes } = op;
          store.updateCard(manual.id, { ...manual, ...changes });
          break;
        }
        case "move_card":
        case "archive_card": {
          const card = findCard(op.cardId);
          if (!card) {
            errors.push(gt`No card has the key ${{ key: op.cardId }}.`);
            break;
          }
          if (op.op === "move_card") store.moveCard(card.key as KanbanCardKey, op.column);
          else store.archiveCard(card.key as KanbanCardKey);
          break;
        }
        case "start_thread": {
          const manual = findCard(op.cardId)?.manual;
          if (!manual || manual.threadKey !== null) {
            errors.push(gt`The card ${{ key: op.cardId }} cannot start a thread.`);
            break;
          }
          if (startedThread) {
            errors.push(gt`Only one thread starts per answer.`);
            break;
          }
          const candidates = projects.filter(
            (project) => project.archivedAt == null && !project.isScratch,
          );
          const project =
            op.projectId === null
              ? candidates[0]
              : candidates.find(
                  (candidate) =>
                    kanbanProjectKey(candidate) === op.projectId ||
                    candidate.id === op.projectId ||
                    candidate.title === op.projectId,
                );
          if (!project) {
            errors.push(gt`No project matches ${{ project: op.projectId ?? "" }}.`);
            break;
          }
          startedThread = true;
          void startKanbanCardThread(handleNewThread, {
            card: manual,
            project,
            baseBranch: op.baseBranch ?? baseBranchByProject[kanbanProjectKey(project)] ?? null,
            startFromOrigin: false,
          });
          break;
        }
        case "relay": {
          const thread = findThread(op.threadId);
          if (thread === null) {
            errors.push(gt`No thread has the key ${{ key: op.threadId }}.`);
            break;
          }
          void startTurn({
            environmentId: thread.environmentId,
            input: {
              threadId: thread.id,
              message: {
                messageId: newMessageId(),
                role: "user",
                text: op.message,
                attachments: [],
              },
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              dispatchMode: "auto",
              createdAt: new Date().toISOString(),
            },
          });
          break;
        }
      }
    }
    return errors;
  };

  const reply = assistant.reply;
  const replyId = reply?.id ?? null;
  const replyText = reply?.text ?? null;
  const onReply = useEffectEvent((id: string, text: string) => {
    markHandled(BOARD_ASSISTANT_SLOT, id);
    const { ops, errors } = parseKanbanOps(text);
    let applyErrors: string[] = [];
    if (ops.length > 0) {
      recordKanbanAiChange(replyProse(text).slice(0, 200), () => {
        applyErrors = apply(ops);
      });
    }
    useSkipped.setState({ reasons: [...errors, ...applyErrors] });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a reply arrives from the assistant's thread on the server; its operations are applied once, when it lands
  useEffect(() => {
    if (replyId === null || replyText === null || replyId === handledReplyId) return;
    onReply(replyId, replyText);
  }, [replyId, replyText, handledReplyId]);
  const skipped = useSkipped((state) => state.reasons);

  const prose = reply === null ? null : replyProse(reply.text);
  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-t bg-muted/30 px-3 py-2">
      {assistant.error !== null || prose || skipped.length > 0 ? (
        <div className="flex items-start gap-1 text-xs text-muted-foreground">
          <div className="min-w-0 flex-1">
            {assistant.error !== null ? (
              <p className="text-destructive-foreground">{assistant.error}</p>
            ) : null}
            {prose ? <p className="line-clamp-3 whitespace-pre-wrap">{prose}</p> : null}
            {skipped.length > 0 ? (
              <p className="text-warning-foreground">
                {gt`Skipped: ${{ reasons: skipped.join(" ") }}`}
              </p>
            ) : null}
          </div>
          <OpenAssistantThreadButton threadRef={assistant.threadRef} />
        </div>
      ) : null}
      <KanbanAssistantInput
        placeholder={gt`Ask the board: add a card, move one, start a thread…`}
        model={assistant.model}
        running={assistant.running}
        onSend={(request) =>
          assistant.send({
            request,
            context: boardContext(props.board, projects, baseBranchByProject),
            instructions: KANBAN_ASSISTANT_INSTRUCTIONS,
          })
        }
      />
    </div>
  );
}
