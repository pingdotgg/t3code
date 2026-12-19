import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { Image } from "expo-image";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  BackHandler,
  StyleSheet,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
} from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

import { useControlTheme } from "../../../components/ui/useControlTheme";
import { resolveMarkupPreferences } from "../../../lib/markupPreferences";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { useStableCallback } from "../../../lib/useStableCallback";
import { uuidv4 } from "../../../lib/uuid";
import { useGlobalVoiceInput } from "../../voice-input/VoiceInputProvider";
import { releaseScrawlCapture, type ScrawlCapture } from "./ScrawlCanvas";
import {
  MARKUP_FADE_DURATION_MS,
  normalizeScreenBounds,
  normalizeScreenPoint,
  screenRegionForBounds,
  type DictationMarkupScreen,
  type DictationMarkupStroke,
  type MarkupInkTool,
} from "./dictationMarkup";
import {
  dictationMarkupStore,
  useDictationMarkupState,
  type DictationMarkupStore,
} from "./dictationMarkupStore";
import { beginMark, MAX_MARKS, moveMark, pagePoint, type InkMark } from "./scrawlInk";
import { getTactileInkSurfaceView, type TactileInkStrokeEventPayload } from "./tactileInkNative";
import { normalizeTouchPressure } from "./tactileInkPressure";

const ThemedPath = withUniwind(Path);
const TactileInkSurfaceView = getTactileInkSurfaceView();

export function MarkupPenIcon(props: { readonly size?: number; readonly colorClassName?: string }) {
  const size = props.size ?? 16;
  const colorClassName = props.colorClassName ?? "accent-icon";
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <ThemedPath
        d="M16.95 2.64a2.75 2.75 0 0 1 3.89 0l.52.52a2.75 2.75 0 0 1 0 3.89l-1.56 1.56-4.41-4.41 1.56-1.56ZM14.12 5.47l4.41 4.41-9.59 9.59a2.5 2.5 0 0 1-1.15.65l-4.53 1.13a.85.85 0 0 1-1.03-1.03l1.13-4.53a2.5 2.5 0 0 1 .65-1.15l9.59-9.59Z"
        colorClassName={colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}

const FadingInkStroke = memo(function FadingInkStroke(props: {
  readonly stroke: DictationMarkupStroke;
  readonly fadeHoldMs: number;
  readonly fallbackColor: string;
  readonly fallbackStrokeWidth: number;
  readonly onFadeComplete: (id: number) => void;
}) {
  const { stroke, fadeHoldMs, onFadeComplete } = props;
  const color = stroke.color ?? props.fallbackColor;
  const opacity = useSharedValue(1);
  const finish = useStableCallback(() => onFadeComplete(stroke.id));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs a finite one-shot hold-and-fade animation after finger lift
  useEffect(() => {
    opacity.set(
      withDelay(
        fadeHoldMs,
        withTiming(
          0,
          {
            duration: MARKUP_FADE_DURATION_MS,
            easing: Easing.out(Easing.cubic),
            reduceMotion: ReduceMotion.System,
          },
          (finished) => {
            if (finished) runOnJS(finish)();
          },
        ),
        ReduceMotion.Never,
      ),
    );
  }, [fadeHoldMs, finish, opacity]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  return (
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, animatedStyle]}>
      <Svg
        width="100%"
        height="100%"
        viewBox={`0 0 ${stroke.viewportWidth} ${stroke.viewportHeight}`}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {stroke.fillPath ? (
          <Path d={stroke.fillPath} fill={color} />
        ) : (
          <Path
            d={stroke.path}
            stroke={color}
            strokeWidth={stroke.strokeWidth ?? props.fallbackStrokeWidth}
          />
        )}
      </Svg>
    </Animated.View>
  );
});

export function DictationMarkupOverlay(props: {
  readonly store?: DictationMarkupStore;
  readonly tool: MarkupInkTool;
  readonly canvasBottom: number;
  readonly capture: () => Promise<ScrawlCapture>;
  readonly onClose: () => void;
  readonly onCaptureError: () => void;
}) {
  const voice = useGlobalVoiceInput();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const { colors } = useControlTheme();
  const markupPrefs = resolveMarkupPreferences(
    AsyncResult.isSuccess(preferences) ? preferences.value : undefined,
    colors["--color-primary"],
  );
  const store = props.store ?? dictationMarkupStore;
  const markup = useDictationMarkupState(store);
  const windowSize = useWindowDimensions();
  const [viewportSize, setViewportSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: windowSize.width, height: windowSize.height });
  const [snapshot, setSnapshot] = useState<DictationMarkupScreen | null>(null);
  const [loadedSnapshotId, setLoadedSnapshotId] = useState<string | null>(null);
  const snapshotReady = snapshot !== null && loadedSnapshotId === snapshot.id;
  const [activeMark, setActiveMark] = useState<InkMark | null>(null);
  const [fadingStrokes, setFadingStrokes] = useState<readonly DictationMarkupStroke[]>([]);
  const activeMarkRef = useRef<InkMark | null>(null);
  const activeStartMsRef = useRef(0);
  const strokeCounter = useRef(0);
  const screenRef = useRef<DictationMarkupScreen | null>(null);
  const screenPromiseRef = useRef<Promise<DictationMarkupScreen | null> | null>(null);
  const pendingStrokeCountRef = useRef(0);
  const sessionOwnerRef = useRef<string | null>(null);
  const captureScreen = useStableCallback(props.capture);
  const closeOverlay = useStableCallback(props.onClose);
  const captureFailed = useStableCallback(() => props.onCaptureError());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures the masked native viewport once for both the drawing surface and the final attachment
  useLayoutEffect(() => {
    let unmounted = false;
    const { ownerKey, origin } = store.getSnapshot();
    sessionOwnerRef.current = ownerKey;
    pendingStrokeCountRef.current = 0;
    const pending = captureScreen().then(
      (shot): DictationMarkupScreen | null => {
        if (
          store.getSnapshot().origin !== origin ||
          (unmounted && pendingStrokeCountRef.current === 0)
        ) {
          releaseScrawlCapture(shot.uri);
          return null;
        }
        const screen: DictationMarkupScreen = {
          id: uuidv4(),
          uri: shot.uri,
          width: shot.width,
          height: shot.height,
          capturedAtMs: voice.session.elapsedMs,
        };
        if (!store.addScreen(screen, ownerKey ?? undefined)) {
          return null;
        }
        if (!unmounted) {
          screenRef.current = screen;
          setSnapshot(screen);
        }
        return screen;
      },
      () => {
        if (
          store.getSnapshot().origin === origin &&
          (!unmounted || pendingStrokeCountRef.current > 0)
        ) {
          store.failCapture(origin);
          if (!unmounted) captureFailed();
        }
        return null;
      },
    );
    screenPromiseRef.current = pending;
    if (ownerKey) store.trackPendingCapture(ownerKey, pending);
    return () => {
      unmounted = true;
      const captured = screenRef.current;
      screenRef.current = null;
      screenPromiseRef.current = null;
      if (captured) store.releaseUnusedScreen(captured.id);
    };
  }, [captureFailed, captureScreen, store, voice.session]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android hardware back turns off drawing while keeping dictation running
  useLayoutEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      closeOverlay();
      return true;
    });
    return () => subscription.remove();
  }, [closeOverlay]);

  const handleFadeComplete = useStableCallback((id: number) => {
    setFadingStrokes((current) => current.filter((item) => item.id !== id));
  });

  const viewportWidth = viewportSize.width || windowSize.width || 1;
  const viewportHeight = viewportSize.height || windowSize.height || 1;

  const pointFromCoords = (x: number, y: number) =>
    pagePoint({ x: 0, y: 0, width: viewportWidth, height: viewportHeight, zoom: 1 }, { x, y });

  const pointFromEvent = (event: GestureResponderEvent) =>
    pointFromCoords(event.nativeEvent.locationX, event.nativeEvent.locationY);

  const sampleMetaFromEvent = (event: GestureResponderEvent) => {
    const rawForce = (event.nativeEvent as { readonly force?: number }).force;
    return {
      t: event.nativeEvent.timestamp || performance.now(),
      force: normalizeTouchPressure({ force: rawForce, isPencil: true }),
    };
  };

  const sampleMetaFromNative = (payload: TactileInkStrokeEventPayload) => ({
    t: payload.timestamp || performance.now(),
    force:
      typeof payload.pressure === "number" &&
      Number.isFinite(payload.pressure) &&
      payload.pressure > 0
        ? payload.pressure
        : undefined,
  });

  const cancelActiveStroke = () => {
    activeMarkRef.current = null;
    setActiveMark(null);
  };

  const atStrokeLimit = markup.strokes.length >= MAX_MARKS;

  const beginStrokeAt = (
    point: { readonly x: number; readonly y: number },
    meta: { readonly t: number; readonly force?: number | undefined },
  ) => {
    if (!snapshotReady) return;
    if (markup.strokes.length + pendingStrokeCountRef.current >= MAX_MARKS) return;
    strokeCounter.current += 1;
    activeStartMsRef.current = voice.session.elapsedMs;
    const next = beginMark(
      strokeCounter.current,
      props.tool,
      point,
      1,
      meta,
      markupPrefs.strokeWidths,
    );
    activeMarkRef.current = next;
    setActiveMark(next);
  };

  const moveStrokeTo = (
    point: { readonly x: number; readonly y: number },
    meta: { readonly t: number; readonly force?: number | undefined },
  ) => {
    const current = activeMarkRef.current;
    if (!current) return;
    const next = moveMark(current, point, meta);
    if (next === current) return;
    activeMarkRef.current = next;
    setActiveMark(next);
  };

  const finishStrokeAt = (
    point: { readonly x: number; readonly y: number },
    meta: { readonly t: number; readonly force?: number | undefined },
  ) => {
    const current = activeMarkRef.current;
    if (!current) return;
    const finished = moveMark(current, point, meta);
    activeMarkRef.current = null;
    setActiveMark(null);
    if (finished.tool === "arrow" && finished.samples === 1) return;
    const t0Ms = activeStartMsRef.current;
    const t1Ms = Math.max(t0Ms, voice.session.elapsedMs);
    const fullWidth = viewportWidth;
    const fullHeight = viewportHeight;
    const ownerKey = sessionOwnerRef.current;
    const stroke = {
      t0Ms,
      t1Ms,
      tool: finished.tool,
      path: finished.path,
      ...(finished.fillPath ? { fillPath: finished.fillPath } : {}),
      color: markupPrefs.inkColor,
      strokeWidth: markupPrefs.strokeWidths.base,
    };
    const recordOnScreen = (screen: DictationMarkupScreen) => {
      const viewport = { width: screen.width || fullWidth, height: screen.height || fullHeight };
      const normalizedBounds = normalizeScreenBounds(finished.bounds, viewport);
      const anchor = normalizeScreenPoint(finished.start, viewport);
      return store.addStroke(
        {
          screenId: screen.id,
          ...stroke,
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
          normalizedBounds,
          anchor,
          region: screenRegionForBounds(normalizedBounds),
        },
        ownerKey ?? undefined,
      );
    };

    const existing = screenRef.current;
    if (existing) {
      const recorded = recordOnScreen(existing);
      if (recorded) setFadingStrokes((list) => [...list, recorded]);
      return;
    }
    const previewStroke: DictationMarkupStroke = {
      id: -finished.id,
      screenId: "pending",
      ...stroke,
      viewportWidth: fullWidth,
      viewportHeight: fullHeight,
      normalizedBounds: normalizeScreenBounds(finished.bounds, {
        width: fullWidth,
        height: fullHeight,
      }),
      anchor: normalizeScreenPoint(finished.start, { width: fullWidth, height: fullHeight }),
      region: "center",
    };
    setFadingStrokes((list) => [...list, previewStroke]);
    const pendingScreen = screenPromiseRef.current;
    if (!pendingScreen) return;
    pendingStrokeCountRef.current += 1;
    const attachStroke = pendingScreen
      .then((captured) => {
        if (captured && store.getSnapshot().screens.includes(captured)) recordOnScreen(captured);
      })
      .finally(() => {
        pendingStrokeCountRef.current = Math.max(0, pendingStrokeCountRef.current - 1);
      });
    if (ownerKey) store.trackPendingCapture(ownerKey, attachStroke);
  };

  const handleGrant = (event: GestureResponderEvent) => {
    if (event.nativeEvent.touches.length !== 1) return;
    beginStrokeAt(pointFromEvent(event), sampleMetaFromEvent(event));
  };

  const handleMove = (event: GestureResponderEvent) => {
    if (!activeMarkRef.current) return;
    if (event.nativeEvent.touches.length !== 1) {
      cancelActiveStroke();
      return;
    }
    moveStrokeTo(pointFromEvent(event), sampleMetaFromEvent(event));
  };

  const handleRelease = (event: GestureResponderEvent) => {
    finishStrokeAt(pointFromEvent(event), sampleMetaFromEvent(event));
  };

  return (
    <View
      pointerEvents="box-none"
      className="absolute inset-0"
      onLayout={({
        nativeEvent: {
          layout: { width, height },
        },
      }) => {
        if (width > 0 && height > 0) {
          setViewportSize((current) =>
            current.width === width && current.height === height ? current : { width, height },
          );
        }
      }}
    >
      {snapshot ? (
        <View
          pointerEvents="none"
          className="absolute inset-x-0 top-0 overflow-hidden"
          style={{ bottom: props.canvasBottom }}
        >
          <Image
            source={{ uri: snapshot.uri }}
            style={{ width: snapshot.width, height: snapshot.height }}
            contentFit="fill"
            cachePolicy="none"
            transition={0}
            onDisplay={() => {
              if (screenRef.current === snapshot) setLoadedSnapshotId(snapshot.id);
            }}
            onError={() => {
              if (screenRef.current !== snapshot) return;
              store.failCapture(store.getSnapshot().origin);
              captureFailed();
            }}
          />
        </View>
      ) : null}
      {/* Ink renders over the full viewport so coordinates match the full screen snapshot. */}
      <View pointerEvents="none" className="absolute inset-0">
        {fadingStrokes.map((stroke) => (
          <FadingInkStroke
            key={stroke.id}
            stroke={stroke}
            fadeHoldMs={markupPrefs.fadeHoldMs}
            fallbackColor={markupPrefs.inkColor}
            fallbackStrokeWidth={markupPrefs.strokeWidths.base}
            onFadeComplete={handleFadeComplete}
          />
        ))}
        {activeMark ? (
          <Svg
            width="100%"
            height="100%"
            pointerEvents="none"
            style={StyleSheet.absoluteFill}
            viewBox={`0 0 ${viewportWidth} ${viewportHeight}`}
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {activeMark.fillPath ? (
              <Path d={activeMark.fillPath} fill={markupPrefs.inkColor} />
            ) : (
              <Path
                d={activeMark.path}
                stroke={markupPrefs.inkColor}
                strokeWidth={markupPrefs.strokeWidths.base}
              />
            )}
          </Svg>
        ) : null}
      </View>

      {/* Transparent drawing surface stops above the dictation pill so toggles and composer stay live. */}
      {!snapshotReady ? (
        <View
          className="absolute inset-x-0 top-0"
          style={{ bottom: props.canvasBottom }}
          onStartShouldSetResponder={() => true}
        />
      ) : TactileInkSurfaceView ? (
        <TactileInkSurfaceView
          enabled
          hapticsEnabled={markupPrefs.hapticsEnabled && !atStrokeLimit}
          style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: props.canvasBottom }}
          onStrokeBegin={({ nativeEvent }) => {
            beginStrokeAt(
              pointFromCoords(nativeEvent.x, nativeEvent.y),
              sampleMetaFromNative(nativeEvent),
            );
          }}
          onStrokeMove={({ nativeEvent }) => {
            moveStrokeTo(
              pointFromCoords(nativeEvent.x, nativeEvent.y),
              sampleMetaFromNative(nativeEvent),
            );
          }}
          onStrokeEnd={({ nativeEvent }) => {
            finishStrokeAt(
              pointFromCoords(nativeEvent.x, nativeEvent.y),
              sampleMetaFromNative(nativeEvent),
            );
          }}
          onStrokeCancel={cancelActiveStroke}
        />
      ) : (
        <View
          className="absolute inset-x-0 top-0"
          style={{ bottom: props.canvasBottom }}
          onStartShouldSetResponder={() => true}
          onResponderGrant={handleGrant}
          onResponderStart={(event) => {
            if (event.nativeEvent.touches.length > 1) cancelActiveStroke();
          }}
          onResponderMove={handleMove}
          onResponderRelease={handleRelease}
          onResponderTerminate={cancelActiveStroke}
        />
      )}
    </View>
  );
}
