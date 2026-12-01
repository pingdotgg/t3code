import type { EnvironmentId } from "@t3tools/contracts";

export interface LabServantEnvironmentSectionsProps {
  readonly environmentId: EnvironmentId;
  /** An environment record id, or `"source"`. */
  readonly target: string;
  /** The thread's right panel, or the LabServant page's environment pane. */
  readonly surface: "panel" | "page";
  readonly tab?: "health" | "git" | "logs" | "settings";
}

/** @public The page and panel (T8, T9) render it. Status, Health, Git, Logs and actions for one target; T9 replaces this stub. */
export function LabServantEnvironmentSections(_props: LabServantEnvironmentSectionsProps) {
  return null;
}
