import type { ScopedThreadRef } from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindingMatching";
import { useGT } from "gt-react";
import { CheckIcon, PencilLineIcon } from "lucide-react";
import { createContext, type ReactNode, use, useRef, useState } from "react";

import { useQuietThreadVisibleTurnItems } from "../../state/entities";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  buildDraftSendText,
  findSentDraftText,
  normalizeDraftText,
  scanDraftFenceLabels,
} from "./forkDraftCard.logic";

export interface DraftCardScope {
  readonly messageId: string;
  readonly itemId: string | undefined;
  readonly text: string;
  readonly streaming: boolean;
  readonly threadRef: ScopedThreadRef | null;
  readonly send: ((text: string) => Promise<void>) | null;
}

export const DraftCardScopeContext = createContext<DraftCardScope | null>(null);

const locallySentDrafts = new Map<string, string>();
const discardedDrafts = new Set<string>();

export function ForkDraftCardFence({
  label,
  code,
  children,
}: {
  label: string | null;
  code: string;
  children: ReactNode;
}) {
  const scope = use(DraftCardScopeContext);
  if (!scope || scope.streaming) return children;
  const original = normalizeDraftText(code);
  return <DraftCard key={original} scope={scope} label={label} original={original} />;
}

function useThreadSentDraft(scope: DraftCardScope, label: string | null, original: string) {
  const items = useQuietThreadVisibleTurnItems(scope.threadRef);
  const index =
    scope.itemId === undefined ? -1 : items.findIndex((entry) => entry.item.id === scope.itemId);
  if (index < 0) return null;
  return findSentDraftText({
    label,
    original,
    sameLabelCount: scanDraftFenceLabels(scope.text).filter((other) => other === label).length,
    laterUserTexts: items
      .slice(index + 1)
      .flatMap((entry) => (entry.item.type === "user_message" ? [entry.item.text] : [])),
  });
}

function DraftCard({
  scope,
  label,
  original,
}: {
  scope: DraftCardScope;
  label: string | null;
  original: string;
}) {
  const gt = useGT();
  const key = `${scope.messageId}\u0000${label ?? ""}\u0000${original}`;
  const [text, setText] = useState(original);
  const [sending, setSending] = useState(false);
  const [localSent, setLocalSent] = useState(() => locallySentDrafts.get(key) ?? null);
  const [discarded, setDiscarded] = useState(() => discardedDrafts.has(key));
  const threadSent = useThreadSentDraft(scope, label, original);
  const sent = localSent ?? threadSent;
  const edited = text !== original;
  const mac = isMacPlatform(navigator.platform);
  const sendShortcut = mac ? "⌘↵" : "Ctrl+Enter";
  const body = normalizeDraftText(text);
  const rootRef = useRef<HTMLDivElement>(null);
  const keepFocus = () => {
    const root = rootRef.current;
    if (root?.contains(document.activeElement)) root.focus({ preventScroll: true });
  };

  const send = () => {
    const sendDraft = scope.send;
    if (!sendDraft || sending || body.length === 0) return;
    setSending(true);
    void sendDraft(buildDraftSendText(label, body))
      .then(() => {
        locallySentDrafts.set(key, body);
        keepFocus();
        setLocalSent(body);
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
  const setDiscardedState = (next: boolean) => {
    if (next) discardedDrafts.add(key);
    else discardedDrafts.delete(key);
    keepFocus();
    setDiscarded(next);
  };

  return (
    <div ref={rootRef} tabIndex={-1} className="outline-none">
      {discarded && sent === null ? (
        <div className="my-[0.65rem] flex items-center gap-2 rounded-lg border border-dashed border-border px-3 py-1 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            {label === null ? gt`Discarded draft` : gt`Discarded draft · ${{ label }}`}
          </span>
          <Button size="xs" variant="ghost" onClick={() => setDiscardedState(false)}>
            {gt({ context: "verb, restores a discarded draft" })`Undo`}
          </Button>
        </div>
      ) : (
        <div className="my-[0.65rem] overflow-hidden rounded-lg border border-border bg-card text-start has-focus-visible:border-ring">
          <div className="flex min-h-8 items-center gap-2 border-b border-border px-3 py-1 text-xs">
            <PencilLineIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-medium">
              {label ??
                gt({ context: "noun, a message the agent wrote for the user to send" })`Draft`}
            </span>
            {sent !== null ? (
              <Badge variant="success" size="sm">
                <CheckIcon aria-hidden />
                {gt({ context: "draft state" })`Sent`}
              </Badge>
            ) : edited ? (
              <Badge variant="warning" size="sm">
                {gt({ context: "draft state" })`Edited`}
              </Badge>
            ) : null}
          </div>
          {sent !== null ? (
            <div className="whitespace-pre-wrap px-3 py-2 text-sm">{sent}</div>
          ) : (
            <>
              <Textarea
                unstyled
                className="block"
                aria-label={gt`Draft text`}
                value={text}
                readOnly={sending}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && edited) {
                    event.preventDefault();
                    event.stopPropagation();
                    setText(original);
                  } else if (
                    event.key === "Enter" &&
                    (mac ? event.metaKey : event.ctrlKey) &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    send();
                  }
                }}
              />
              <div className="flex items-center gap-1.5 border-t border-border px-3 py-1">
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground max-sm:invisible">
                  {scope.send ? gt`${{ sendShortcut }} to send · Esc to revert` : gt`Esc to revert`}
                </span>
                <Button size="xs" variant="ghost" onClick={() => setDiscardedState(true)}>
                  {gt({ context: "verb, hides a draft" })`Discard`}
                </Button>
                {scope.send ? (
                  <Button size="xs" disabled={sending || body.length === 0} onClick={send}>
                    {gt({ context: "verb, sends a draft" })`Send`}
                  </Button>
                ) : null}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
