import { Outlet, createFileRoute, redirect, useBlocker } from "@tanstack/react-router";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "../components/chat/composerFocusRedirect";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset, useSidebar } from "../components/ui/sidebar";
import { browserClientOs } from "../connection/clientMetadata";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";

/** Android Back closes the top layer, then opens the thread list, before it leaves the thread. */
function AndroidThreadBack() {
  const { isMobile, openMobile, setOpenMobile } = useSidebar();
  useBlocker({
    disabled: !isMobile || openMobile,
    enableBeforeUnload: false,
    shouldBlockFn: ({ action }) => {
      if (action !== "BACK") return false;
      const layer = [...document.querySelectorAll(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)].at(-1);
      if (!layer) {
        setOpenMobile(true);
        return true;
      }
      // Escape lets each layer apply its own dismissal, such as leaving drawing mode first.
      const target = layer.contains(document.activeElement) ? document.activeElement : layer;
      target?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      return true;
    },
  });
  return null;
}

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {shownTarget ? (
        <ThreadRouteView target={shownTarget} background={modalOpen} />
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {shownTarget && !modalOpen && browserClientOs(navigator) === "Android" ? (
        <AndroidThreadBack />
      ) : null}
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
