import { attachWidgetApp } from "@t3tools/client-runtime/thread-widgets/live";
import type { WidgetEmit } from "@t3tools/client-runtime/thread-widgets/features";
import {
  widgetKey,
  type WidgetPin,
  widgetThreadRef,
} from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { T3View } from "@t3tools/shared/mcpAppHostApi";
import { useMessages } from "gt-react-native";
import { useEffect, useRef } from "react";
import { View } from "react-native";

import { useStableCallback } from "../../lib/useStableCallback";
import { ThreadMcpApp } from "../threads/McpAppWebView";
import { setWidgetLive, threadWidgets } from "./threadWidgets";

/**
 * A pinned widget's running app, on its own screen or hidden behind the thread. Key it by the
 * app's `attachmentId`, so a new page starts without what the last one left.
 */
export function WidgetApp(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  readonly view: T3View;
  readonly width: number;
  readonly height: number;
  /** Its own screen is in front. */
  readonly onScreen: boolean;
  readonly onClose: () => void;
  readonly onDraft: (text: string) => boolean;
}) {
  const { threadRef, pin } = props;
  const m = useMessages();
  const key = widgetKey(threadRef, pin.id);
  const close = useStableCallback(props.onClose);
  const draft = useStableCallback(props.onDraft);
  const emitter = useRef<WidgetEmit | undefined>(undefined);
  const detach = useRef<(() => void) | undefined>(undefined);
  // A page can still answer just after it is gone.
  const running = useRef(false);
  const attach = useStableCallback((emit: WidgetEmit, onScreen: boolean) => {
    if (!running.current) return;
    emitter.current = emit;
    detach.current?.();
    detach.current = attachWidgetApp(key, emit, onScreen);
  });
  const ready = useStableCallback((emit: WidgetEmit) => attach(emit, props.onScreen));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the navigator covers the running app and brings it back
  useEffect(() => {
    if (emitter.current) attach(emitter.current, props.onScreen);
  }, [attach, props.onScreen]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a page that goes away takes its status, commands and selection along
  useEffect(() => {
    running.current = true;
    return () => {
      running.current = false;
      detach.current?.();
      setWidgetLive(key, "status", undefined);
      setWidgetLive(key, "commands", undefined);
      setWidgetLive(key, "context", undefined);
    };
  }, [key]);
  return (
    <View className="flex-1">
      <ThreadMcpApp
        environmentId={threadRef.environmentId}
        threadId={pin.source?.threadId ?? threadRef.threadId}
        conversationThreadId={widgetThreadRef(threadRef, pin).threadId}
        itemId={pin.source?.itemId ?? null}
        revision={pin.source?.revision ?? ""}
        app={pin.app}
        width={props.width}
        height={props.height}
        widget={{
          view: props.view,
          data: { data: pin.data, version: pin.version },
          threadRef,
          pinId: pin.id,
          draft,
          live: (field, value) => setWidgetLive(key, field, value),
          // The user tapped in the app to ask for this, so it is already open.
          open: () => undefined,
          close,
          pin: () => threadWidgets.readPin(threadRef, pin.id),
          change: async (change) => {
            const result = await threadWidgets.change(threadRef, pin.id, change);
            return result._tag === "Success" ? result.value.version : undefined;
          },
          onReady: ready,
          send: (text) => threadWidgets.send(threadRef, pin, text, m),
        }}
      />
    </View>
  );
}
