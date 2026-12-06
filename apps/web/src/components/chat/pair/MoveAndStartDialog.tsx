import { T, useGT, Var } from "gt-react";

import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Spinner } from "../../ui/spinner";
import type { PickerMachineInput, PickerRow } from "./machinePicker.logic";
import { MachineSummary } from "./PairMachinePicker";

/** Confirms moving the planner's chat to `target` and starting the pair there. */
export function MoveAndStartDialog({
  slug,
  current,
  target,
  otherAccount,
  running,
  onConfirm,
  onCancel,
}: {
  readonly slug: string;
  readonly current: PickerMachineInput;
  readonly target: PickerRow;
  readonly otherAccount: boolean;
  readonly running: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const machine = target.input.label;
  const account = target.input.account ?? "";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !running) onCancel();
      }}
    >
      <DialogPopup className="max-w-lg" showCloseButton={!running}>
        <DialogHeader>
          <DialogTitle>
            {otherAccount
              ? gt("Move to the {account} account and start the pair?", { account })
              : gt("Move to {machine} and start the pair?", { machine })}
          </DialogTitle>
          <DialogDescription>
            {otherAccount ? (
              <T>
                From now on this conversation lives in the <Var>{account}</Var> account on{" "}
                <Var>{machine}</Var>, with its code, including commits you have not pushed and
                uncommitted changes. The <Var>{current.account ?? ""}</Var> account keeps a
                read-only copy.
              </T>
            ) : (
              <T>
                The thread moves with its conversation and its code, including commits you have not
                pushed and uncommitted changes. This copy becomes read-only.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <span className="flex min-w-0 flex-col gap-0.5 text-sm">
              <MachineSummary row={target} />
            </span>
            <p className="text-muted-foreground text-sm">
              <T>
                Once it's there, the <Var>{slug}</Var> pair starts on <Var>{machine}</Var>: the
                planner, Driver and Supervisor all run there.
              </T>
            </p>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onCancel} disabled={running}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" onClick={onConfirm} disabled={running}>
            {running ? (
              <>
                <Spinner size="sm" />
                {gt("Moving and starting…")}
              </>
            ) : otherAccount ? (
              gt("Move to the {account} account and start", { account })
            ) : (
              gt("Move to {machine} and start", { machine })
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
