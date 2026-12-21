import { type ReactNode, use } from "react";

import { DraftCardScopeContext } from "./ForkDraftCard";
import { TimelineRowCtx } from "./timelineRowContext";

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
  const sendAppMessage = ctx.canOperateThread ? ctx.onSendAppMessage : undefined;
  return (
    <DraftCardScopeContext
      value={{
        messageId,
        itemId,
        text,
        streaming,
        threadRef: ctx.threadRef,
        send: sendAppMessage ? (draft) => sendAppMessage(draft, undefined, true) : null,
      }}
    >
      {children}
    </DraftCardScopeContext>
  );
}
