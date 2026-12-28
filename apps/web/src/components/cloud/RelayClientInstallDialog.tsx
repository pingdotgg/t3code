import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useSyncExternalStore } from "react";
import type { RelayClientInstallProgressStage } from "@t3tools/contracts/relayClient";

import {
  completeRelayClientInstallDialogClose,
  readRelayClientInstallDialogState,
  respondToRelayClientInstallConfirmation,
  subscribeRelayClientInstallDialog,
} from "../../cloud/relayClientInstallDialog";
import { Button } from "../ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";

const installSteps: ReadonlyArray<{
  readonly stage: RelayClientInstallProgressStage;
  readonly label: string;
}> = [
  { stage: "checking", label: msg("Checking current installation") },
  { stage: "waiting_for_lock", label: msg("Waiting for installer") },
  { stage: "downloading", label: msg("Downloading relay client") },
  { stage: "verifying", label: msg("Verifying download") },
  { stage: "installing", label: msg("Installing relay client") },
  { stage: "validating", label: msg("Validating executable") },
  { stage: "activating", label: msg("Activating installation") },
];

export function RelayClientInstallDialog() {
  const state = useSyncExternalStore(
    subscribeRelayClientInstallDialog,
    readRelayClientInstallDialogState,
    readRelayClientInstallDialogState,
  );
  const gt = useGT();
  const m = useMessages();
  const view = state.status === "closing" ? state.view : state;
  const isConfirming = view.status === "confirming";
  const isInstalling = view.status === "installing";
  const activeStepIndex = isInstalling
    ? installSteps.findIndex(({ stage }) => stage === view.stage)
    : -1;
  const activeStep = installSteps[activeStepIndex];

  return (
    <AlertDialog
      open={state.status === "confirming" || state.status === "installing"}
      onOpenChange={(open) => {
        if (!open && isConfirming) {
          respondToRelayClientInstallConfirmation(false);
        }
      }}
      onOpenChangeComplete={(open) => {
        if (!open) {
          completeRelayClientInstallDialogClose();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isInstalling ? gt`Installing relay client` : gt`Install relay client?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isInstalling
              ? gt`T3 Code is preparing this environment for secure access through T3 Connect.`
              : gt`T3 Code needs the relay client to make this environment available through T3 Connect.`}
          </AlertDialogDescription>
          {view.status === "confirming" ? (
            <AlertDialogDescription>
              <T>
                T3 Code will download and install version <Var>{view.version}</Var> locally.
              </T>
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {isInstalling ? (
          <div className="space-y-2.5 px-6 pb-6">
            <div className="flex items-center justify-between gap-3 text-sm">
              <p aria-live="polite" className="font-medium text-foreground">
                {activeStep ? m(activeStep.label) : null}
              </p>
              <p className="shrink-0 tabular-nums text-muted-foreground">
                {gt`${{ step: activeStepIndex + 1 }} of ${{ total: installSteps.length }}`}
              </p>
            </div>
            <progress
              aria-label={gt`Relay client installation progress`}
              className="h-2 w-full appearance-none overflow-hidden rounded-full bg-muted forced-colors:border [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary forced-colors:[&::-moz-progress-bar]:bg-[Highlight] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary forced-colors:[&::-webkit-progress-value]:bg-[Highlight]"
              max={installSteps.length}
              value={activeStepIndex + 1}
            />
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>Keep T3 Code open while the relay client is installed.</T>
            </p>
          </div>
        ) : null}
        {isConfirming ? (
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="soft" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <AlertDialogAction onClick={() => respondToRelayClientInstallConfirmation(true)}>
              <T>Download and install</T>
            </AlertDialogAction>
          </AlertDialogFooter>
        ) : null}
      </AlertDialogPopup>
    </AlertDialog>
  );
}
