// The fork does not translate: upstream files take the fork's English text from here.

export const WHILE_IDLE_COMPACTING_LABEL = "Compacting while idle…";
export const WHILE_IDLE_COMPACTION_TITLE = "Context automatically compacted while idle";
export const AUTO_WINDOW_COMPACTING_LABEL = "Auto-compacting context…";
export const AUTO_WINDOW_COMPACTION_TITLE = "Context automatically compacted";

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

export function forkToolSummaryLabel(count: number, done: boolean): string {
  return `${done ? "Used" : "Tried to use"} the Dashboard ${counted(count, "time")}`;
}
