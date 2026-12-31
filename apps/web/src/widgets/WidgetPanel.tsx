import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import { widgetKey } from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useMessages } from "gt-react";

import type { RightPanelSurface } from "~/rightPanelStore";
import { Button } from "../components/ui/button";
import { WidgetChatBar } from "./WidgetChatBar";
import { setWidgetSlot } from "./widgetLiveStore";
import { useThreadWidgetPins, useThreadWidgetsLoaded } from "./widgetPinsStore";

/** The widget's tab in the right panel. `WidgetLayer` draws the running app over the slot here. */
export function WidgetPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly surface: Extract<RightPanelSurface, { kind: "widget" }>;
  readonly onClose: () => void;
}) {
  const { threadRef, surface } = props;
  const m = useMessages();
  const pin = useThreadWidgetPins(threadRef).find((entry) => entry.id === surface.pinId);
  const loaded = useThreadWidgetsLoaded(threadRef);
  const key = widgetKey(threadRef, surface.pinId);
  const attachSlot = (element: HTMLDivElement) => {
    setWidgetSlot(key, element);
    return () => setWidgetSlot(key, undefined);
  };

  if (!loaded) return null;
  if (pin === undefined) {
    return (
      <div className="flex size-full flex-col items-center justify-center gap-2 text-muted-foreground text-sm">
        <p>{m(WIDGET_COPY.notPinned(surface.title))}</p>
        <Button size="xs" variant="outline" onClick={props.onClose}>
          <T>Close tab</T>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex size-full min-h-0 flex-col">
      <div ref={attachSlot} className="min-h-0 flex-1" />
      <WidgetChatBar threadRef={threadRef} pin={pin} />
    </div>
  );
}
