import { captainLinkOffer, linkForCaptain } from "@t3tools/client-runtime/state/captain-moves";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Result from "effect/Result";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useCaptainLinkStore } from "../captainLinkStore";
import { useEnvironmentLabel } from "../state/environments";
import { mintPairingCodeOn } from "../state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines } from "../state/peerLinks";
import { useAtomCommand } from "../state/use-atom-command";
import { DialogWindow } from "./DialogWindow";
import { LinkEnvironmentDialog } from "./settings/LinkedEnvironmentsSettings";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

type Request = ReturnType<typeof useCaptainLinkStore.getState>["requests"][number];

/** Asks for the link a captain needs to run a thread on another machine. */
export function CaptainLinkDialogHost() {
  const request = useCaptainLinkStore((state) => state.requests[0]);
  return request === undefined ? null : (
    <DialogWindow key={request.id} onWindowClosed={() => request.answer(false)}>
      <CaptainLinkDialog request={request} />
    </DialogWindow>
  );
}

function CaptainLinkDialog({ request }: { readonly request: Request }) {
  const gt = useGT();
  const m = useMessages();
  const source = request.captainEnvironmentId;
  const target = request.threadEnvironmentId;
  const machine = useLinkableMachines(source, true).find(
    (candidate) => candidate.environmentId === target,
  );
  const sourceLabel = useEnvironmentLabel(source) ?? "";
  const targetLabel = useEnvironmentLabel(target) ?? machine?.label ?? "";
  // The failure cause holds the request, and with it the code; keep it out of the console.
  const link = useAtomCommand(peerLinkEnvironment.link, {
    label: "link for a captain",
    reportFailure: false,
    reportDefect: false,
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [form, setForm] = useState(false);
  const names = { source: sourceLabel, target: targetLabel };
  const offer = captainLinkOffer(names, m);

  if (form) {
    return (
      <LinkEnvironmentDialog
        environmentId={source}
        open
        // The server says whether what was linked is enough when the move goes again.
        onLinked={() => request.answer(true)}
        onOpenChange={(open) => {
          if (!open) request.answer(false);
        }}
        prefill={{ choice: target, access: "full-access" }}
      />
    );
  }

  const confirm = async () => {
    setBusy(true);
    setFailure(null);
    const failed = await linkForCaptain(
      {
        names,
        machine,
        mint: mintPairingCodeOn,
        link: async (input) => {
          const result = await link({ environmentId: source, input });
          return result._tag === "Success"
            ? Result.succeed(result.value)
            : Result.fail(squashAtomCommandFailure(result));
        },
      },
      m,
    );
    setBusy(false);
    if (failed === null) request.answer(true);
    else setFailure(failed);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) request.answer(false);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{offer.title}</DialogTitle>
          <DialogDescription>{offer.message}</DialogDescription>
        </DialogHeader>
        {failure === null ? null : (
          <DialogPanel>
            <p role="alert" className="text-sm text-destructive-foreground">
              {failure}
            </p>
          </DialogPanel>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => request.answer(false)}>
            {offer.cancel}
          </Button>
          {failure === null ? null : (
            <Button variant="outline" disabled={busy} onClick={() => setForm(true)}>
              {offer.another}
            </Button>
          )}
          <Button disabled={busy} onClick={() => void confirm()}>
            {busy ? gt`Linking…` : offer.confirm}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
