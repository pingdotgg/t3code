import { msg, T, useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  readConfirmDialogTargetDocument,
  respondToConfirmDialog,
  subscribeConfirmDialogHostForDocument,
} from "../confirmDialog";
import { usePortalContainer } from "./ui/portal-container";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogAction,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { ScrollArea } from "./ui/scroll-area";
import type { MessageResolver } from "../i18n/messages";

type ConfirmationCopy = {
  readonly title: string;
  readonly description: string | null;
};

// LocalApi.confirm takes one string; translated questions may end in a full-width mark.
const QUESTION_MARK = /[?？]/;
// Avoid splitting on ASCII `?` inside URLs (e.g. `https://example.com?foo=bar`).
const SENTENCE_QUESTION_MARK = /？|\?(?=\s|$)/;

export function resolveConfirmDialogCopy(
  message: string,
  resolve: MessageResolver,
): ConfirmationCopy {
  const normalizedMessage = message.trim();
  const lines = normalizedMessage.split("\n");
  const questionLineIndex = lines.findIndex((line) => QUESTION_MARK.test(line.trim().slice(-1)));

  if (questionLineIndex >= 0) {
    const title = lines[questionLineIndex]!.trim();
    const description = lines
      .filter((_, index) => index !== questionLineIndex)
      .join("\n")
      .trim();
    return { title, description: description || null };
  }

  const questionMarkIndex = normalizedMessage.search(SENTENCE_QUESTION_MARK);
  if (questionMarkIndex >= 0) {
    return {
      title: normalizedMessage.slice(0, questionMarkIndex + 1).trim(),
      description: normalizedMessage.slice(questionMarkIndex + 1).trim() || null,
    };
  }

  return {
    title: resolve(msg("Confirm action")),
    description: normalizedMessage || resolve(msg("This action requires your confirmation.")),
  };
}

export function ConfirmDialogHost() {
  const m = useMessages();
  const ownerDocument = usePortalContainer()?.ownerDocument ?? document;
  const subscribe = subscribeConfirmDialogHostForDocument(ownerDocument);
  const state = useSyncExternalStore(subscribe, readConfirmDialogState, readConfirmDialogState);
  const ownsState = state.status !== "idle" && readConfirmDialogTargetDocument() === ownerDocument;

  const copy = resolveConfirmDialogCopy(ownsState ? state.message : "", m);
  const confirmVariant = ownsState ? state.variant : "default";
  const focusConfirm = ownsState && state.initialFocus === "confirm";
  const details = ownsState ? state.details : null;
  const onCancel = () => respondToConfirmDialog(false);
  const onConfirm = () => respondToConfirmDialog(true);

  return (
    <AlertDialog
      open={ownsState && state.status === "confirming"}
      onOpenChange={(open) => {
        if (!open && ownsState) onCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open && ownsState) completeConfirmDialogClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader className={details ? "shrink-0" : undefined}>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          {copy.description ? (
            <AlertDialogDescription className="whitespace-pre-line">
              {copy.description}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {details ? (
          <ScrollArea scrollFade>
            <div className="px-6 pb-4">{details}</div>
          </ScrollArea>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {focusConfirm && confirmVariant === "default" ? (
            <AlertDialogAction onClick={onConfirm}>
              <T>Confirm</T>
            </AlertDialogAction>
          ) : (
            <Button variant={confirmVariant} onClick={onConfirm}>
              <T>Confirm</T>
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
