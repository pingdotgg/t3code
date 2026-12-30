import {
  type AndroidWebViewLoadWatchdog,
  createAndroidWebViewLoadWatchdog,
} from "@t3tools/client-runtime/file-preview";
import { useEffect, useRef } from "react";
import { Platform } from "react-native";
import type { WebViewProgressEvent } from "react-native-webview/lib/WebViewTypes";

import { useStableCallback } from "./useStableCallback";

/**
 * Calls `onCut` when a page's download is cut after the page began to show, which
 * react-native-webview does not report on iOS. Progress then ends without the load end that
 * otherwise follows at once.
 */
export function useCutWebViewLoad(onCut: (url: string) => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // A frame that a finished page adds later ends its progress without a load end too.
  const finished = useRef(false);
  const stop = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending timer when the web view goes away
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    handleLoadStart: () => {
      stop();
      finished.current = false;
    },
    handleLoadProgress: (event: WebViewProgressEvent) => {
      const { progress, url } = event.nativeEvent;
      if (Platform.OS !== "ios" || finished.current || progress < 1) return;
      stop();
      timer.current = setTimeout(() => onCut(url), 1_000);
    },
    /** A page that changes its own address ends a load as well, before its progress has ended. */
    handleLoadEnd: () => {
      if (timer.current === undefined) return;
      stop();
      finished.current = true;
    },
  };
}

/** Bounds a silent Android WebView load until the document commits or makes progress. */
export function useAndroidWebViewLoadWatchdog(
  url: string | null,
  key: string | number | null,
  onTimeout: () => void,
) {
  const ref = useRef<AndroidWebViewLoadWatchdog | null>(null);
  const handleTimeout = useStableCallback(() => {
    ref.current = null;
    onTimeout();
  });
  const stop = () => {
    ref.current?.stop();
    ref.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bounds a silent Android WebView load until the document commits or makes progress
  useEffect(() => {
    ref.current = createAndroidWebViewLoadWatchdog(
      Platform.OS,
      key === null ? null : url,
      handleTimeout,
    );
    return () => {
      ref.current?.stop();
      ref.current = null;
    };
  }, [key, url, handleTimeout]);
  return {
    arm: (nextUrl: string | null) => {
      stop();
      const next = createAndroidWebViewLoadWatchdog(Platform.OS, nextUrl, handleTimeout);
      ref.current = next;
      return next;
    },
    stop,
    isArmed: () => ref.current !== null,
    noteProgress: (progress: number) => ref.current?.noteProgress(progress),
    noteCommit: (commitUrl?: string) => {
      if (!ref.current?.noteCommit(commitUrl)) return false;
      ref.current = null;
      return true;
    },
  };
}
