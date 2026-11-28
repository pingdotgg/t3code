import type { WorkMode } from "@t3tools/contracts";
import { workModeFromSlashCommand } from "@t3tools/shared/workMode";
import { BotIcon, BugIcon, NetworkIcon, PencilRulerIcon, type LucideIcon } from "lucide-react";

export const composerWorkModes: ReadonlyArray<{
  readonly mode: WorkMode;
  readonly label: string;
  readonly description: string;
  readonly icon: LucideIcon;
}> = [
  { mode: "build", label: "Build", description: "Implement the task", icon: BotIcon },
  { mode: "plan", label: "Plan", description: "Investigate before editing", icon: PencilRulerIcon },
  { mode: "debug", label: "Debug", description: "Find and verify the root cause", icon: BugIcon },
  {
    mode: "swarm",
    label: "Megathread",
    description: "Run one feature through worker subthreads",
    icon: NetworkIcon,
  },
];

export const composerWorkModeById = Object.fromEntries(
  composerWorkModes.map((option) => [option.mode, option]),
) as Record<WorkMode, (typeof composerWorkModes)[number]>;

export type WorkModeSlashCommand = "plan" | "default" | "build" | "debug" | "swarm";

export const workModeSlashCommandItems = [
  {
    id: "slash:build",
    type: "slash-command",
    command: "build",
    label: "/build",
    description: "Switch this thread to Build",
  },
  {
    id: "slash:plan",
    type: "slash-command",
    command: "plan",
    label: "/plan",
    description: "Switch this thread into plan mode",
  },
  {
    id: "slash:debug",
    type: "slash-command",
    command: "debug",
    label: "/debug",
    description: "Switch this thread to Debug",
  },
  {
    id: "slash:swarm",
    type: "slash-command",
    command: "swarm",
    label: "/swarm",
    description: "Switch this thread to Megathread",
  },
  {
    id: "slash:default",
    type: "slash-command",
    command: "default",
    label: "/default",
    description: "Return this thread to normal chat mode",
  },
] as const;

/** A message that is only a work-mode command switches modes instead of sending. */
export function parseStandaloneWorkModeCommand(text: string): WorkMode | null {
  const command = /^\/(plan|default|build|debug|swarm)\s*$/i.exec(text.trim())?.[1];
  return command ? workModeFromSlashCommand(command.toLowerCase()) : null;
}

/** Applies a work-mode command picked from the slash menu; false for any other command. */
export function applyWorkModeSlashCommand(
  command: string,
  onWorkModeChange: (mode: WorkMode) => void,
): boolean {
  const mode = workModeFromSlashCommand(command);
  if (mode === null) return false;
  onWorkModeChange(mode);
  return true;
}

/** Shift+Tab toggles between Plan and Build. */
export function applyWorkModeShortcut(
  key: string,
  event: KeyboardEvent,
  workMode: WorkMode,
  onWorkModeChange: (mode: WorkMode) => void,
): boolean {
  if (
    key !== "Tab" ||
    !event.shiftKey ||
    event.isComposing ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey
  ) {
    return false;
  }
  onWorkModeChange(workMode === "plan" ? "build" : "plan");
  return true;
}
