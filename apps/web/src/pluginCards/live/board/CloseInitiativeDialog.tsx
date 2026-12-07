import { CONSULT_SKIP_MIN_WORDS, type PluginInitiativeCloseInput } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useId, useReducer, useRef, useState, type ComponentProps } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Radio, RadioGroup } from "~/components/ui/radio-group";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";

import {
  canConfirm,
  closeCommandLines,
  closeInput,
  closeNotice,
  closeReducer,
  initialCloseState,
  noteFieldLabel,
  type CloseDialogTarget,
  type CloseSubmitOutcome,
} from "./closeInitiative.logic";

export type { CloseDialogTarget, CloseSubmitOutcome } from "./closeInitiative.logic";

export type CloseDialogFinalFocus = ComponentProps<typeof DialogPopup>["finalFocus"];

export function CloseInitiativeDialog({
  target,
  finalFocus,
  onOpenChange,
  submit,
}: {
  readonly target: CloseDialogTarget | null;
  readonly finalFocus?: CloseDialogFinalFocus;
  readonly onOpenChange: (open: boolean) => void;
  readonly submit: (input: PluginInitiativeCloseInput) => Promise<CloseSubmitOutcome>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && busy) return;
        onOpenChange(open);
      }}
    >
      <DialogPopup finalFocus={finalFocus}>
        {target ? (
          <CloseDialogBody
            key={`${target.environmentLabel ?? ""}:${target.slug}`}
            target={target}
            busy={busy}
            onBusyChange={setBusy}
            onOpenChange={onOpenChange}
            submit={submit}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function CloseDialogBody({
  target,
  busy,
  onBusyChange,
  onOpenChange,
  submit,
}: {
  readonly target: CloseDialogTarget;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly submit: (input: PluginInitiativeCloseInput) => Promise<CloseSubmitOutcome>;
}) {
  const gt = useGT();
  const m = useMessages();
  const noteId = useId();
  const skipId = useId();
  // State alone lets a fast double click start a second close before the disabled render lands.
  const inFlight = useRef(false);
  const [state, dispatch] = useReducer(closeReducer, target, initialCloseState);

  const input = closeInput(target, state);
  const lines = closeCommandLines(input, target.pairOpen);
  const confirmEnabled = canConfirm(target, state);
  const notice = closeNotice(state);
  const submitting = state.phase.tag === "submitting";
  const checkoutChanged = state.phase.tag === "target-changed";

  const confirm = async () => {
    if (inFlight.current || !confirmEnabled) return;
    inFlight.current = true;
    onBusyChange(true);
    dispatch({ type: "submit" });
    const result = await submit(input).catch((): CloseSubmitOutcome => ({ type: "unknown" }));
    inFlight.current = false;
    onBusyChange(false);
    dispatch({ type: "settled", result });
    if (result.type === "closed") onOpenChange(false);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {target.kind === "dropped"
            ? gt("Drop {title}?", { title: target.title })
            : gt("Close {title}?", { title: target.title })}
        </DialogTitle>
        {target.environmentLabel !== null && (
          <p className="text-xs text-muted-foreground">
            {gt("On {environment}", { environment: target.environmentLabel })}
          </p>
        )}
        <DialogDescription>
          {gt(
            "Closing is recorded in the dispatch ledger. Choose Reopen… on the card in Done to bring it back.",
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {target.kind === "done" && (
          <RadioGroup
            aria-label={gt("Outcome")}
            value={state.outcome}
            disabled={busy || checkoutChanged}
            onValueChange={(value) =>
              dispatch({
                type: "outcome",
                outcome: value === "unverified" ? "unverified" : "verified",
              })
            }
          >
            <label className="flex items-start gap-2 text-sm">
              <Radio value="verified" className="mt-0.5" />
              <span className="flex flex-col">
                {gt("Verified")}
                <span className="text-xs text-muted-foreground">
                  {gt("The result was used. The evidence is recorded.")}
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <Radio value="unverified" className="mt-0.5" />
              <span className="flex flex-col">
                {gt("Unverified")}
                <span className="text-xs text-muted-foreground">
                  {gt("Finished, but the result has not been used yet.")}
                </span>
              </span>
            </label>
          </RadioGroup>
        )}
        {target.kind === "dropped" && (
          <p className="text-xs text-muted-foreground">
            {gt("Dropped: the work was abandoned. The review check is skipped.")}
          </p>
        )}
        <div className="flex flex-col gap-1.5">
          <label htmlFor={noteId} className="text-sm font-medium">
            {m(noteFieldLabel(state.outcome))}
          </label>
          <Textarea
            id={noteId}
            rows={2}
            value={state.note}
            readOnly={busy || checkoutChanged}
            onChange={(event) => dispatch({ type: "note", value: event.target.value })}
          />
        </div>
        {state.skipRevealed && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={skipId} className="text-sm font-medium">
              {gt("Skip the review check")}
            </label>
            <Textarea
              id={skipId}
              rows={2}
              value={state.skipReason}
              readOnly={busy}
              placeholder={gt("Why skip it? At least {count} words.", {
                count: CONSULT_SKIP_MIN_WORDS,
              })}
              onChange={(event) => dispatch({ type: "skipReason", value: event.target.value })}
            />
          </div>
        )}
        {notice !== null && (
          <p
            role="alert"
            className={
              notice.kind === "verbatim"
                ? "text-xs wrap-anywhere whitespace-pre-wrap text-destructive-foreground"
                : "text-xs wrap-anywhere text-warning-foreground"
            }
          >
            {notice.kind === "verbatim" ? notice.text : m(notice.message)}
          </p>
        )}
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">
            {lines.length > 1
              ? gt("These commands will run, in order")
              : gt("This command will run")}
          </span>
          <pre
            tabIndex={0}
            className="max-h-48 overflow-y-auto whitespace-pre-wrap break-all rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs"
          >
            {lines.join("\n")}
          </pre>
        </div>
      </DialogPanel>
      <DialogFooter>
        {!target.interactive && (
          <p className="self-center text-sm text-muted-foreground max-sm:order-1 max-sm:text-center sm:mr-auto">
            {gt("This card can't be closed right now.")}
          </p>
        )}
        <DialogClose render={<Button variant="outline" disabled={busy} />}>
          {checkoutChanged ? gt("Close") : gt("Cancel")}
        </DialogClose>
        {!checkoutChanged && (
          <Button
            variant={target.kind === "dropped" ? "destructive" : "default"}
            disabled={!confirmEnabled}
            onClick={() => void confirm()}
          >
            {submitting && <Spinner size="sm" />}
            {target.kind === "dropped" ? gt("Drop initiative") : gt("Close initiative")}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
