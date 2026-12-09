import type { DeviceServiceState, ScopedThreadRef } from "@t3tools/contracts";

import { useRightPanelStore } from "~/rightPanelStore";
import { DeviceSetup } from "../device/DeviceSetup";
import { Dialog } from "../ui/dialog";
import { WizardPopup } from "../ui/wizard";

export default function DeviceSetupDialogContent(props: {
  readonly open: boolean;
  readonly threadRef: ScopedThreadRef | null;
  readonly state: DeviceServiceState;
  readonly onClose: () => void;
}) {
  const { threadRef } = props;
  return (
    <Dialog
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) props.onClose();
      }}
    >
      <WizardPopup>
        {threadRef ? (
          <DeviceSetup
            environmentId={threadRef.environmentId}
            state={props.state}
            onComplete={() => {
              useRightPanelStore.getState().open(threadRef, "device");
              props.onClose();
            }}
          />
        ) : null}
      </WizardPopup>
    </Dialog>
  );
}
