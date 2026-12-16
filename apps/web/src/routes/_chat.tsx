import type { ThreadListTab } from "@t3tools/client-runtime/state/thread-list";
import { isBotThreadId } from "@t3tools/contracts";
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { Activity, useLayoutEffect, useState } from "react";

import { useBotPaneStore } from "../botPane";
import { ThreadRouteView } from "../components/ThreadRouteView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import {
  rememberThreadTabViews,
  useThreadTabMemory,
  type ThreadTabViews,
} from "../components/sidebar/threadTabMemory";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import {
  threadRouteTargetKey,
  useShownThreadRouteTarget,
} from "../hooks/useShownThreadRouteTarget";
import { useThreadRouteTargetTab } from "../hooks/useThreadRouteTargetTab";
import { cn } from "../lib/utils";
import { useUiStateStore } from "../uiStateStore";
import type { ThreadRouteTarget } from "../threadRoutes";

const THREAD_LIST_TABS = ["projects", "no-project"] as const satisfies readonly ThreadListTab[];

// The page's fixed z-50 layers would draw over the bot pane's z-46 sheet on a phone, where the
// sheet covers it all. Wider, its top shows above the sheet, without titlebar controls that look
// usable while the page is inert.
const BEHIND_BOT_PANE_CLASS_NAME =
  "max-md:invisible md:*:behind-bot-pane md:**:data-workspace-titlebar-controls:invisible";

function tabShowing(views: ThreadTabViews, target: ThreadRouteTarget): ThreadListTab | undefined {
  const key = threadRouteTargetKey(target);
  return THREAD_LIST_TABS.find((tab) => threadRouteTargetKey(views[tab] ?? null) === key);
}

function showInTab(
  views: ThreadTabViews,
  tab: ThreadListTab,
  target: ThreadRouteTarget,
): ThreadTabViews {
  const key = threadRouteTargetKey(target);
  if (threadRouteTargetKey(views[tab] ?? null) === key) return views;
  const next: ThreadTabViews = { [tab]: target };
  for (const other of THREAD_LIST_TABS) {
    const kept = views[other];
    if (other !== tab && kept !== undefined && threadRouteTargetKey(kept) !== key) {
      next[other] = kept;
    }
  }
  return next;
}

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  // Each thread list tab keeps its own page mounted, so switching tabs shows it exactly as left.
  const tabMemory = useThreadTabMemory();
  const [views, setViews] = useState(() => tabMemory.views);
  const targetTab = useThreadRouteTargetTab(shownTarget);
  const persistedTab = useUiStateStore((store) => store.sidebarThreadTab);
  const botPaneOpen = useBotPaneStore((store) => store.open);
  const shownTab =
    shownTarget === null ? null : (targetTab ?? tabShowing(views, shownTarget) ?? persistedTab);
  const nextViews =
    shownTarget === null || shownTab === null ? views : showInTab(views, shownTab, shownTarget);
  if (nextViews !== views) setViews(nextViews);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the kept pages to the sidebar, whose tab switch goes back to the one its tab holds
  useLayoutEffect(() => rememberThreadTabViews(tabMemory, nextViews), [tabMemory, nextViews]);
  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {THREAD_LIST_TABS.map((tab) => {
        const target = nextViews[tab];
        if (target === undefined) return null;
        const shown = tab === shownTab;
        // The bot's pane is its chat whenever the page does not show it, so no tab keeps it.
        if (!shown && target.kind === "server" && isBotThreadId(target.threadRef.threadId)) {
          return null;
        }
        return (
          <Activity key={tab} mode={shown ? "visible" : "hidden"}>
            <div className={cn("contents", botPaneOpen && BEHIND_BOT_PANE_CLASS_NAME)}>
              <ThreadRouteView
                target={target}
                background={shown ? modalOpen || botPaneOpen : true}
              />
            </div>
          </Activity>
        );
      })}
      {shownTarget ? null : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <div
          className={cn("contents", botPaneOpen && BEHIND_BOT_PANE_CLASS_NAME)}
          inert={botPaneOpen}
        >
          <Outlet />
        </div>
      )}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
