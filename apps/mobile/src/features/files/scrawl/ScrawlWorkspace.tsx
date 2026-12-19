import type { NavigationState } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { View, type ViewInstance } from "react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { isAppActive, useAppActive } from "../../../lib/appState";
import { useStableCallback } from "../../../lib/useStableCallback";
import { workspaceRoutesOf } from "../../layout/workspace-overlay-routes";
import { useGlobalVoiceInput } from "../../voice-input/VoiceInputProvider";
import { DictationMarkupMosaic } from "./DictationMarkupMosaic";
import { DictationMarkupOverlay } from "./DictationMarkupOverlay";
import { captureScrawlScreen, type ScrawlCapture } from "./ScrawlCanvas";
import { ScrawlMaskContext } from "./ScrawlPrivacy";
import {
  dictationMarkupStore,
  useDictationMarkupState,
  useScrawlMasking,
} from "./dictationMarkupStore";
import { matchesScrawlOrigin } from "./scrawlWorkspaceRoute";
import { useScrawlLocation } from "./useScrawlLocation";

export function ScrawlWorkspace(props: {
  readonly children: ReactNode;
  readonly state: NavigationState;
}) {
  const gt = useGT();
  const { state } = props;
  const { overlays } = workspaceRoutesOf(state.routes.slice(0, state.index + 1));
  const current = useScrawlLocation(overlays.length ? undefined : state.routes[state.index]);
  const foreground = useAppActive();
  const voice = useGlobalVoiceInput();
  const markup = useDictationMarkupState();
  const view = useRef<ViewInstance>(null);
  const size = useRef({ width: 0, height: 0 });
  const currentRef = useRef(current);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- capture reads the latest committed route key across animation frames
  useLayoutEffect(() => {
    if (currentRef.current?.key !== current?.key) dictationMarkupStore.closeOverlay();
    currentRef.current = current;
  }, [current]);

  const canCapture =
    foreground &&
    current !== null &&
    (!markup.origin || matchesScrawlOrigin(current, markup.origin));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publish workspace screen-capture availability to the composer and edge pill
  useEffect(() => {
    dictationMarkupStore.setCanCapture(canCapture);
  }, [canCapture]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep markup overlay and captured stills aligned with the single voice dictation lifecycle
  useEffect(() => {
    if (!markup.ownerKey) return;
    const { phase } = voice.state;
    if (voice.ownerKey !== markup.ownerKey || voice.rawAudio) {
      dictationMarkupStore.clearSession(markup.ownerKey);
      return;
    }
    if (phase === "idle" || phase === "error") {
      dictationMarkupStore.clearSession(markup.ownerKey);
      return;
    }
  }, [markup.ownerKey, voice.ownerKey, voice.rawAudio, voice.state]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close the drawing overlay if the user leaves foreground or enters an uncapturable route
  useEffect(() => {
    if (markup.activeTool !== null && !canCapture) {
      dictationMarkupStore.closeOverlay();
    }
  }, [canCapture, markup.activeTool]);

  const capture = useStableCallback(async (): Promise<ScrawlCapture> => {
    const location = currentRef.current;
    const node = view.current;
    const measured = size.current;
    const { origin, ownerKey } = dictationMarkupStore.getSnapshot();
    if (
      !foreground ||
      !location ||
      !node ||
      !isAppActive() ||
      !origin ||
      ownerKey !== voice.ownerKey ||
      !matchesScrawlOrigin(location, origin)
    ) {
      throw new Error("Screen unavailable");
    }
    const stale = () =>
      dictationMarkupStore.getSnapshot().activeTool === null ||
      dictationMarkupStore.getSnapshot().origin !== origin ||
      !matchesScrawlOrigin(currentRef.current, origin) ||
      node !== view.current ||
      measured !== size.current ||
      currentRef.current?.key !== location.key ||
      !isAppActive();
    return captureScrawlScreen(node, measured, stale);
  });

  const masking = useScrawlMasking(dictationMarkupStore, markup, voice.state.phase);
  const activeTool =
    canCapture &&
    masking &&
    !voice.rawAudio &&
    voice.ownerKey !== null &&
    voice.ownerKey === markup.ownerKey
      ? markup.activeTool
      : null;

  return (
    <View className="flex-1">
      <View
        className="flex-1"
        collapsable={false}
        ref={view}
        onLayout={({ nativeEvent: { layout } }) => {
          if (layout.width !== size.current.width || layout.height !== size.current.height) {
            if (size.current.width > 0 && size.current.height > 0)
              dictationMarkupStore.closeOverlay();
            size.current = { width: layout.width, height: layout.height };
          }
        }}
      >
        <ScrawlMaskContext value={activeTool !== null}>{props.children}</ScrawlMaskContext>
      </View>
      {activeTool !== null && voice.state.phase === "recording" ? (
        <DictationMarkupOverlay
          tool={activeTool}
          canvasBottom={markup.canvasBottom}
          capture={capture}
          onCaptureError={() =>
            Dialog.alert(
              gt({ context: "drawing annotations, settings page title" })`Markup`,
              gt`Couldn’t capture the page. Tap the pen to try again.`,
            )
          }
          onClose={() => dictationMarkupStore.closeOverlay()}
        />
      ) : null}
      {markup.mosaicJob ? (
        <DictationMarkupMosaic key={markup.mosaicJob.id} job={markup.mosaicJob} />
      ) : null}
    </View>
  );
}
