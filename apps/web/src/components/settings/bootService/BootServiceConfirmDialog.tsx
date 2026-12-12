import { T, useGT, plural, part } from "gt-react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";

/** Confirms the server restart that turning the service on causes, naming the agents it restarts. */
export function BootServiceConfirmDialog({
  open,
  machineLabel,
  startsAt,
  agentNames,
  onAnswer,
}: {
  readonly open: boolean;
  readonly machineLabel: string;
  readonly startsAt: "boot" | "login";
  readonly agentNames: ReadonlyArray<string>;
  readonly onAnswer: (confirmed: boolean) => void;
}) {
  const gt = useGT();
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onAnswer(false);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {startsAt === "login"
              ? gt`Start RuCode when you log in to ${{ machine: machineLabel }}?`
              : gt`Start RuCode when ${{ machine: machineLabel }} boots?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {[
              gt`RuCode installs a background service on ${{ machine: machineLabel }} and restarts its server under that service.`,
              agentNames.length === 0
                ? null
                : gt`${plural({ count: agentNames.length }, { one: part`The agent running there (${{ names: agentNames.join(", ") }}) restarts with it and carries on from its last step.`, other: part`The ${{ count: agentNames.length }} agents running there (${{ names: agentNames.join(", ") }}) restart with it and carry on from their last step.` })}`,
              gt`Your threads and history are unaffected, and this app reconnects on its own.`,
            ]
              .filter((sentence) => sentence !== null)
              .join(" ")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button onClick={() => onAnswer(true)}>
            <T>Restart and turn on</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
