import { GrokIcon } from "./ui/GrokIcon.tsx";
import { lazy, Suspense } from "react";
import {
  BookOpenTextIcon,
  BotIcon,
  CalendarClockIcon,
  CpuIcon,
  MessageSquareTextIcon,
  RepeatIcon,
  UserIcon,
} from "lucide-react";
import { msg } from "gt-react";

// The pure host module, not the web extension API: the product entry imports
// this file while the connection runtime is still initializing, so nothing here
// may reach web state at module load. The UI below loads on first render.
import {
  defineExperimentalWebFeature,
  type ExperimentalWebThreadAccessoryProps,
  type ExperimentalWebThreadRowAccessoryProps,
} from "../../../apps/web/src/product/WebFeature.ts";
import { TasksWebRpcGroup } from "./rpc/tasksRpcGroup.ts";

const LazyTaskReminderNotifications = lazy(() =>
  import("./planner/reminders/TaskReminderNotifications.tsx").then((module) => ({
    default: module.TaskReminderNotifications,
  })),
);
const LazyThreadRunCounts = lazy(() =>
  import("./ui/TaskThreadRunCounts.tsx").then((module) => ({
    default: module.TaskThreadRunCounts,
  })),
);
const LazyThreadSeen = lazy(() =>
  import("./ui/TaskThreadRunCounts.tsx").then((module) => ({
    default: module.TaskThreadSeen,
  })),
);
const LazyReleaseBridgeCoordinator = lazy(() =>
  import("./ui/ReleaseBridgeCoordinator.tsx").then((module) => ({
    default: module.ReleaseBridgeCoordinator,
  })),
);
function ThreadRowRunCounts(props: ExperimentalWebThreadRowAccessoryProps) {
  return (
    <Suspense fallback={props.fallback}>
      <LazyThreadRunCounts {...props} />
    </Suspense>
  );
}

/** App-wide reminders and release bridge. */
function TaskCoordinators() {
  return (
    <>
      <Suspense fallback={null}>
        <LazyTaskReminderNotifications />
      </Suspense>
      <Suspense fallback={null}>
        <LazyReleaseBridgeCoordinator />
      </Suspense>
    </>
  );
}

/**
 * The open chat's run counts after its title; nothing while it has none. Being mounted only
 * for the open chat, it also marks the chat's finished runs seen when the person leaves.
 */
function ChatHeaderRunCounts(props: ExperimentalWebThreadAccessoryProps) {
  return (
    <Suspense fallback={null}>
      <LazyThreadRunCounts {...props} fallback={null} />
      <LazyThreadSeen {...props} />
    </Suspense>
  );
}

/**
 * Trusted build-time registration for the bundled first-party Tasks UI. Each
 * environment shows it once its server answers the Tasks RPC group.
 */
export const TASKS_WEB_FEATURE = defineExperimentalWebFeature({
  id: "cue.tasks.web",
  version: 1,
  rpcGroups: [TasksWebRpcGroup],
  threadRowAccessory: ThreadRowRunCounts,
  chatHeaderAccessory: ChatHeaderRunCounts,
  coordinator: TaskCoordinators,
  settings: [
    {
      id: "instructions",
      label: msg("Instructions"),
      path: "/settings/instructions",
      order: 40,
      icon: MessageSquareTextIcon,
      load: () => import("./settings/InstructionsSettingsPage.tsx"),
    },
  ],
  rightPanelSurfaces: [
    {
      id: "tasks",
      label: msg("Cue"),
      description: msg("Live threads, subagents, releases, and schedules."),
      shortcut: "K",
      icon: CpuIcon,
      load: () =>
        import("./ui/CueBrainView.tsx").then(({ CueBrainView }) => ({ default: CueBrainView })),
    },
    {
      id: "instructions",
      label: msg("Instructions"),
      description: msg("Universal and project CLAUDE.md, AGENTS.md, skills, and Cue rules."),
      shortcut: "C",
      icon: BookOpenTextIcon,
      load: () => import("./instructions/InstructionsPanel.tsx"),
    },
    {
      id: "grok-bot",
      label: msg("Grok Bot"),
      description: msg("Your Grok Bot, one session shared across every chat."),
      shortcut: "I",
      icon: GrokIcon,
      load: () => import("./ui/GrokBotPanel.tsx"),
    },
    // One entry per Tasks view, each without the switches' header. Letters free of core's.
    {
      id: "tasks.mine",
      label: msg("My tasks"),
      description: msg("Your own tasks, with the week on top."),
      shortcut: "Y",
      icon: UserIcon,
      load: () =>
        import("./ui/TasksPanel.tsx").then((module) => ({ default: module.MyTasksPanel })),
    },
    {
      id: "tasks.workers",
      label: msg("Worker tasks"),
      description: msg("The tasks your workers do."),
      shortcut: "W",
      icon: BotIcon,
      load: () =>
        import("./ui/TasksPanel.tsx").then((module) => ({ default: module.WorkerTasksPanel })),
    },
    {
      id: "tasks.automations",
      label: msg("Automations"),
      description: msg("Work your workers start on a schedule."),
      shortcut: "A",
      icon: CalendarClockIcon,
      load: () =>
        import("./ui/TasksPanel.tsx").then((module) => ({
          default: module.AutomationsEntryPanel,
        })),
    },
    {
      id: "tasks.routines",
      label: msg("My routines"),
      description: msg("Your own repeating habits and chores, with the week on top."),
      shortcut: "R",
      icon: RepeatIcon,
      load: () =>
        import("./ui/TasksPanel.tsx").then((module) => ({ default: module.RoutinesPanel })),
    },
  ],
  routes: [
    { id: "tasks", path: "/tasks", load: () => import("./ui/TasksRoute.tsx") },
    { id: "workers", path: "/workers", load: () => import("./ui/AgentsRoute.tsx") },
    { id: "agents", path: "/agents", load: () => import("./ui/AgentsRedirectRoute.tsx") },
    // Automations live on the Workers side of Tasks; old links redirect there.
    { id: "automations", path: "/automations", load: () => import("./ui/AutomationsRoute.tsx") },
  ],
});
