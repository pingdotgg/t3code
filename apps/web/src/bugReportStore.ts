import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";

export const useBugReportStore = create<{
  readonly open: boolean;
  readonly environmentId: EnvironmentId | null;
}>(() => ({ open: false, environmentId: null }));

/** `environmentId` is the server whose recent log the report may include. */
export const openBugReport = (environmentId: EnvironmentId | null) =>
  useBugReportStore.setState({ open: true, environmentId });

export const closeBugReport = () => useBugReportStore.setState({ open: false });
