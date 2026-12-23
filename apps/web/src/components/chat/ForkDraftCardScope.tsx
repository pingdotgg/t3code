import { useGT } from "gt-react";
import { createContext, type ReactNode, use, useState } from "react";

import { useQuietThreadVisibleTurnItems } from "../../state/entities";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { DraftCardScopeContext } from "./ForkDraftCard";
import {
  buildDraftBatchText,
  buildDraftSendText,
  findSentDraftText,
  scanDraftFenceLabels,
  type SelectedDraft,
} from "./forkDraftCard.logic";
import {
  TimelineRowCtx,
  TimelineRowActivityCtx,
  type TimelineRowActivityState,
} from "./timelineRowContext";

const locallySentDrafts = new Map<string, ReadonlyMap<string, string>>();

interface BatchDraft extends SelectedDraft {
  readonly messageId: string;
  readonly runId: string | null;
  readonly threadKey: string;
  readonly position: number;
  readonly checked: boolean;
  readonly markSent: (draft: SelectedDraft) => void;
}

function useDraftBatch() {
  const [drafts, setDrafts] = useState<readonly BatchDraft[]>([]);
  const [sending, setSending] = useState(false);
  return { drafts, setDrafts, sending, setSending };
}

const DraftTurnContext = createContext<{
  runId: string | null;
  threadKey: string;
  batch: ReturnType<typeof useDraftBatch>;
} | null>(null);

export function ForkDraftTurn({
  activity,
  threadKey,
  children,
}: {
  activity: TimelineRowActivityState;
  threadKey: string;
  children: ReactNode;
}) {
  const batch = useDraftBatch();
  return (
    <TimelineRowActivityCtx value={activity}>
      <DraftTurnContext value={{ runId: activity.latestRunId, threadKey, batch }}>
        {children}
      </DraftTurnContext>
    </TimelineRowActivityCtx>
  );
}

export function ForkDraftCardScope({
  messageId,
  runId,
  position,
  itemId,
  text,
  streaming,
  children,
}: {
  messageId: string;
  runId: string | null;
  position: number;
  itemId: string | undefined;
  text: string;
  streaming: boolean;
  children: ReactNode;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const sendAppMessage = ctx.canOperateThread ? ctx.onSendAppMessage : undefined;
  const labels = !streaming && /[~`][ \t]*draft/i.test(text) ? scanDraftFenceLabels(text) : [];
  const turn = labels.length > 0 && runId !== null ? use(DraftTurnContext) : null;
  const latest = turn?.runId === runId && turn.threadKey === ctx.routeThreadKey;
  const local = useDraftBatch();
  const { drafts: cards, setDrafts, sending, setSending } = latest ? turn.batch : local;
  const threadKey = ctx.routeThreadKey;
  const drafts = cards.filter((card) => card.threadKey === threadKey && card.runId === runId);
  const [sent, setSent] = useState(() => locallySentDrafts.get(messageId));

  const items = useQuietThreadVisibleTurnItems(labels.length > 0 ? ctx.threadRef : null);
  const index = itemId === undefined ? -1 : items.findIndex((entry) => entry.item.id === itemId);
  const laterUserTexts =
    index < 0
      ? []
      : items
          .slice(index + 1)
          .flatMap((entry) => (entry.item.type === "user_message" ? [entry.item.text] : []));
  const sentText = ({ id, label, original }: Pick<SelectedDraft, "id" | "label" | "original">) =>
    sent?.get(id) ??
    findSentDraftText({
      id,
      label,
      original,
      sameLabelCount: labels.filter((other) => other === label).length,
      laterUserTexts,
    });
  const markSent = (draft: SelectedDraft) => {
    const next = new Map(locallySentDrafts.get(messageId));
    next.set(draft.id, draft.body);
    locallySentDrafts.set(messageId, next);
    setSent(next);
  };
  const mount = (draft: SelectedDraft) => {
    setDrafts((current) => [
      ...current,
      { ...draft, position, messageId, runId, threadKey, markSent, checked: false },
    ]);
    return () => setDrafts((current) => current.filter((item) => item.id !== draft.id));
  };
  const selected = drafts.filter((draft) => draft.checked);
  const allSelected = drafts.every((draft) => draft.checked || !draft.body);
  const toggleAll = () => {
    setDrafts(drafts.map((draft) => ({ ...draft, checked: !allSelected && Boolean(draft.body) })));
  };
  const select = (draft: SelectedDraft, checked: boolean) => {
    setDrafts((current) =>
      current.map((item) => (item.id === draft.id ? { ...item, body: draft.body, checked } : item)),
    );
  };
  const send = (single?: SelectedDraft) => {
    const batch = single ? [{ ...single, markSent }] : selected;
    if (!sendAppMessage || sending || !batch.length || batch.some((draft) => !draft.body)) return;
    const prompt = single
      ? buildDraftSendText(single.label, single.body)
      : buildDraftBatchText(batch);
    setSending(true);
    void sendAppMessage(prompt, true)
      .then(() => {
        for (const draft of batch) draft.markSent(draft);
      })
      .catch((cause: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not send the draft`,
          ...(cause instanceof Error ? { description: cause.message } : {}),
        });
      })
      .finally(() => setSending(false));
  };

  return (
    <DraftCardScopeContext
      value={{
        messageId,
        multiple: labels.length > 1 || drafts.length > 1 || selected.length > 0,
        mount,
        latest,
        showBatch:
          drafts.length > 0 &&
          drafts.reduce((last, draft) => (draft.position >= last.position ? draft : last))
            .messageId === messageId,
        toggleAll:
          latest && drafts.length > 1 && drafts.some((draft) => draft.body) ? toggleAll : null,
        allSelected,
        streaming,
        send: sendAppMessage ? send : null,
        selected,
        select,
        sending,
        sentText,
      }}
    >
      {children}
    </DraftCardScopeContext>
  );
}

export function ForkDraftBatchAction() {
  const scope = use(DraftCardScopeContext);
  const gt = useGT();
  if (!scope?.send || !scope.showBatch || (!scope.toggleAll && !scope.selected.length)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {scope.toggleAll ? (
        <Button size="sm" variant="outline" disabled={scope.sending} onClick={scope.toggleAll}>
          {scope.allSelected ? gt`Select none` : gt`Select all`}
        </Button>
      ) : null}
      {scope.selected.length ? (
        <div className="ms-auto">
          <Button
            size="sm"
            disabled={scope.sending || scope.selected.some((draft) => !draft.body)}
            onClick={() => scope.send?.()}
          >
            {gt`Send selected (${{ count: scope.selected.length }})`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
