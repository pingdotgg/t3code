import type { EnvironmentId, JiraAgentWizardStep } from "@t3tools/contracts";
import { create } from "zustand";

import type { JiraAgentAccountRef } from "./jiraAgentShared";

interface JiraAgentWizardState {
  readonly open: {
    readonly environmentId: EnvironmentId;
    /** Overrides the server's `resumeStep`, e.g. when editing a route or reconnecting. */
    readonly step: JiraAgentWizardStep | null;
    /** The agent account to work on; null (the field) means pick one in step 1. */
    readonly account: { readonly ref: JiraAgentAccountRef } | null;
  } | null;
  readonly openWizard: (
    environmentId: EnvironmentId,
    options?: {
      readonly step?: JiraAgentWizardStep | undefined;
      readonly account?: JiraAgentAccountRef;
    },
  ) => void;
  readonly closeWizard: () => void;
}

export const useJiraAgentWizardStore = create<JiraAgentWizardState>((set) => ({
  open: null,
  openWizard: (environmentId, options) =>
    set({
      open: {
        environmentId,
        step: options?.step ?? null,
        account: options?.account === undefined ? null : { ref: options.account },
      },
    }),
  closeWizard: () => set({ open: null }),
}));

export const openJiraAgentWizard = (
  environmentId: EnvironmentId,
  options?: {
    readonly step?: JiraAgentWizardStep | undefined;
    readonly account?: JiraAgentAccountRef;
  },
) => useJiraAgentWizardStore.getState().openWizard(environmentId, options);
