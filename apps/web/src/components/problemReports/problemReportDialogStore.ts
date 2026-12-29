import type { DetectedProblem } from "@t3tools/contracts/problemReports";
import { create } from "zustand";

import { randomUUID } from "../../lib/randomUUID";

interface ProblemReportDialogState {
  readonly open: boolean;
  /** The id the report is sent with; kept across retries of one dialog. */
  readonly reportId: string;
  /** What the desktop detected, or null for a report the person started. */
  readonly detected: DetectedProblem | null;
  readonly openManual: () => void;
  readonly openDetected: (problem: DetectedProblem) => void;
  readonly close: () => void;
}

export const useProblemReportDialogStore = create<ProblemReportDialogState>((set, get) => ({
  open: false,
  reportId: "",
  detected: null,
  openManual: () => {
    if (get().open) return;
    set({ open: true, reportId: randomUUID(), detected: null });
  },
  openDetected: (problem) => {
    if (get().open) return;
    set({ open: true, reportId: problem.id, detected: problem });
  },
  close: () => set({ open: false }),
}));

export const openProblemReportDialog = () => useProblemReportDialogStore.getState().openManual();
