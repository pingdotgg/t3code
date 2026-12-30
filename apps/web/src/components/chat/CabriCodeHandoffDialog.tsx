import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { handoffRecipientChoices } from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  HANDOFF_NOTE_MAX_LENGTH,
  HANDOFF_TITLE_MAX_LENGTH,
} from "@t3tools/contracts/cabricodeCloud";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { handoffRecipientsAtom, sendHandoff } from "~/cloud/cabricodeMultiplayer";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { teammateHandoffDialog } from "./cabricodeHandoffDialogState";

export function CabriCodeHandoffDialogHost() {
  const request = useAtomValue(teammateHandoffDialog.atom);
  if (request === null) return null;
  const close = () => teammateHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <HandoffDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

type SendState =
  | { readonly status: "idle" }
  | { readonly status: "sending" }
  | { readonly status: "failed"; readonly message: string };

function HandoffDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const recipients = useAtomValue(handoffRecipientsAtom(threadRef.environmentId));
  const reload = useAtomRefresh(handoffRecipientsAtom(threadRef.environmentId));
  const send = useAtomCommand(sendHandoff, { reportFailure: false });
  const [to, setTo] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [state, setState] = useState<SendState>({ status: "idle" });
  const busy = state.status === "sending";

  const orgId = AsyncResult.getOrElse(recipients, () => null)?.orgId;
  const { people, teams, failed, problem } = handoffRecipientChoices(recipients, m);
  const options = [...people, ...teams];
  const recipient = options.find(({ value }) => value === to);

  const submit = async () => {
    if (orgId === undefined || recipient === undefined || title.trim() === "") return;
    setState({ status: "sending" });
    const result = await send({
      orgId,
      handoff: { ...threadRef, title: title.trim(), note: note.trim(), ...recipient.input },
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Handed off to ${{ name: recipient.label }}`,
      });
      onClose();
    } else if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
    } else {
      setState({
        status: "failed",
        message: sharedThreadErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Hand off to a teammate</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Asks someone to take a look at this thread. They see what you write here, and open
                the thread with their own access to this environment.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <fieldset disabled={busy} className="space-y-4">
              <div className="space-y-1.5">
                <span id={`${id}-to`} className="text-xs font-medium">
                  <T context="who receives a handoff">To</T>
                </span>
                <Select
                  value={recipient?.value ?? null}
                  onValueChange={(value) => setTo(value)}
                  disabled={busy || options.length === 0}
                >
                  <SelectTrigger aria-labelledby={`${id}-to`}>
                    <SelectValue>
                      {recipient?.label ??
                        (orgId === undefined && problem === null
                          ? gt`Loading…`
                          : gt`Choose a teammate or a team`)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {[
                      { label: gt`People`, choices: people },
                      { label: gt`Teams`, choices: teams },
                    ]
                      .filter(({ choices }) => choices.length > 0)
                      .map(({ label, choices }) => (
                        <SelectGroup key={label}>
                          <SelectGroupLabel>{label}</SelectGroupLabel>
                          {choices.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor={`${id}-title`} className="text-xs font-medium">
                  <T context="the title of a handoff">Title</T>
                </label>
                <Input
                  id={`${id}-title`}
                  value={title}
                  maxLength={HANDOFF_TITLE_MAX_LENGTH}
                  placeholder={gt`What should they look at?`}
                  onChange={(event) => setTitle(event.currentTarget.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor={`${id}-note`} className="text-xs font-medium">
                  <T>Note (optional)</T>
                </label>
                <Textarea
                  id={`${id}-note`}
                  value={note}
                  maxLength={HANDOFF_NOTE_MAX_LENGTH}
                  onChange={(event) => setNote(event.currentTarget.value)}
                />
              </div>
              {problem !== null ? (
                <div className="flex items-center gap-2">
                  <p role="alert" className="text-muted-foreground text-xs">
                    {problem}
                  </p>
                  {failed ? (
                    <Button size="xs" variant="outline" onClick={reload}>
                      <T>Try again</T>
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {state.status === "failed" ? (
                <p role="alert" className="text-destructive text-xs">
                  {state.message}
                </p>
              ) : null}
            </fieldset>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy || recipient === undefined || title.trim() === ""}
            >
              {busy ? gt`Sending…` : gt({ context: "verb, give a thread to a teammate" })`Hand off`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
