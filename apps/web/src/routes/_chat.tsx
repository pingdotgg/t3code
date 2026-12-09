import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { lazy, startTransition, Suspense, useEffect, useState } from "react";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { ElectronClerkBoundary } from "../components/clerk/DeferredElectronAuth";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";

const LazyThreadLinkPrompt = lazy(() =>
  import("../components/promptLinks/ThreadLinkPrompt").then((module) => ({
    default: module.ThreadLinkPrompt,
  })),
);

const LazyGlobalVoiceInputIndicator = lazy(() =>
  import("../components/chat/GlobalVoiceInputIndicator").then((module) => ({
    default: module.GlobalVoiceInputIndicator,
  })),
);

function DeferredGlobalVoiceInputIndicator({ hidden }: { readonly hidden: boolean }) {
  const [ready, setReady] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- defers voice dictation indicator and speech store subscriptions past initial paint and first interaction
  useEffect(() => {
    let timerId: number | null = null;
    let idleId: number | null = null;
    const frameId = window.requestAnimationFrame(() => {
      timerId = window.setTimeout(() => {
        const markReady = () => startTransition(() => setReady(true));
        if (typeof window.requestIdleCallback === "function") {
          idleId = window.requestIdleCallback(markReady, { timeout: 1_500 });
        } else {
          markReady();
        }
      }, 1_600);
    });
    return () => {
      window.cancelAnimationFrame(frameId);
      if (timerId !== null) window.clearTimeout(timerId);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, []);

  if (!ready) return null;
  return (
    <Suspense fallback={null}>
      <LazyGlobalVoiceInputIndicator hidden={hidden} />
    </Suspense>
  );
}

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <Suspense fallback={null}>
          <LazyThreadLinkPrompt threadRef={shownTarget.threadRef} />
        </Suspense>
      ) : null}
      {shownTarget ? (
        <ThreadRouteView target={shownTarget} background={modalOpen} />
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {modalOpen ? (
        <ElectronClerkBoundary>
          <Outlet />
        </ElectronClerkBoundary>
      ) : null}
      <DeferredGlobalVoiceInputIndicator hidden={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: ({ context, location }) => {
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
