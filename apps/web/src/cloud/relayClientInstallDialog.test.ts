import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  cancelRelayClientInstall,
  completeRelayClientInstallDialogClose,
  finishRelayClientInstall,
  onRelayClientInstallCancel,
  requestRelayClientInstallConfirmation,
  respondToRelayClientInstallConfirmation,
} from "./relayClientInstallDialog";

describe("relay client install dialog coordinator", () => {
  // Each case starts from an idle dialog.
  beforeEach(() => {
    finishRelayClientInstall();
    completeRelayClientInstallDialogClose();
  });

  it.each(["before", "after"])("delivers cancellation %s the install subscribes", async (when) => {
    const confirmation = requestRelayClientInstallConfirmation("2026.10.0");
    respondToRelayClientInstallConfirmation(true);
    await expect(confirmation).resolves.toBe(true);
    if (when === "before") cancelRelayClientInstall();
    const cancelled = vi.fn();
    const unsubscribe = onRelayClientInstallCancel(cancelled);
    if (when === "after") cancelRelayClientInstall();
    cancelRelayClientInstall();
    expect(cancelled).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
