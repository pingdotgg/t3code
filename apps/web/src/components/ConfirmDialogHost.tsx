import { msg, T, useMessages } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { confirmDialogsFor } from "../confirmDialog";
import { useOwnerWindow } from "../lib/ownerWindow";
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
import { Checkbox } from "./ui/checkbox";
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
  const queue = confirmDialogsFor(useOwnerWindow());
  const state = useSyncExternalStore(queue.subscribe, queue.read, queue.read);
  const [remembered, setRemembered] = useState(false);

  const copy = resolveConfirmDialogCopy(state.status === "idle" ? "" : state.message, m);
  const confirmVariant = state.status === "idle" ? "default" : state.variant;
  const focusConfirm = state.status !== "idle" && state.initialFocus === "confirm";
  const rememberLabel = state.status === "idle" ? undefined : state.rememberLabel;
  const details = state.status === "idle" ? null : state.details;
  const onCancel = () => queue.respond(state, false, rememberLabel !== undefined && remembered);
  const onConfirm = () => queue.respond(state, true, rememberLabel !== undefined && remembered);

  return (
    <AlertDialog
      open={state.status === "confirming"}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) {
          setRemembered(false);
          queue.completeClose(state);
        }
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
          {rememberLabel ? (
            <label className="mt-2 flex cursor-pointer items-center gap-2.5 text-left text-sm text-foreground select-none">
              <Checkbox
                checked={remembered}
                onCheckedChange={(checked) => setRemembered(checked === true)}
              />
              <span>{rememberLabel}</span>
            </label>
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
