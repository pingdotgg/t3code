import type { ThreadListTab } from "@t3tools/client-runtime/state/thread-list";
import { msg, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  BotOffIcon,
  FolderGit2Icon,
  ListIcon,
  MessageSquareDashedIcon,
} from "lucide-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const TAB_LABELS = {
  projects: msg("Projects"),
  "no-project": msg("No project"),
} as const;

/** Switches the thread list between threads in projects and threads started without one. */
export function SidebarThreadTabs(props: {
  readonly tab: ThreadListTab;
  readonly awaitingUserCount: (tab: ThreadListTab) => number;
  /** The shortcut that starts a thread in each tab, from any tab. */
  readonly newThreadShortcutLabels: Record<ThreadListTab, string | null>;
  readonly onTabChange: (tab: ThreadListTab) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <ToggleGroup
      className="w-full"
      size="segmented"
      variant="segmented"
      aria-label={gt`Thread list`}
      value={[props.tab]}
      onValueChange={(next) => {
        const tab = next[0];
        if (tab === "projects" || tab === "no-project") props.onTabChange(tab);
      }}
    >
      {(["projects", "no-project"] as const).map((tab) => {
        const awaiting = props.awaitingUserCount(tab);
        const shortcutLabel = props.newThreadShortcutLabels[tab];
        const label = m(TAB_LABELS[tab]);
        const isNoProject = tab === "no-project";
        const content = (
          /* One visible line: a shortcut that does not fit wraps onto the clipped second line. */
          <span className="flex h-5 flex-wrap items-center justify-center gap-x-2 overflow-y-clip">
            <span className="flex h-5 items-center gap-2">
              {isNoProject ? (
                <>
                  <MessageSquareDashedIcon className="size-3.5" aria-hidden="true" />
                  <span className="sr-only">{label}</span>
                </>
              ) : (
                label
              )}
              {awaiting > 0 ? (
                <span
                  className="min-w-4 rounded-full bg-warning/16 px-1 text-3xs leading-4 text-warning-foreground tabular-nums"
                  aria-label={gt`${{ count: awaiting }} waiting on you`}
                >
                  {awaiting}
                </span>
              ) : null}
            </span>
            {shortcutLabel === null ? null : (
              <span
                aria-hidden
                className="font-normal text-muted-foreground/55 tabular-nums pointer-coarse:hidden"
              >
                {shortcutLabel}
              </span>
            )}
          </span>
        );
        return isNoProject ? (
          <SharedTooltipTrigger
            key={tab}
            render={<Toggle value={tab} className="flex-1" />}
            label={label}
          >
            {content}
          </SharedTooltipTrigger>
        ) : (
          <Toggle key={tab} value={tab} className="flex-1">
            {content}
          </Toggle>
        );
      })}
    </ToggleGroup>
  );
}

/** Shows or hides, in the No project tab, the threads an agent started (for example over MCP). */
export function SidebarAgentThreadsToggle(props: {
  readonly shown: boolean;
  readonly onShownChange: (shown: boolean) => void;
}) {
  const gt = useGT();
  const label = props.shown ? gt`Hide threads agents started` : gt`Show threads agents started`;
  return (
    <SidebarHeaderIconButton
      label={label}
      aria-pressed={props.shown}
      onClick={() => props.onShownChange(!props.shown)}
    >
      {props.shown ? <BotIcon className="size-4" /> : <BotOffIcon className="size-4" />}
    </SidebarHeaderIconButton>
  );
}

/** Turns the Labs boring sidebar (project folders) on and off, once Labs is accepted. */
export function SidebarBoringSidebarToggle() {
  const gt = useGT();
  const enabled = useClientSettings((settings) =>
    settings.labsWarningAccepted ? settings.boringSidebarEnabled : null,
  );
  if (enabled === null) return null;
  return (
    <SidebarHeaderIconButton
      label={enabled ? gt`Turn off boring sidebar` : gt`Turn on boring sidebar`}
      aria-pressed={enabled}
      onClick={() => updateClientSettings({ boringSidebarEnabled: !enabled })}
    >
      {enabled ? <FolderGit2Icon className="size-4" /> : <ListIcon className="size-4" />}
    </SidebarHeaderIconButton>
  );
}
