import { useGT } from "gt-react";
import { type ReactNode, use, useState } from "react";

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
import { TimelineRowCtx } from "./timelineRowContext";

const locallySentDrafts = new Map<string, ReadonlyMap<string, string>>();

export function ForkDraftCardScope({
  messageId,
  itemId,
  text,
  streaming,
  children,
}: {
  messageId: string;
  itemId: string | undefined;
  text: string;
  streaming: boolean;
  children: ReactNode;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const sendAppMessage = ctx.canOperateThread ? ctx.onSendAppMessage : undefined;
  const labels = !streaming && /[~`][ \t]*draft/i.test(text) ? scanDraftFenceLabels(text) : [];
  const [selection, setSelected] = useState<readonly SelectedDraft[]>([]);
  const [sending, setSending] = useState(false);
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
  const selected = selection.filter((draft) => sentText(draft) === null);

  const select = (draft: SelectedDraft, checked: boolean) => {
    setSelected((current) => {
      const rest = current.filter((item) => item.id !== draft.id);
      return checked ? [...rest, draft] : rest;
    });
  };
  const send = (single?: SelectedDraft) => {
    const drafts = single ? [single] : selected;
    if (!sendAppMessage || sending || !drafts.length || drafts.some((draft) => !draft.body)) return;
    const prompt = single
      ? buildDraftSendText(single.label, single.body)
      : buildDraftBatchText(drafts);
    setSending(true);
    void sendAppMessage(prompt, true)
      .then(() => {
        const next = new Map(locallySentDrafts.get(messageId));
        for (const draft of drafts) next.set(draft.id, draft.body);
        locallySentDrafts.set(messageId, next);
        setSent(next);
        setSelected((current) => current.filter((draft) => !next.has(draft.id)));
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
        multiple: labels.length > 1,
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
  if (!scope?.send || scope.selected.length === 0) return null;
  return (
    <div className="flex justify-end">
      <Button
        size="sm"
        disabled={scope.sending || scope.selected.some((draft) => !draft.body)}
        onClick={() => scope.send?.()}
      >
        {gt`Send selected (${{ count: scope.selected.length }})`}
      </Button>
    </div>
  );
}
