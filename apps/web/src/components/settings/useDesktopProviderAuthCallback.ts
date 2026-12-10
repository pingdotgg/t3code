import { parseLoopbackOAuthAuthorizationUrl } from "@t3tools/shared/oauthCallback";
import { useEffect, useRef } from "react";

import { ensureLocalApi } from "../../localApi";

type DesktopCallbackState =
  | { readonly phase: "idle" }
  | { readonly phase: "receiving"; readonly attemptId: number; readonly url: string };

type DesktopCallbackEvent =
  | { readonly type: "start"; readonly attemptId: number; readonly url: string }
  | { readonly type: "settle"; readonly attemptId: number }
  | { readonly type: "cancel"; readonly url: string };

export type DesktopCallbackOutcome =
  | { readonly status: "received"; readonly callbackUrl: string }
  | { readonly status: "reopened" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed" };

function transitionDesktopCallback(
  state: DesktopCallbackState,
  event: DesktopCallbackEvent,
): DesktopCallbackState {
  switch (event.type) {
    case "start":
      return { phase: "receiving", attemptId: event.attemptId, url: event.url };
    case "settle":
      return state.phase === "receiving" && state.attemptId === event.attemptId
        ? { phase: "idle" }
        : state;
    case "cancel":
      return state.phase === "receiving" && state.url === event.url ? { phase: "idle" } : state;
  }
}

export function hasLoopbackOAuthRedirect(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    parseLoopbackOAuthAuthorizationUrl(url);
    return true;
  } catch {
    return false;
  }
}

export function useDesktopProviderAuthCallback({
  active,
  url,
}: {
  readonly active: boolean;
  readonly url: string | null | undefined;
}) {
  const stateRef = useRef<DesktopCallbackState>({ phase: "idle" });
  const attemptSequenceRef = useRef(0);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the desktop loopback callback listener when the active URL changes or unmounts
  useEffect(() => {
    if (!active || !url || !window.desktopBridge) return;
    return () => {
      stateRef.current = transitionDesktopCallback(stateRef.current, { type: "cancel", url });
      void window.desktopBridge?.cancelProviderAuthCallback(url).catch(() => undefined);
    };
  }, [active, url]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime and cancels an in-flight desktop loopback callback listener on unmount even before the url prop commits
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const current = stateRef.current;
      if (current.phase !== "receiving") return;
      const receivingUrl = current.url;
      stateRef.current = { phase: "idle" };
      void window.desktopBridge?.cancelProviderAuthCallback(receivingUrl).catch(() => undefined);
    };
  }, []);

  const receive = async (authorizationUrl: string): Promise<DesktopCallbackOutcome> => {
    if (!mountedRef.current) return { status: "cancelled" };
    const bridgeReceive = window.desktopBridge?.receiveProviderAuthCallback;
    if (!bridgeReceive) return { status: "failed" };
    if (stateRef.current.phase === "receiving" && stateRef.current.url === authorizationUrl) {
      await ensureLocalApi().shell.openExternal(authorizationUrl);
      return { status: "reopened" };
    }
    const attemptId = ++attemptSequenceRef.current;
    stateRef.current = transitionDesktopCallback(stateRef.current, {
      type: "start",
      attemptId,
      url: authorizationUrl,
    });
    try {
      const callbackUrl = await bridgeReceive(authorizationUrl);
      if (
        !mountedRef.current ||
        stateRef.current.phase !== "receiving" ||
        stateRef.current.attemptId !== attemptId
      ) {
        return { status: "cancelled" };
      }
      stateRef.current = transitionDesktopCallback(stateRef.current, {
        type: "settle",
        attemptId,
      });
      return { status: "received", callbackUrl };
    } catch {
      if (
        !mountedRef.current ||
        stateRef.current.phase !== "receiving" ||
        stateRef.current.attemptId !== attemptId
      ) {
        return { status: "cancelled" };
      }
      stateRef.current = transitionDesktopCallback(stateRef.current, {
        type: "settle",
        attemptId,
      });
      return { status: "failed" };
    }
  };

  return { receive };
}
