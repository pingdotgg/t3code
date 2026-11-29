import type { BotWithLiveState, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowRightLeftIcon,
  BookOpenIcon,
  BrainIcon,
  ClockIcon,
  MessageSquareIcon,
  PlugIcon,
  SettingsIcon,
} from "lucide-react";

import { cn } from "../../lib/utils";
import { BotConnectedAppsTab } from "./BotConnectedAppsTab";
import { BotHandoffsTab } from "./BotHandoffsTab";
import { BotMemoryTab } from "./BotMemoryTab";
import { BotPlaybooksTab } from "./BotPlaybooksTab";
import { BotRoutinesTab } from "./BotRoutinesTab";
import { BotSettingsTab } from "./BotSettingsTab";
import { BotThreadsTab } from "./BotThreadsTab";
import type { BotWorkspaceTab } from "./botUiHelpers";

export function BotWorkspaceRightPanel({
  environmentId,
  bot,
  activeTab,
  onSelectTab,
  activeThreadId,
  onSelectThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
  readonly activeTab: BotWorkspaceTab;
  readonly onSelectTab: (tab: BotWorkspaceTab) => void;
  readonly activeThreadId: ThreadId | null;
  readonly onSelectThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();

  const tabs: ReadonlyArray<{
    readonly id: BotWorkspaceTab;
    readonly label: string;
    readonly icon: typeof MessageSquareIcon;
    readonly alertDot?: boolean;
  }> = [
    { id: "threads", label: gt("Threads"), icon: MessageSquareIcon },
    { id: "memory", label: gt("Memory"), icon: BrainIcon, alertDot: bot.identityDrift },
    { id: "playbooks", label: gt("Playbooks"), icon: BookOpenIcon },
    { id: "routines", label: gt("Routines"), icon: ClockIcon },
    { id: "apps", label: gt("Apps"), icon: PlugIcon },
    { id: "handoffs", label: gt("Handoffs"), icon: ArrowRightLeftIcon },
    { id: "settings", label: gt("Settings"), icon: SettingsIcon },
  ];

  return (
    <aside
      aria-label={gt("Bot workspace panel")}
      className="flex h-full w-full flex-col border-l bg-background md:w-96 md:shrink-0"
    >
      <div
        role="tablist"
        aria-label={gt("Bot sections")}
        className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b px-2 py-1.5"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              role="tab"
              type="button"
              aria-selected={selected}
              onClick={() => onSelectTab(tab.id)}
              className={cn(
                "relative inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                selected
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{tab.label}</span>
              {tab.alertDot ? (
                <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {activeTab === "threads" ? (
          <BotThreadsTab
            environmentId={environmentId}
            bot={bot}
            activeThreadId={activeThreadId}
            onSelectThread={onSelectThread}
          />
        ) : activeTab === "memory" ? (
          <BotMemoryTab environmentId={environmentId} bot={bot} />
        ) : activeTab === "playbooks" ? (
          <BotPlaybooksTab
            environmentId={environmentId}
            bot={bot}
            onSelectThread={onSelectThread}
          />
        ) : activeTab === "routines" ? (
          <BotRoutinesTab environmentId={environmentId} bot={bot} onSelectThread={onSelectThread} />
        ) : activeTab === "apps" ? (
          <BotConnectedAppsTab environmentId={environmentId} bot={bot} />
        ) : activeTab === "handoffs" ? (
          <BotHandoffsTab
            environmentId={environmentId}
            bot={bot}
            activeThreadId={activeThreadId}
            onSelectThread={onSelectThread}
          />
        ) : (
          <BotSettingsTab environmentId={environmentId} bot={bot} />
        )}
      </div>
    </aside>
  );
}
