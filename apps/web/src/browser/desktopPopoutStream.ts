import type {
  PreviewStreamClient,
  PreviewStreamEvents,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { getMessages, msg } from "gt-react";
import { previewBridge } from "~/components/preview/previewBridge";

// A desktop-only webview cannot move between documents. Its original host paints it and
// accepts page input while the pop-out owns the controls.
export function createDesktopPopoutStream(
  tabId: string,
  initiallyPaused: boolean,
  events: PreviewStreamEvents,
): PreviewStreamClient {
  const bridge = previewBridge!;
  const stream = bridge.pictureInPicture;
  let stopped = false;
  let paused = true;
  let controlling = true;
  let probe = 0;
  const publishControl = () =>
    events.onControl?.({
      canOperate: true,
      controller: controlling ? "you" : "unclaimed",
      generation: 0,
      dialog: null,
    });
  const failed = async () => {
    const m = await getMessages();
    if (!stopped && !paused) events.onUnavailable?.(m(msg("Unable to update popped-out preview")));
  };
  const unsubscribe = stream.onFrame((frame) => {
    if (stopped || paused || frame.tabId !== tabId) return;
    events.onViewport({ width: frame.width, height: frame.height });
    events.onFrame(frame.jpeg);
  });
  const setPaused = (next: boolean) => {
    if (paused === next) return;
    paused = next;
    probe++;
    if (paused) {
      void stream.close(tabId).catch(() => undefined);
      if (!stopped) events.onConnectedChange(false);
      return;
    }
    void stream.open(tabId).then(() => {
      if (stopped || paused) return;
      events.onConnectedChange(true);
      publishControl();
    }, failed);
  };
  setPaused(initiallyPaused);
  return {
    send(input) {
      if (stopped || paused) return false;
      if (input.type === "takeControl" || input.type === "releaseControl") {
        controlling = input.type === "takeControl";
        probe++;
        publishControl();
        return true;
      }
      if (!controlling) return false;
      switch (input.type) {
        case "probe": {
          const request = ++probe;
          void stream.input(tabId, input).then(
            (editable) => {
              if (request === probe && typeof editable === "boolean") {
                events.onProbe?.({ x: input.x, y: input.y, editable });
              }
            },
            () => undefined,
          );
          return true;
        }
        case "history":
          void (input.delta < 0 ? bridge.goBack(tabId) : bridge.goForward(tabId)).catch(failed);
          return true;
        case "resize":
        case "mouse":
        case "wheel":
        case "key":
        case "text":
          void stream.input(tabId, input).catch(failed);
          return true;
        default:
          return false;
      }
    },
    setFrameCap: () => true,
    setPaused,
    stop() {
      stopped = true;
      unsubscribe();
      setPaused(true);
    },
  };
}
