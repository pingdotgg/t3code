import { T, useGT } from "gt-react";
import { CheckIcon, WandIcon } from "lucide-react";

import { Button } from "../ui/button";
import {
  KanbanAssistantInput,
  OpenAssistantThreadButton,
  useKanbanAssistant,
} from "./KanbanAssistant";
import {
  KANBAN_CARD_REFINE_INSTRUCTIONS,
  parseCardUpdate,
  replyProse,
} from "./kanbanAssistant.logic";
import { recordKanbanAiChange } from "./kanbanHistory";
import { type KanbanManualCard, useKanbanStore } from "./kanbanStore";

const refineSlot = (card: KanbanManualCard) => `card:${card.id}`;

/**
 * A conversation with the board's AI about one card, in its own hidden thread. A proposed title
 * or description applies on demand, through the board history.
 */
export function KanbanCardRefine(props: { readonly card: KanbanManualCard }) {
  const gt = useGT();
  const { card } = props;
  const slot = refineSlot(card);
  const assistant = useKanbanAssistant(slot, `Refine card: ${card.title}`);
  const handledReplyId = useKanbanStore(
    (state) => state.assistantThreads[slot]?.handledReplyId ?? null,
  );
  const markHandled = useKanbanStore((state) => state.markAssistantReplyHandled);
  const reply = assistant.reply;
  const update = reply === null ? null : parseCardUpdate(reply.text);
  const prose = reply === null ? null : replyProse(reply.text);
  const applied = reply !== null && reply.id === handledReplyId;

  const apply = () => {
    if (reply === null || update === null) return;
    const current = useKanbanStore.getState().cards.find((entry) => entry.id === card.id);
    if (current === undefined) return;
    recordKanbanAiChange(update.title ?? current.title, () =>
      useKanbanStore.getState().updateCard(card.id, { ...current, ...update }),
    );
    markHandled(slot, reply.id);
  };

  return (
    <section className="flex flex-col gap-2 rounded-md border bg-muted/30 p-2">
      <header className="flex items-center gap-1.5 text-xs font-medium">
        <WandIcon className="size-3.5 text-muted-foreground" />
        <span className="flex-1">
          <T>Refine with AI</T>
        </span>
        <OpenAssistantThreadButton threadRef={assistant.threadRef} />
      </header>
      {assistant.error !== null ? (
        <p className="text-destructive-foreground text-xs">{assistant.error}</p>
      ) : null}
      {prose ? (
        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-muted-foreground text-xs">
          {prose}
        </p>
      ) : null}
      {update !== null ? (
        <div className="flex flex-col gap-1 rounded-md border bg-background p-2 text-xs">
          {update.title ? <p className="font-medium text-sm">{update.title}</p> : null}
          {update.notes !== undefined ? (
            <p className="max-h-48 overflow-y-auto whitespace-pre-wrap">{update.notes}</p>
          ) : null}
          <div className="flex justify-end">
            <Button
              size="xs"
              variant={applied ? "ghost" : "default"}
              disabled={applied}
              onClick={apply}
            >
              <CheckIcon />
              {applied ? <T>Applied</T> : <T>Apply</T>}
            </Button>
          </div>
        </div>
      ) : null}
      <KanbanAssistantInput
        placeholder={gt`Ask to clarify the card, split it, add acceptance criteria…`}
        model={assistant.model}
        running={assistant.running}
        onSend={(request) =>
          assistant.send({
            request,
            context: `Card:\n${JSON.stringify({
              title: card.title,
              notes: card.notes,
              trelloUrl: card.trelloUrl,
              mergeRequestUrl: card.mergeRequestUrl,
            })}\n\nMy request:`,
            instructions: KANBAN_CARD_REFINE_INSTRUCTIONS,
          })
        }
      />
    </section>
  );
}
