import type { EnvironmentId } from "@t3tools/contracts";
import { GrokIcon } from "./ui/GrokIcon.tsx";
import { lazy, Suspense, useCallback, useSyncExternalStore } from "react";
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
  type ExperimentalWebNotificationCardProps,
  type ExperimentalWebRightPanelThreadLauncher,
  type ExperimentalWebThreadAccessoryProps,
  type ExperimentalWebThreadRowAccessoryProps,
} from "../../../apps/web/src/product/WebFeature.ts";
import { TasksWebRpcGroup } from "./rpc/tasksRpcGroup.ts";
import { RememberedBotChatsHold } from "./bots/rememberedBotChats.ts";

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
// The thread menu asks synchronously, so its bot module loads with the headless bot-claims
// coordinator mounted app-wide. Until then the menu simply has no bot entry.
let botMenu: typeof import("./bots/botMenu.ts") | undefined;
const LazyBotThreadClaims = lazy(() =>
  Promise.all([import("./bots/Bots.tsx"), import("./bots/botMenu.ts")]).then(([bots, menu]) => {
    botMenu = menu;
    return { default: bots.BotThreadClaims };
  }),
);
const LazySidebarBots = lazy(() =>
  import("./bots/Bots.tsx").then((module) => ({ default: module.SidebarBots })),
);
const LazyReleaseBridgeCoordinator = lazy(() =>
  import("./ui/ReleaseBridgeCoordinator.tsx").then((module) => ({
    default: module.ReleaseBridgeCoordinator,
  })),
);
// The composer's `@` asks synchronously too; an open composer loads this module and the list.
let botRecipients: typeof import("./bots/botRecipients.ts") | undefined;
function subscribeBotRecipients(
  environmentId: ExperimentalWebThreadAccessoryProps["environmentId"],
  onChange: () => void,
) {
  if (botRecipients !== undefined) {
    return botRecipients.subscribeBotRecipients(environmentId, onChange);
  }
  let stop: (() => void) | undefined;
  let stopped = false;
  void import("./bots/botRecipients.ts").then((module) => {
    botRecipients = module;
    if (stopped) return;
    stop = module.subscribeBotRecipients(environmentId, onChange);
    onChange();
  });
  return () => {
    stopped = true;
    stop?.();
  };
}
// The right panel's "+" menu asks on render; its bot entries load with this module.
let botLaunchers: typeof import("./bots/botLaunchers.ts") | undefined;
const NO_BOT_LAUNCHERS: ReadonlyArray<ExperimentalWebRightPanelThreadLauncher> = [];
/** The bots the right panel's "+" menu opens as tabs, once their module and list have loaded. */
function useBotThreadLaunchers(environmentId: EnvironmentId | null) {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (environmentId === null) return () => {};
      let stop: (() => void) | undefined;
      let stopped = false;
      void import("./bots/botLaunchers.ts").then((module) => {
        botLaunchers = module;
        if (stopped) return;
        stop = module.subscribeBotLaunchers(environmentId, onChange);
        onChange();
      });
      return () => {
        stopped = true;
        stop?.();
      };
    },
    [environmentId],
  );
  return useSyncExternalStore(subscribe, () =>
    environmentId !== null && botLaunchers
      ? botLaunchers.readBotLaunchers(environmentId)
      : NO_BOT_LAUNCHERS,
  );
}

/**
 * A bot's own chat, once the Bots section has loaded. It stays in its bot's working project,
 * so other features leave out moving it.
 */
export const isBotChatThread = (thread: ExperimentalWebThreadAccessoryProps) =>
  botMenu?.isBotChat(thread) ?? false;
const LazyBotHeader = lazy(() =>
  import("./bots/Bots.tsx").then((module) => ({ default: module.BotHeader })),
);

const LazyBotMentionNotificationCard = lazy(() =>
  import("./bots/BotMentionNotificationCard.tsx").then((module) => ({
    default: module.BotMentionNotificationCard,
  })),
);

function BotMentionNotificationCardSlot(props: ExperimentalWebNotificationCardProps) {
  return (
    <Suspense fallback={null}>
      <LazyBotMentionNotificationCard {...props} />
    </Suspense>
  );
}

function ThreadRowRunCounts(props: ExperimentalWebThreadRowAccessoryProps) {
  return (
    <Suspense fallback={props.fallback}>
      <LazyThreadRunCounts {...props} />
    </Suspense>
  );
}

/** The Bots section in the left sidebar: each bot opens its own chat. */
function SidebarBots() {
  return (
    <Suspense fallback={<RememberedBotChatsHold />}>
      <LazySidebarBots />
    </Suspense>
  );
}

/** App-wide reminders, headless bot-chat thread claims, and release bridge. */
function TaskCoordinators() {
  return (
    <>
      <Suspense fallback={null}>
        <LazyTaskReminderNotifications />
      </Suspense>
      <Suspense fallback={<RememberedBotChatsHold />}>
        <LazyBotThreadClaims />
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
      <LazyBotHeader {...props} />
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
  threadActions: (thread) => botMenu?.botThreadActions(thread) ?? [],
  composerRecipients: (context) => botRecipients?.botComposerRecipients(context) ?? [],
  subscribeComposerRecipients: subscribeBotRecipients,
  notificationCard: {
    kinds: ["bot_mention"],
    component: BotMentionNotificationCardSlot,
  },
  sidebarSection: SidebarBots,
  useRightPanelThreadLaunchers: useBotThreadLaunchers,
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
    { id: "bots", path: "/bots", load: () => import("./bots/BotPage.tsx") },
    // Automations live on the Workers side of Tasks; old links redirect there.
    { id: "automations", path: "/automations", load: () => import("./ui/AutomationsRoute.tsx") },
  ],
});
