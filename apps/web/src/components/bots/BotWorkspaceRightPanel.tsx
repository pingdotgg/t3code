import { useId } from "react";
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
  const baseId = useId();

  const tabs: ReadonlyArray<{
    readonly id: BotWorkspaceTab;
    readonly label: string;
    readonly icon: typeof MessageSquareIcon;
    readonly alertDot?: boolean;
  }> = [
    { id: "threads", label: gt`Threads`, icon: MessageSquareIcon },
    { id: "memory", label: gt`Memory`, icon: BrainIcon, alertDot: bot.identityDrift },
    { id: "playbooks", label: gt`Playbooks`, icon: BookOpenIcon },
    { id: "routines", label: gt`Routines`, icon: ClockIcon },
    { id: "apps", label: gt`Apps`, icon: PlugIcon },
    { id: "handoffs", label: gt`Handoffs`, icon: ArrowRightLeftIcon },
    { id: "settings", label: gt`Settings`, icon: SettingsIcon },
  ];

  return (
    <aside
      aria-label={gt`Bot workspace panel`}
      className="flex h-full w-full flex-col border-s bg-background md:w-96 md:shrink-0"
    >
      <div
        role="tablist"
        aria-label={gt`Bot sections`}
        className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b px-2 py-1.5"
        onKeyDown={(event) => {
          if (
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.nativeEvent.isComposing
          ) {
            return;
          }
          const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
          const current = Array.from(buttons).findIndex((button) => button === event.target);
          if (current < 0 || tabs.length === 0) return;
          const isRtl = getComputedStyle(event.currentTarget).direction === "rtl";
          const forwardKey = isRtl ? "ArrowLeft" : "ArrowRight";
          const backwardKey = isRtl ? "ArrowRight" : "ArrowLeft";
          const next =
            event.key === forwardKey
              ? (current + 1) % tabs.length
              : event.key === backwardKey
                ? (current + tabs.length - 1) % tabs.length
                : event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? tabs.length - 1
                    : -1;
          if (next < 0) return;
          event.preventDefault();
          const nextTab = tabs[next];
          if (nextTab) onSelectTab(nextTab.id);
          buttons[next]?.focus();
        }}
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              id={`${baseId}-tab-${tab.id}`}
              role="tab"
              type="button"
              aria-selected={selected}
              aria-controls={`${baseId}-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onSelectTab(tab.id)}
              className={cn(
                "relative inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2",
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

      <div
        role="tabpanel"
        id={`${baseId}-panel-${activeTab}`}
        aria-labelledby={`${baseId}-tab-${activeTab}`}
        tabIndex={0}
        className="min-h-0 flex-1 overflow-hidden focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"
      >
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
