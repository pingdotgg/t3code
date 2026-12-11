import { msg, T, useMessages } from "gt-react";
import { useId, useRef, useSyncExternalStore } from "react";

import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  respondToConfirmDialog,
  setConfirmDialogChecked,
  subscribeConfirmDialogHost,
} from "../confirmDialog";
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
import { cn } from "~/lib/utils";
import type { MessageResolver } from "../i18n/messages";

type ConfirmationCopy = {
  readonly title: string;
  readonly description: string | null;
};

// LocalApi.confirm takes one string; translated questions may end in a full-width mark.
const QUESTION_MARK = /[?？]/;

function resolveConfirmDialogCopy(message: string, resolve: MessageResolver): ConfirmationCopy {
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

  const questionMarkIndex = normalizedMessage.search(QUESTION_MARK);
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
  const state = useSyncExternalStore(
    subscribeConfirmDialogHost,
    readConfirmDialogState,
    readConfirmDialogState,
  );
  const checkboxId = useId();
  const checkboxDescriptionId = useId();
  const popupRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  const copy = resolveConfirmDialogCopy(state.status === "idle" ? "" : state.message, m);
  const confirmVariant = state.status === "idle" ? "default" : state.variant;
  const confirmTakesFocus =
    state.status !== "idle" && state.initialFocus === "confirm" && confirmVariant === "default";
  const checkbox = state.status === "idle" ? undefined : state.checkbox;
  const isMultilineDescription = Boolean(checkbox?.description?.includes("\n"));
  const onCancel = () => respondToConfirmDialog(false);
  const onConfirm = () => respondToConfirmDialog(true);

  return (
    <AlertDialog
      open={state.status === "confirming"}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) completeConfirmDialogClose();
      }}
    >
      <AlertDialogPopup
        ref={popupRef}
        // Base UI would otherwise focus the checkbox first. Touch opens keep focusing the popup.
        {...(!confirmTakesFocus && checkbox !== undefined
          ? {
              initialFocus: (openType: string) =>
                openType === "touch" ? popupRef.current : (cancelButtonRef.current ?? true),
            }
          : {})}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          {copy.description ? (
            <AlertDialogDescription className="whitespace-pre-line">
              {copy.description}
            </AlertDialogDescription>
          ) : null}
          {checkbox ? (
            <div className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 text-left">
              <span className="mt-0.5 flex">
                <Checkbox
                  id={checkboxId}
                  aria-describedby={checkbox.description ? checkboxDescriptionId : undefined}
                  checked={state.status !== "idle" && state.checked}
                  onCheckedChange={(checked) => setConfirmDialogChecked(checked === true)}
                />
              </span>
              <label
                htmlFor={checkboxId}
                className="cursor-pointer text-sm font-medium wrap-anywhere text-foreground"
              >
                {checkbox.label}
              </label>
              {checkbox.description ? (
                <p
                  id={checkboxDescriptionId}
                  // A long worktree list scrolls, so keyboard users need to reach it.
                  tabIndex={isMultilineDescription ? 0 : undefined}
                  className={cn(
                    "col-start-2 text-xs whitespace-pre-line wrap-anywhere text-muted-foreground",
                    isMultilineDescription &&
                      "-mx-1.5 max-h-32 overflow-y-auto overscroll-contain rounded-sm px-1.5 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  )}
                >
                  {checkbox.description}
                </p>
              ) : null}
            </div>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose ref={cancelButtonRef} render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {confirmTakesFocus ? (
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
