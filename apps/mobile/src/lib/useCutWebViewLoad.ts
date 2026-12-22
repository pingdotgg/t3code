import { useEffect, useRef } from "react";
import { Platform } from "react-native";
import type { WebViewProgressEvent } from "react-native-webview/lib/WebViewTypes";

const FINISH_DELAY_MS = 1_000;

/**
 * Calls `onCut` when a page's download is cut after the page began to show, which
 * react-native-webview does not report on iOS. Progress then ends without the load end that
 * otherwise follows at once.
 */
export function useCutWebViewLoad(onCut: (url: string) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A frame that a finished page adds later ends its progress without a load end too.
  const finished = useRef(false);
  const stop = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending timer when the web view goes away
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  return {
    handleLoadStart: () => {
      stop();
      finished.current = false;
    },
    handleLoadProgress: (event: WebViewProgressEvent) => {
      const { progress, url } = event.nativeEvent;
      if (Platform.OS !== "ios" || finished.current || progress < 1) return;
      stop();
      timer.current = setTimeout(() => onCut(url), FINISH_DELAY_MS);
    },
    /** A page that changes its own address ends a load as well, before its progress has ended. */
    handleLoadEnd: () => {
      if (timer.current === null) return;
      stop();
      finished.current = true;
    },
  };
}
