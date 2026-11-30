import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { useId, useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { runsAtoms } from "~/rpc/runs";
import { useEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

import { commandForEnvironment } from "../../components/chat/runs/runView.logic";
import {
  abandonPairCommand,
  DROP_REASON_MAX_CHARS,
  dropOutcome,
  dropReasonInput,
} from "./dropInitiative.logic";

/** @public */
export interface DropInitiativeRequest {
  readonly environmentId: EnvironmentId;
  readonly slug: string;
  readonly title: string;
}

type Notice = { readonly kind: "failed"; readonly message: string } | { readonly kind: "unknown" };

/** @public */
export function DropInitiativeDialog({
  request,
  onClose,
}: {
  readonly request: DropInitiativeRequest | null;
  readonly onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <AlertDialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      {request ? (
        <DropInitiativeDialogPopup
          key={`${request.environmentId}:${request.slug}`}
          request={request}
          busy={busy}
          onBusyChange={setBusy}
          onClose={onClose}
        />
      ) : null}
    </AlertDialog>
  );
}

function DropInitiativeDialogPopup({
  request,
  busy,
  onBusyChange,
  onClose,
}: {
  readonly request: DropInitiativeRequest;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { environmentId, slug, title } = request;
  const reasonId = useId();
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  // State alone lets a fast double click start a second drop before the disabled render lands.
  const inFlight = useRef(false);
  const [rawReason, setRawReason] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const drop = useAtomCommand(runsAtoms.dropInitiative, { reportFailure: false });
  const canDrop = useAtomValue(runsAtoms.dropInitiative.permissionAtom(environmentId));
  const environment = useEnvironment(environmentId);
  const { reason, tooLong } = dropReasonInput(rawReason);

  const handOverPairClose = async (dropReason: string) => {
    const { command, runsOnThisMachine } =
      environment === null
        ? { command: abandonPairCommand(slug, dropReason), runsOnThisMachine: false }
        : commandForEnvironment(abandonPairCommand(slug, dropReason), environment.entry);
    const copied = await writeTextToClipboard(command, {
      target: "command",
      unavailableMessage: msg("Clipboard API is unavailable while copying command."),
      failureMessage: msg("Failed to copy command to the clipboard."),
    }).then(
      () => true,
      () => false,
    );
    const where = environment?.label ?? environmentId;
    toastManager.add({
      type: copied ? "success" : "info",
      title: copied
        ? runsOnThisMachine
          ? gt("Dropped {title} · copied the command that closes its pair", { title })
          : gt("Dropped {title} · copied the command that closes its pair, for {environment}", {
              title,
              environment: where,
            })
        : runsOnThisMachine
          ? gt("Dropped {title} · run this in a terminal to close its pair", { title })
          : gt("Dropped {title} · run this in a terminal on {environment} to close its pair", {
              title,
              environment: where,
            }),
      description: command,
    });
  };

  const confirm = async () => {
    if (inFlight.current || reason === null || !canDrop) return;
    inFlight.current = true;
    onBusyChange(true);
    setNotice(null);
    const outcome = dropOutcome(await drop({ environmentId, input: { slug, reason } }));
    inFlight.current = false;
    onBusyChange(false);
    switch (outcome.kind) {
      case "dropped":
      case "already-closed":
        if (outcome.kind === "dropped" && outcome.pairOpen) {
          void handOverPairClose(reason);
        } else {
          toastManager.add(
            stackedThreadToast({ type: "success", title: gt("Dropped {title}", { title }) }),
          );
        }
        onClose();
        return;
      case "failed":
        setNotice({ kind: "failed", message: outcome.message });
        return;
      case "unknown":
        setNotice({ kind: "unknown" });
        return;
    }
  };

  const problem =
    notice?.kind === "failed"
      ? notice.message
      : notice?.kind === "unknown"
        ? gt("Couldn't confirm the drop. If the initiative is still listed, try again.")
        : tooLong
          ? gt("Use {max} characters or fewer.", { max: DROP_REASON_MAX_CHARS })
          : null;

  return (
    <AlertDialogPopup
      initialFocus={reasonRef}
      // Refocusing the opener after a pointer close shows its focus ring.
      finalFocus={(closeType) => closeType === "keyboard"}
    >
      <AlertDialogHeader>
        <AlertDialogTitle>{gt("Drop this initiative?")}</AlertDialogTitle>
        <AlertDialogDescription>
          {gt(
            "This marks {title} as dropped in dispatch. RuCode can't reopen it. Its threads and branches stay as they are.",
            { title },
          )}
        </AlertDialogDescription>
        <label htmlFor={reasonId} className="mt-3 text-sm font-medium">
          {gt("Why drop it?")}
        </label>
        <Textarea
          id={reasonId}
          ref={reasonRef}
          rows={2}
          value={rawReason}
          placeholder={gt("A few words for the board")}
          readOnly={busy}
          aria-invalid={tooLong || notice !== null}
          onChange={(event) => setRawReason(event.target.value)}
        />
        {problem !== null && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {problem}
          </p>
        )}
      </AlertDialogHeader>
      <AlertDialogFooter>
        {!canDrop && (
          <p className="self-center text-sm max-sm:order-1 max-sm:text-center sm:mr-auto">
            {gt("You don't have permission to drop initiatives here")}
          </p>
        )}
        <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
          {gt("Cancel")}
        </AlertDialogClose>
        <Button
          variant="destructive"
          disabled={busy || reason === null || !canDrop}
          onClick={() => void confirm()}
        >
          {busy && <Spinner size="sm" />}
          {gt("Drop initiative")}
        </Button>
      </AlertDialogFooter>
    </AlertDialogPopup>
  );
}
