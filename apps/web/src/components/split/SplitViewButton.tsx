import { teamRelayConversationKey } from "@t3tools/contracts/teamRelayChat";
import { sharedThreadRows } from "@t3tools/client-runtime/state/team-relay-shared-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { T, useGT, useMessages } from "gt-react";
import { Columns2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { useStore } from "zustand";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import {
  countSplitPanes,
  flattenSplitPanes,
  isMainSplitLayout,
  isSplitPaneThread,
  MAX_TOTAL_PANES,
  paneCurrentTarget,
  useSplitViewStore,
} from "../../splitViewStore";
import { useThreadPopoutStore } from "../../threadPopoutStore";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { botsEnvironment } from "../../state/bots";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { useBotsEnabledEnvironmentIds } from "../bots/botPresentation";
import { useCommsTabs } from "../comms/useCommsTabs";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { channelTitle } from "../teamRelay/teamRelayChat.logic";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle } from "../ui/toggle";
import { openTargetBeside } from "./openInSplit";
import { useSplitViewStoreApi } from "./splitViewContext";
import { PaneTargetIcon } from "./paneDisplay";
import { paneTargetKey, type PaneTarget } from "./paneTargets";

const PICKER_LIMIT = 60;

interface SplitPickerListener {
  readonly anchorPaneId: string | undefined;
  readonly view: Window;
  readonly open: () => boolean;
}

const splitPickerListeners = new Set<SplitPickerListener>();

/**
 * Opens the mounted SplitViewButton for `anchorPaneId` (or the focused/only picker) in `view`,
 * the main window unless a thread pop-out asks. Returns true if a mounted SplitViewButton
 * handled the request.
 */
export function requestOpenSplitPicker(anchorPaneId?: string, view: Window = window): boolean {
  const listeners = [...splitPickerListeners].filter((listener) => listener.view === view);
  const exact = anchorPaneId
    ? listeners.find((listener) => listener.anchorPaneId === anchorPaneId)
    : undefined;
  if (exact && exact.open()) return true;
  const fallback = listeners.at(-1);
  return fallback ? fallback.open() : false;
}

interface UniversalSplitPickerItem {
  readonly key: string;
  readonly target: PaneTarget;
  readonly title: string;
  readonly subtitle: string;
  readonly group: string;
}

/** Universal split picker: opens any thread, channel/DM, bot, Manage page, or Settings beside. */
export function SplitViewButton(props: {
  readonly primaryThreadKey?: string;
  readonly anchorPaneId?: string;
  readonly allowIntermediate?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const wideEnough = useMediaQuery("lg");
  const tabletEnough = useMediaQuery("md");
  const visible = props.allowIntermediate ? tabletEnough : wideEnough;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const layout = useSplitViewStoreApi();
  const view = useOwnerWindow();
  const columns = useStore(layout, (state) => state.columns);
  // A thread pop-out shows threads only: the other pages keep state for the main window's layout.
  const threadsOnly = !isMainSplitLayout(layout);
  const full = countSplitPanes(columns) >= MAX_TOTAL_PANES;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this mounted split picker so Mod+Alt+\ can open it imperatively
  useEffect(() => {
    if (!visible) return;
    const listener: SplitPickerListener = {
      anchorPaneId: props.anchorPaneId,
      view,
      open: () => {
        if (countSplitPanes(layout.getState().columns) >= MAX_TOTAL_PANES) {
          return false;
        }
        setQuery("");
        setOpen(true);
        return true;
      },
    };
    splitPickerListeners.add(listener);
    return () => {
      splitPickerListeners.delete(listener);
    };
  }, [layout, props.anchorPaneId, view, visible]);
  const threads = useVisibleThreadShells(open);
  // A thread shows in one place: a pop-out leaves out what the main window and pop-outs show.
  const mainColumns = useSplitViewStore((state) => (threadsOnly ? state.columns : null));
  const popouts = useThreadPopoutStore((state) => (threadsOnly ? state.popouts : null));
  const projects = useProjects();
  const relayEnvId = useTeamRelayChatEnvironmentId();
  const { status: relayStatus, tabs: commsTabs } = useCommsTabs(relayEnvId);
  const relayConnected = relayEnvId !== null && relayStatus?.state === "connected";
  const overview = useEnvironmentQuery(
    open && relayConnected && !threadsOnly
      ? teamRelayEnvironment.chatOverview({ environmentId: relayEnvId, input: {} })
      : null,
    messages,
  );
  const botEnvIds = useBotsEnabledEnvironmentIds();
  const primaryBotEnvId = botEnvIds[0] ?? null;
  const botsQuery = useEnvironmentQuery(
    open && primaryBotEnvId !== null && !threadsOnly
      ? botsEnvironment.list({ environmentId: primaryBotEnvId, input: {} })
      : null,
  );

  if (!visible) return null;

  const shownTargetKeys = new Set<string>();
  for (const pane of flattenSplitPanes([...columns, ...(mainColumns ?? [])])) {
    const target = paneCurrentTarget(pane);
    if (target !== null) shownTargetKeys.add(paneTargetKey(target));
  }
  for (const popout of popouts ?? []) {
    shownTargetKeys.add(paneTargetKey({ kind: "thread", ...popout.threadRef }));
  }
  if (props.primaryThreadKey) {
    shownTargetKeys.add(`thread:${props.primaryThreadKey}`);
  }

  const normalizedQuery = query.trim().toLowerCase();
  const matches = (title: string, subtitle: string, ...aliases: ReadonlyArray<string>) =>
    normalizedQuery.length === 0 ||
    title.toLowerCase().includes(normalizedQuery) ||
    subtitle.toLowerCase().includes(normalizedQuery) ||
    aliases.some((alias) => alias.toLowerCase().includes(normalizedQuery));

  const items: UniversalSplitPickerItem[] = [];
  if (open) {
    const projectTitles = new Map(
      projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
    );
    const projectTitleOf = (thread: EnvironmentThreadShell) =>
      projectTitles.get(`${thread.environmentId}:${thread.projectId}`) ?? "";

    for (const thread of threads
      .filter(
        (candidate) =>
          candidate.archivedAt === null &&
          candidate.deletedAt == null &&
          isSplitPaneThread(candidate),
      )
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
      const target: PaneTarget = {
        kind: "thread",
        environmentId: thread.environmentId,
        threadId: thread.id,
      };
      const key = paneTargetKey(target);
      if (shownTargetKeys.has(key)) continue;
      const subtitle = projectTitleOf(thread) || gt`Threads`;
      if (!matches(thread.title, subtitle, "code")) continue;
      items.push({ key, target, title: thread.title, subtitle, group: gt`Threads` });
      if (items.length >= 30) break;
    }

    if (relayEnvId !== null && overview.data !== null) {
      const data = overview.data;
      for (const row of sharedThreadRows(data)) {
        const target: PaneTarget = {
          kind: "shared-thread",
          environmentId: relayEnvId,
          groupId: row.groupId,
        };
        const key = paneTargetKey(target);
        if (shownTargetKeys.has(key)) continue;
        const subtitle =
          row.sharedBy === null ? gt`Shared by you` : gt`Shared by ${{ name: row.sharedBy }}`;
        if (!matches(row.title, subtitle, "shared")) continue;
        items.push({ key, target, title: row.title, subtitle, group: gt`Threads` });
      }
      for (const channel of data.channels) {
        if (!channel.member || channel.archived || channel.kind === "t3_thread") continue;
        const conversationKey = teamRelayConversationKey({
          _tag: "group",
          groupId: channel.groupId,
        });
        const target: PaneTarget = {
          kind: "messaging-chat",
          environmentId: relayEnvId,
          conversationKey,
        };
        const key = paneTargetKey(target);
        if (shownTargetKeys.has(key)) continue;
        const title = channelTitle(channel, data);
        const subtitle = gt`Ping`;
        if (!matches(title, subtitle, "messaging", "messages")) continue;
        items.push({ key, target, title, subtitle, group: gt`Ping` });
      }
      for (const tab of ["people", "org", "compliance"] as const) {
        if (!commsTabs.includes(tab)) continue;
        const target: PaneTarget = { kind: "messaging-manage", environmentId: relayEnvId, tab };
        const key = paneTargetKey(target);
        if (shownTargetKeys.has(key)) continue;
        const title =
          tab === "people" ? gt`People` : tab === "org" ? gt`Org & migration` : gt`Compliance`;
        const subtitle = gt`Manage`;
        if (!matches(title, subtitle)) continue;
        items.push({ key, target, title, subtitle, group: gt`Manage` });
      }
    }

    if (primaryBotEnvId !== null && botsQuery.data !== null) {
      for (const bot of botsQuery.data.bots) {
        const target: PaneTarget = {
          kind: "bot-hub",
          scope: "local",
          environmentId: primaryBotEnvId,
          botId: bot.id,
        };
        const key = paneTargetKey(target);
        if (shownTargetKeys.has(key)) continue;
        const subtitle = gt`Bot`;
        if (!matches(bot.name, subtitle)) continue;
        items.push({ key, target, title: bot.name, subtitle, group: gt`Bots` });
      }
    }

    const staticTargets: ReadonlyArray<{
      readonly target: PaneTarget;
      readonly title: string;
      readonly subtitle: string;
    }> = [
      { target: { kind: "settings", section: "general" }, title: gt`Settings`, subtitle: gt`App` },
      {
        target: { kind: "utility", page: "pull-requests" },
        title: gt`Pull requests`,
        subtitle: gt`Utility`,
      },
      { target: { kind: "utility", page: "issues" }, title: gt`Issues`, subtitle: gt`Utility` },
      { target: { kind: "utility", page: "usage" }, title: gt`Usage`, subtitle: gt`Utility` },
    ];
    for (const entry of threadsOnly ? [] : staticTargets) {
      const key = paneTargetKey(entry.target);
      if (shownTargetKeys.has(key)) continue;
      if (!matches(entry.title, entry.subtitle)) continue;
      items.push({ ...entry, key, group: gt`Settings & Utility` });
    }
  }

  const visibleItems = items.slice(0, PICKER_LIMIT);
  const label = full ? gt`Maximum 4 split panes open` : gt`Open in split view`;

  return (
    <Combobox<UniversalSplitPickerItem>
      items={visibleItems}
      filteredItems={visibleItems}
      autoHighlight
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setQuery("");
      }}
      value={null}
      itemToStringLabel={(item) => item.title}
      onValueChange={(item) => {
        if (item === null) return;
        setOpen(false);
        openTargetBeside(item.target, {
          layout,
          view,
          ...(props.anchorPaneId ? { anchorPaneId: props.anchorPaneId } : {}),
        });
      }}
    >
      <SharedTooltipTrigger render={<span className="flex shrink-0" />} label={label} side="bottom">
        <ComboboxTrigger
          aria-label={label}
          disabled={full}
          render={
            <Toggle
              className="shrink-0 [-webkit-app-region:no-drag]"
              pressed={open}
              variant="ghost"
              size="sm"
            />
          }
        >
          <Columns2Icon className="size-4" />
        </ComboboxTrigger>
      </SharedTooltipTrigger>
      <ComboboxPopup align="end" className="flex w-80 flex-col">
        <ComboboxSearchInput
          placeholder={
            threadsOnly ? gt`Search threads…` : gt`Search threads, channels, bots, settings…`
          }
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>
          <T>No matching views.</T>
        </ComboboxEmpty>
        <ComboboxList scrollAreaClassName="max-h-80">
          {(item: UniversalSplitPickerItem) => (
            <ComboboxItem hideIndicator key={item.key} value={item}>
              <div className="flex w-full min-w-0 items-center gap-2">
                <PaneTargetIcon target={item.target} />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{item.title}</span>
                  <span className="truncate text-xs text-muted-foreground">{item.subtitle}</span>
                </div>
              </div>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
