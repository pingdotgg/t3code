import type { FactoryStatus } from "../types";

export interface PanelProps {
  readonly status: FactoryStatus;
  /** Epoch milliseconds, changes each minute. */
  readonly now: number;
}
