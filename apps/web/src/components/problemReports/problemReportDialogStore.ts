import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DetectedProblem } from "@t3tools/contracts/problemReports";
import { create } from "zustand";

import { randomUUID } from "../../lib/randomUUID";

interface ProblemReportDialogState {
  readonly open: boolean;
  /** The id the report is sent with; kept across retries of one dialog. */
  readonly reportId: string;
  /** What the desktop detected, or null for a report the person started. */
  readonly detected: DetectedProblem | null;
  /** The machine whose Tandem a report is about, or null for a report about the app. */
  readonly tandemOn: EnvironmentId | null;
  readonly openManual: () => void;
  readonly openTandem: (environmentId: EnvironmentId) => void;
  readonly openDetected: (problem: DetectedProblem) => void;
  readonly close: () => void;
}

export const useProblemReportDialogStore = create<ProblemReportDialogState>((set, get) => ({
  open: false,
  reportId: "",
  detected: null,
  tandemOn: null,
  openManual: () => {
    if (get().open) return;
    set({ open: true, reportId: randomUUID(), detected: null, tandemOn: null });
  },
  openTandem: (tandemOn) => {
    if (get().open) return;
    set({ open: true, reportId: randomUUID(), detected: null, tandemOn });
  },
  openDetected: (problem) => {
    if (get().open) return;
    set({ open: true, reportId: problem.id, detected: problem, tandemOn: null });
  },
  close: () => set({ open: false }),
}));

export const openTandemReportDialog = (environmentId: EnvironmentId) =>
  useProblemReportDialogStore.getState().openTandem(environmentId);

export const openProblemReportDialog = () => useProblemReportDialogStore.getState().openManual();
