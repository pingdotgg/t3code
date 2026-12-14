import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Outlet, createFileRoute, redirect, useLocation } from "@tanstack/react-router";

import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import {
  hrefToPaneTarget,
  isModalLikePaneTarget,
  paneTargetKey,
} from "../components/split/paneTargets";
import { WorkspaceSplitHost } from "../components/split/WorkspaceSplitHost";
import { useTeamRelayChatEnvironmentId } from "../components/teamRelay/teamRelayAvailability";
import { SidebarInset } from "../components/ui/sidebar";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { selectFocusedTarget, useSplitViewStore } from "../splitViewStore";
import { usePrimaryEnvironmentId } from "../state/environments";
import { resolveThreadRouteTarget } from "../threadRoutes";

function ChatRouteLayout() {
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const location = useLocation();
  const columns = useSplitViewStore((state) => state.columns);
  const focusedPaneId = useSplitViewStore((state) => state.focusedPaneId);
  const hydratedFromStorage = useSplitViewStore((state) => state.hydratedFromStorage);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const relayEnvironmentId = useTeamRelayChatEnvironmentId();
  const defaultEnvironmentId = relayEnvironmentId ?? primaryEnvironmentId;

  const focusedTarget = selectFocusedTarget({ columns, focusedPaneId });
  const routeHref = location.searchStr
    ? `${location.pathname}${location.searchStr}`
    : location.pathname;
  const routePaneTarget = hrefToPaneTarget(routeHref, { defaultEnvironmentId });

  const modalRenderedInline =
    modalOpen &&
    focusedTarget !== null &&
    isModalLikePaneTarget(focusedTarget) &&
    routePaneTarget !== null &&
    paneTargetKey(focusedTarget) === paneTargetKey(routePaneTarget);
  const showModalOverlay = modalOpen && !modalRenderedInline;

  const useSplitHost =
    routePaneTarget !== null ||
    (showModalOverlay && (shownTarget !== null || columns.length > 0)) ||
    (location.pathname === "/" && hydratedFromStorage && columns.length > 0);

  const activeServerThreadRef =
    focusedTarget?.kind === "thread"
      ? scopeThreadRef(focusedTarget.environmentId, focusedTarget.threadId)
      : shownTarget?.kind === "server"
        ? shownTarget.threadRef
        : null;

  return (
    <>
      {activeServerThreadRef !== null && !showModalOverlay ? (
        <ThreadLinkPrompt threadRef={activeServerThreadRef} />
      ) : null}
      {useSplitHost ? (
        <WorkspaceSplitHost background={showModalOverlay} />
      ) : showModalOverlay ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {showModalOverlay ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={showModalOverlay} />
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
