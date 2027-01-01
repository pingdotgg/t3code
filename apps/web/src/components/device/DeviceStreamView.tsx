import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DevicePlatform } from "@t3tools/contracts/device";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useStableCallback } from "~/hooks/useStableCallback";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { cn, isMacPlatform } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { renewDeviceHubAccess, useDeviceHubAccess } from "~/state/device";
import { resolveDeviceShape } from "@t3tools/client-runtime/device/shape-profile";
import { deviceKeyboard, deviceModel } from "./deviceModels";
import { fitDeviceFrame } from "./deviceFrameLayout";
import { DeviceDuoViewport } from "./DeviceDuoViewport";
import { DeviceDuoControls } from "./DeviceDuoControls";
import { DeviceAndroidFoldControls } from "./DeviceAndroidFoldControls";
import { DevicePhoneViewport } from "./DevicePhoneViewport";
import { DeviceLoadingView } from "./DeviceLoadingView";
import type { DeviceAxElement } from "./deviceHubApi";
import { androidFoldViewAtom, deviceAxElementsAtom } from "./deviceHubAtoms";
import { deviceScreenKey } from "./deviceStreamScreen";
import {
  deviceStreamSessionAtom,
  type DeviceStreamSession,
  IDLE_DEVICE_STREAM_STATE,
} from "./deviceStreamSession";
import type { DeviceHardwareButton, DeviceScreenSize } from "@t3tools/client-runtime/device/stream";
import { observeResize } from "~/lib/observeResize";
import { isPressMove } from "~/lib/pressPointer";

const NO_SESSION_ATOM = Atom.make<DeviceStreamSession | null>(null).pipe(
  Atom.withLabel("device-stream:none"),
);
const NO_AX_ELEMENTS: ReadonlyArray<DeviceAxElement> = [];
const NO_AX_ATOM = Atom.make(AsyncResult.initial<ReadonlyArray<DeviceAxElement>, never>()).pipe(
  Atom.withLabel("device-ax-elements:none"),
);
const CONTROLS_RAIL_WIDTH = 56;

// iPads also call themselves Macs.
const IS_MAC = isMacPlatform(navigator.platform) && navigator.maxTouchPoints === 0;
// These browsers report a dead key's accent only as text typed into an editable element.
const NEEDS_TEXT_FIELD = IS_MAC || /Linux.*Firefox\//.test(navigator.userAgent);
// macOS opens its accent popup over a focused text field once a held key repeats, which is 225 ms
// after the key press at the fastest. No event comes before that first repeat.
const LEAVE_TEXT_FIELD_AFTER_MS = 150;

/** Whether a key event is for the device rather than for a control drawn over it. */
const isDeviceKeyEvent = (event: React.SyntheticEvent<HTMLElement>) =>
  event.target === event.currentTarget || event.target instanceof HTMLTextAreaElement;

function screenAspect(platform: DevicePlatform, screen: DeviceScreenSize | null): number {
  if (!screen) return platform === "ios" ? 9 / 19.5 : 9 / 20;
  const landscape =
    screen.orientation === "landscape_left" || screen.orientation === "landscape_right";
  const w = landscape
    ? Math.max(screen.width, screen.height)
    : Math.min(screen.width, screen.height);
  const h = landscape
    ? Math.min(screen.width, screen.height)
    : Math.max(screen.width, screen.height);
  return w / h;
}

// serve-sim sends raw portrait framebuffers even when iOS reports landscape; rotate the display.
function screenRotation(platform: DevicePlatform, screen: DeviceScreenSize | null): number {
  if (platform !== "ios" || !screen || screen.width > screen.height) return 0;
  switch (screen.orientation) {
    case "landscape_left":
      return 90;
    case "landscape_right":
      return -90;
    case "portrait_upside_down":
      return 180;
    default:
      return 0;
  }
}

export interface DeviceViewControls {
  readonly phone: boolean;
  readonly streaming: boolean;
  readonly phoneUnavailableReason: string | null;
  readonly showPhone: () => void;
  readonly showFlat: () => void;
  readonly resetView: () => void;
  readonly foldingControls?: ReactNode;
  readonly keyboard: { readonly attached: boolean; readonly toggle: () => void } | null;
  readonly handle: DeviceStreamHandle | null;
}

export interface DeviceStreamHandle {
  readonly pressButton: (button: DeviceHardwareButton) => void;
  readonly rotate: () => void;
  readonly inputConnected: boolean;
}

/** Moves focus inside the panel without showing or hiding the focus ring. */
const moveFocus = (element: HTMLElement | null) =>
  element?.focus({
    focusVisible: element.ownerDocument.activeElement?.matches(":focus-visible") ?? false,
  });

export function DeviceStreamView(props: {
  readonly environmentId: EnvironmentId;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly deviceName?: string;
  readonly deviceDescription?: string;
  readonly visible: boolean;
  readonly hostId: string;
  readonly allowPhoneView?: boolean;
  readonly renderControls?: (view: DeviceViewControls) => ReactNode;
  readonly axOverlay?: boolean;
  /** Lets a parent read this view's own stream state, such as its screen size. */
  readonly viewId?: string;
  /** The host serves only serve-sim's stream and input socket (Simlock). */
  readonly serveSimOnly?: boolean;
}) {
  const model = deviceModel(props.platform, props.deviceName ?? "");
  const isDuo = model?.id === "iphone-duo";
  const gt = useGT();
  // The Duo's fold and stand controls exist only in 3D view, so it still opens there.
  const [presentation, setPresentation] = useState<"phone" | "flat">(isDuo ? "phone" : "flat");
  const [keyboardAttached, setKeyboardAttached] = useState(false);
  const cancelPhoneInputRef = useRef<(() => void) | null>(null);
  const cancelPhoneInput = () => cancelPhoneInputRef.current?.();
  const resetViewRef = useRef<(() => void) | null>(null);
  const onResetReady = (reset: (() => void) | null) => {
    resetViewRef.current = reset;
  };
  const onInputCancel = (cancel: (() => void) | null) => {
    cancelPhoneInputRef.current = cancel;
  };
  const access = useDeviceHubAccess(props.environmentId, props.hostId);
  const resolve = useStableCallback(useMessages());
  const ownViewId = useId();
  const viewId = props.viewId ?? ownViewId;
  const session = useAtomValue(
    access && props.visible
      ? deviceStreamSessionAtom({
          resolve,
          environmentId: props.environmentId,
          hostId: props.hostId,
          platform: props.platform,
          deviceId: props.deviceId,
          access,
          serveSimOnly: props.serveSimOnly === true,
          viewId,
        })
      : NO_SESSION_ATOM,
  );
  const client = session?.stream ?? null;
  const canvas = session?.canvas ?? null;
  const { status, detail, hasFrame, screen, mjpegUrl, mjpegGeneration, duoControl } =
    session?.state ?? IDLE_DEVICE_STREAM_STATE;
  const inputState = session?.state.input ?? IDLE_DEVICE_STREAM_STATE.input;
  const phoneUnavailable = session?.state.phoneUnavailable ?? false;
  const foldAngle = useAtomValue(
    androidFoldViewAtom(deviceScreenKey(props.environmentId, props.hostId, props.deviceId)),
  ).angle;
  const attachMjpegImage = (image: HTMLImageElement | null) => {
    if (!client || !image) return;
    client.setMjpegImage(image);
    return () => client.setMjpegImage(null);
  };
  const mountCanvas = (node: HTMLDivElement | null) => {
    if (!node || !canvas) return;
    node.append(canvas);
    return () => canvas.remove();
  };

  const aspect = screenAspect(props.platform, screen);

  const retainingFrame =
    status === "connecting" && hasFrame && inputState.connected && screen !== null;
  // MJPEG draws into an <img> that goes blank while it reconnects, so only a canvas is kept.
  const retainingCanvasFrame = retainingFrame && !mjpegUrl;
  const showPhone =
    props.allowPhoneView &&
    (status === "streaming" || retainingFrame) &&
    props.visible &&
    presentation === "phone" &&
    !phoneUnavailable &&
    !mjpegUrl &&
    !props.axOverlay &&
    (!isDuo || screen?.supportsHingeAngle === true);
  const controlsInset = props.renderControls && !showPhone ? CONTROLS_RAIL_WIDTH : 0;

  // Fit the frame in both dimensions; pinned CSS height plus a width clamp distorts aspect-ratio.
  const [host, setHost] = useState({ width: 0, height: 0 });
  const hostRef = (element: HTMLDivElement | null) => {
    if (!element) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setHost((current) =>
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height },
      );
    };
    update();
    return observeResize(element, update);
  };
  const frame = fitDeviceFrame(aspect, host.width, host.height, controlsInset);
  const textFieldRef = useRef<HTMLTextAreaElement>(null);
  const heldCharacter = useRef<{ code: string; timer: number; leftTextField: boolean }>(null);
  const forgetHeldCharacter = () => {
    clearTimeout(heldCharacter.current?.timer);
    heldCharacter.current = null;
  };
  const screenLabel =
    props.platform === "ios" ? gt`iOS Simulator screen` : gt`Android Emulator screen`;

  const rotation = screenRotation(props.platform, screen);

  const sideways = rotation === 90 || rotation === -90;
  const mediaStyle: React.CSSProperties = sideways
    ? {
        width: frame.height,
        height: frame.width,
        left: (frame.width - frame.height) / 2,
        top: (frame.height - frame.width) / 2,
        transform: `rotate(${rotation}deg)`,
      }
    : {
        width: frame.width,
        height: frame.height,
        ...(rotation ? { transform: `rotate(${rotation}deg)` } : {}),
      };

  const axResult = useAtomValue(
    props.axOverlay && access && props.visible
      ? deviceAxElementsAtom({ access, platform: props.platform, deviceId: props.deviceId })
      : NO_AX_ATOM,
  );
  const axElements = AsyncResult.getOrElse(axResult, () => NO_AX_ELEMENTS);

  const activePointer = useRef<{
    pointerId: number;
    pointerType: string;
    x: number;
    y: number;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pointer ownership when its device input connection disconnects or is replaced
  useEffect(() => {
    if (!client || !inputState.connected) return;
    return () => {
      activePointer.current = null;
    };
  }, [client, inputState.connected]);
  const normalizedPoint = (event: React.PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
  };

  const endPointer = (event: React.PointerEvent<HTMLElement>) => {
    const pointer = activePointer.current;
    if (pointer?.pointerId !== event.pointerId) return;
    activePointer.current = null;
    const { x, y } = event.type === "lostpointercapture" ? pointer : normalizedPoint(event);
    client?.sendTouch("end", x, y);
  };

  const phoneUnavailableReason =
    isDuo && !screen?.supportsHingeAngle
      ? gt`iPhone Duo 3D requires Device Hub ${{ version: "0.11.0" }} or newer`
      : phoneUnavailable
        ? gt`3D is unavailable on this browser`
        : mjpegUrl
          ? gt`3D requires the H.264 stream`
          : props.axOverlay
            ? gt`Turn off accessibility frames to use 3D`
            : null;

  const keyboardSource = deviceKeyboard(props.platform, props.deviceName ?? "");
  const resetView = () => {
    if (!isDuo) {
      const orientation = keyboardAttached ? "landscape_right" : "portrait";
      if (screen?.orientation !== orientation) client?.setOrientation(orientation);
    }
    resetViewRef.current?.();
  };
  const profile = resolveDeviceShape({
    platform: props.platform,
    name: props.deviceName ?? "",
    portraitAspect: Math.min(aspect, 1 / aspect),
  });

  return (
    <div
      className={cn(
        "relative flex size-full min-h-0 min-w-0 rounded-[inherit]",
        props.allowPhoneView ? "bg-background" : "bg-black/90",
      )}
    >
      {props.renderControls ? (
        <DeviceControlsSlot
          renderControls={props.renderControls}
          view={{
            phone: !!showPhone,
            streaming: status === "streaming",
            phoneUnavailableReason,
            foldingControls:
              props.platform === "android" && access ? (
                <DeviceAndroidFoldControls
                  key={`${props.hostId}:${props.deviceId}`}
                  access={access}
                  deviceId={props.deviceId}
                  visible={props.visible}
                  enabled={status === "streaming"}
                  screenWidth={screen?.width}
                  screenHeight={screen?.height}
                  deviceKey={deviceScreenKey(props.environmentId, props.hostId, props.deviceId)}
                  renewAccess={() => renewDeviceHubAccess(props.environmentId, props.hostId)}
                />
              ) : showPhone && isDuo && screen?.supportsHingeAngle ? (
                <DeviceDuoControls
                  screen={screen}
                  state={duoControl}
                  enabled={inputState.connected}
                  onCommand={(command) => {
                    cancelPhoneInput();
                    client?.controlDuo(command);
                  }}
                />
              ) : null,
            keyboard:
              showPhone && keyboardSource
                ? {
                    attached: keyboardAttached,
                    toggle: () => {
                      cancelPhoneInput();
                      if (!keyboardAttached && screen?.orientation !== "landscape_right")
                        client?.setOrientation("landscape_right");
                      setKeyboardAttached(!keyboardAttached);
                    },
                  }
                : null,
            showPhone: () => setPresentation("phone"),
            showFlat: () => setPresentation("flat"),
            handle: client
              ? {
                  pressButton: client.pressButton,
                  rotate: client.rotate,
                  inputConnected: inputState.connected,
                }
              : null,
          }}
          onResetView={resetView}
        />
      ) : null}
      <div
        ref={hostRef}
        className={cn(
          "relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden rounded-[inherit] outline-none",
          // Overlay so the ring paints above the stream canvas.
          "after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
          "has-[>textarea:focus-visible]:after:ring-2 has-[>textarea:focus-visible]:after:ring-inset has-[>textarea:focus-visible]:after:ring-ring",
          controlsInset && "pr-14",
        )}
        tabIndex={NEEDS_TEXT_FIELD ? -1 : 0}
        role="application"
        aria-label={screenLabel}
        onFocus={(event) => {
          if (event.target === event.currentTarget && !heldCharacter.current?.leftTextField)
            textFieldRef.current?.focus({ focusVisible: false });
        }}
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (next !== null && (next === event.currentTarget || next === textFieldRef.current))
            return;
          forgetHeldCharacter();
          client?.releaseKeys();
        }}
        onKeyDown={(event) => {
          if (!isDeviceKeyEvent(event) || !client || !inputState.connected) return;
          if (event.metaKey && !["r", "R"].includes(event.key)) return;
          // Let browser paste chords fire the paste event.
          if (
            (event.ctrlKey && (event.key === "v" || event.key === "V")) ||
            (event.shiftKey && event.key === "Insert")
          ) {
            return;
          }
          if (IS_MAC && !event.repeat && !event.metaKey && event.key.length === 1) {
            const host = event.currentTarget;
            // Another key can still be down that moved focus here.
            const leftTextField = heldCharacter.current?.leftTextField ?? false;
            forgetHeldCharacter();
            const held = {
              code: event.code,
              leftTextField,
              timer: window.setTimeout(() => {
                held.leftTextField = true;
                moveFocus(host);
              }, LEAVE_TEXT_FIELD_AFTER_MS),
            };
            heldCharacter.current = held;
          }
          if (client.sendKey(event.nativeEvent, "down")) event.preventDefault();
        }}
        onKeyPress={(event) => {
          // The text field types what `sendKey` left to it.
          if (event.target !== event.currentTarget) return;
          if (client?.sendKey(event.nativeEvent, "press")) event.preventDefault();
        }}
        onPaste={(event) => {
          if (!isDeviceKeyEvent(event)) return;
          event.preventDefault();
          client?.sendText(event.clipboardData.getData("text/plain"));
        }}
        onKeyUp={(event) => {
          if (!isDeviceKeyEvent(event)) return;
          client?.sendKey(event.nativeEvent, "up");
          // A key held with Cmd gets no keyup of its own.
          const held = heldCharacter.current;
          if (!held || (event.code !== held.code && event.key !== "Meta")) return;
          forgetHeldCharacter();
          if (held.leftTextField) moveFocus(textFieldRef.current);
        }}
      >
        {NEEDS_TEXT_FIELD ? (
          <textarea
            ref={textFieldRef}
            aria-label={screenLabel}
            inputMode="none"
            className="pointer-events-none absolute size-px resize-none opacity-0 [ime-mode:disabled]"
            onInput={(event) => {
              const { isComposing, inputType, data } = event.nativeEvent as InputEvent;
              if (isComposing) return;
              if (inputType === "insertText" && data) client?.typeText(data);
              event.currentTarget.value = "";
            }}
            onCompositionEnd={(event) => {
              client?.typeText(event.data);
              event.currentTarget.value = "";
            }}
          />
        ) : null}
        <div
          className={cn("relative select-none", showPhone && "invisible pointer-events-none")}
          style={{ width: frame.width, height: frame.height }}
          onPointerDown={(event) => {
            if (event.button !== 0 || !inputState.connected || activePointer.current !== null)
              return;
            event.currentTarget.setPointerCapture(event.pointerId);
            (event.currentTarget.parentElement as HTMLElement | null)?.focus();
            const { x, y } = normalizedPoint(event);
            activePointer.current = {
              pointerId: event.pointerId,
              pointerType: event.pointerType,
              x,
              y,
            };
            client?.sendTouch("begin", x, y);
          }}
          onPointerMove={(event) => {
            const pointer = activePointer.current;
            if (!pointer || !isPressMove(pointer, event)) return;
            const { x, y } = normalizedPoint(event);
            activePointer.current = { ...pointer, x, y };
            client?.sendTouch("move", x, y);
          }}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onLostPointerCapture={endPointer}
        >
          <div
            ref={mountCanvas}
            className={cn("absolute top-0 left-0", mjpegUrl && "hidden")}
            style={mediaStyle}
          />
          {props.visible && access && mjpegUrl ? (
            <img
              key={mjpegGeneration}
              ref={attachMjpegImage}
              alt=""
              draggable={false}
              className="absolute top-0 left-0 object-contain"
              style={mediaStyle}
            />
          ) : null}
          {axElements.length > 0 ? (
            <div className="pointer-events-none absolute inset-0" aria-hidden>
              {axElements.map((element) => (
                <div
                  key={element.id}
                  className="absolute border border-info/80 bg-info/10"
                  style={{
                    left: `${element.x * 100}%`,
                    top: `${element.y * 100}%`,
                    width: `${element.width * 100}%`,
                    height: `${element.height * 100}%`,
                  }}
                >
                  {element.label ? (
                    <span className="absolute -top-3.5 left-0 max-w-full truncate rounded-sm bg-info px-1 text-3xs leading-3.5 text-white">
                      {element.label}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
        {session && showPhone && isDuo && model ? (
          <DeviceDuoViewport
            onFrameListener={session.setFrameListener}
            onControlRejectedListener={session.setControlRejectedListener}
            model={model}
            hingePreview={
              duoControl.requested?.control === "angle" ? duoControl.requested.value : null
            }
            source={session.canvas}
            client={session.stream}
            onInputCancel={onInputCancel}
            onResetReady={onResetReady}
            screen={screen}
            onUnavailable={session.markPhoneUnavailable}
          />
        ) : session && showPhone ? (
          <DevicePhoneViewport
            profile={profile}
            model={deviceModel(props.platform, props.deviceName ?? "")}
            accessory={keyboardAttached ? keyboardSource : null}
            source={session.canvas}
            onFrameListener={session.setFrameListener}
            client={session.stream}
            onInputCancel={onInputCancel}
            onResetReady={onResetReady}
            screen={screen}
            foldAngle={foldAngle}
            onUnavailable={session.markPhoneUnavailable}
          />
        ) : null}
        {props.allowPhoneView && !props.renderControls && status === "streaming" ? (
          <div className="absolute top-3 left-3 flex gap-1 rounded-lg border border-border/50 bg-background/90 p-1 shadow-sm">
            <Button
              variant={showPhone ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={!!showPhone}
              disabled={!!phoneUnavailableReason}
              title={phoneUnavailableReason ?? gt`Show 3D phone`}
              onClick={() => setPresentation("phone")}
            >
              3D
            </Button>
            <Button
              variant={!showPhone ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={!showPhone}
              onClick={() => setPresentation("flat")}
            >
              <T context="flat device view">Flat</T>
            </Button>
          </div>
        ) : null}
        {status === "streaming" && !inputState.connected ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center p-2">
            <span className="rounded-md bg-background/85 px-2 py-1 text-xs text-muted-foreground">
              {inputState.detail
                ? gt`Input disconnected (${{ detail: inputState.detail }}), reconnecting…`
                : gt`Input disconnected, reconnecting…`}
            </span>
          </div>
        ) : null}
        {retainingCanvasFrame ? (
          // Shown only once the device has been silent for two seconds.
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center p-2 transition-opacity delay-2000 duration-0 starting:opacity-0">
            <span className="rounded-md bg-background/85 px-2 py-1 text-xs text-muted-foreground">
              <T>Waiting for device video…</T>
            </span>
          </div>
        ) : null}
        {status !== "streaming" && !retainingCanvasFrame ? (
          <div className="absolute inset-0">
            <DeviceLoadingView
              name={props.deviceName ?? gt`Device`}
              description={props.deviceDescription ?? ""}
              stage="stream"
              message={status === "error" ? (detail ?? gt`Stream failed.`) : gt`Connecting video…`}
              error={status === "error"}
            >
              {status === "error" ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    // An expired ticket surfaces as unauthorized on restart and
                    // refreshes access, which starts a new session.
                    session?.reconnect();
                  }}
                >
                  <T>Reconnect</T>
                </Button>
              ) : null}
            </DeviceLoadingView>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function DeviceControlsSlot(props: {
  renderControls: (view: DeviceViewControls) => ReactNode;
  view: Omit<DeviceViewControls, "resetView">;
  onResetView: () => void;
}) {
  return props.renderControls({ ...props.view, resetView: props.onResetView });
}
