import type { EnvironmentId, LinearAgentWizardStep } from "@t3tools/contracts";
import { create } from "zustand";

interface LinearAgentWizardState {
  readonly open: {
    readonly environmentId: EnvironmentId;
    /** Overrides the server's `resumeStep`, e.g. when returning from Linear's install page. */
    readonly step: LinearAgentWizardStep | null;
  } | null;
  readonly openWizard: (environmentId: EnvironmentId, step?: LinearAgentWizardStep) => void;
  readonly closeWizard: () => void;
}

export const useLinearAgentWizardStore = create<LinearAgentWizardState>((set) => ({
  open: null,
  openWizard: (environmentId, step) => set({ open: { environmentId, step: step ?? null } }),
  closeWizard: () => set({ open: null }),
}));

export const openLinearAgentWizard = (environmentId: EnvironmentId, step?: LinearAgentWizardStep) =>
  useLinearAgentWizardStore.getState().openWizard(environmentId, step);
