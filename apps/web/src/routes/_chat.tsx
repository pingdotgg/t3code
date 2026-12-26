import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, settingsOpen } = useShownThreadRouteTarget();
  return (
    <>
      {shownTarget?.kind === "server" && !settingsOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {/* One cell for both, so a thread kept under Settings holds its size and scroll. Settings
          comes first because the window chrome reads the first page surface. */}
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] *:col-start-1 *:row-start-1">
        {settingsOpen || !shownTarget ? <Outlet /> : null}
        {shownTarget ? <ThreadRouteView target={shownTarget} background={settingsOpen} /> : null}
      </div>
      <GlobalVoiceInputIndicator />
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
    // These open from a thread and go back to it, which should find its search as it was.
    return { keepsThreadFind: /^\/(settings|usage)(\/|$)/.test(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.keepsThreadFind, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.keepsThreadFind, params),
  onLeave: () => retainThreadFindForRoute(null),
});

function retainThreadFindForRouteMatch(
  keepsThreadFind: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  if (keepsThreadFind) return;
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute(target?.kind === "server" ? target.threadRef : null);
}
