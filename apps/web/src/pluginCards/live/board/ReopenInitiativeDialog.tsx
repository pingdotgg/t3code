import { useAtomValue } from "@effect/atom-react";
import { initiativeReopenArgs, type PluginInitiativeReopenInput } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useId, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { runsAtoms } from "~/rpc/runs";

import { quoteShellArg } from "./closeInitiative.logic";
import { useReopenInitiative, type ReopenInitiativeTarget } from "./useReopenInitiative";

export function ReopenInitiativeDialog({
  target,
  environmentLabel,
  online,
  open,
  onClose,
}: {
  readonly target: ReopenInitiativeTarget;
  readonly environmentLabel: string | null;
  readonly online: boolean;
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const reasonId = useId();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<
    { readonly type: "refused"; readonly message: string } | { readonly type: "unknown" } | null
  >(null);
  const inFlight = useRef(false);
  const allowed =
    useAtomValue(runsAtoms.reopenInitiative.permissionAtom(target.environmentId)) === true;
  const submit = useReopenInitiative(target.environmentId);
  const input = {
    slug: target.slug,
    reason: reason.trim(),
    origin: "board",
  } satisfies PluginInitiativeReopenInput;
  const canConfirm = online && allowed && !busy && input.reason !== "";
  const command = [
    "dp",
    ...initiativeReopenArgs(input).map((arg) =>
      arg === "--reason=" ? "--reason=…" : quoteShellArg(arg),
    ),
  ].join(" ");

  const dismiss = () => {
    onClose();
    setReason("");
    setNotice(null);
  };

  const confirm = async () => {
    if (!canConfirm || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(null);
    const outcome = await submit(input);
    inFlight.current = false;
    setBusy(false);
    if (outcome.type === "reopened") {
      toastManager.add({ type: "success", title: gt("Reopened {title}", { title: target.title }) });
      dismiss();
    } else {
      setNotice(outcome);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !inFlight.current) dismiss();
      }}
    >
      <DialogPopup showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{gt("Reopen {title}?", { title: target.title })}</DialogTitle>
          {environmentLabel !== null && (
            <p className="text-xs text-muted-foreground">
              {gt("On {environment}", { environment: environmentLabel })}
            </p>
          )}
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={reasonId} className="text-sm font-medium">
              {gt("Reason")}
            </label>
            <Textarea
              id={reasonId}
              rows={2}
              required
              value={reason}
              readOnly={busy}
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
          {notice?.type === "refused" && (
            <p
              role="alert"
              className="text-xs wrap-anywhere whitespace-pre-wrap text-destructive-foreground"
            >
              {notice.message}
            </p>
          )}
          {notice?.type === "unknown" && (
            <p role="alert" className="text-xs wrap-anywhere text-warning-foreground">
              {gt("RuCode couldn't confirm the reopen. Check the Board before trying again.")}
            </p>
          )}
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">{gt("This command will run")}</span>
            <pre
              tabIndex={0}
              className="max-h-48 overflow-y-auto whitespace-pre-wrap break-all rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs"
            >
              {command}
            </pre>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={busy} />}>
            {gt("Cancel")}
          </DialogClose>
          <Button aria-busy={busy} disabled={!canConfirm} onClick={() => void confirm()}>
            {busy && <Spinner aria-hidden size="sm" />}
            {gt("Reopen initiative")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
