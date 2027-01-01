import {
  createDeviceStreamClient,
  type DeviceScreenSize,
} from "@t3tools/client-runtime/device/stream";

import type { DeviceStreamConfiguration } from "./device-stream-document";

declare global {
  interface Window {
    ReactNativeWebView: { postMessage: (message: string) => void };
  }
}

let activeClient: ReturnType<typeof createDeviceStreamClient> | null = null;

// The WebView has no catalogs: status details leave marked, and React Native resolves them.
const keepMarked = ((message: string) => message) as NonNullable<
  Parameters<typeof createDeviceStreamClient>[3]
>;

// Questions only the app can answer: the device's clipboard text, and a paste through the host.
let lastRequest = 0;
const requests = new Map<number, (value: unknown) => void>();

export function answer(id: number, value: unknown) {
  requests.get(id)?.(value);
  requests.delete(id);
}

export function stop() {
  activeClient?.stop();
  activeClient = null;
  requests.clear();
}

export function command(button: "home" | "back" | "appSwitcher" | "rotate") {
  if (button === "rotate") activeClient?.rotate();
  else activeClient?.pressButton(button);
}

export function start(configuration: DeviceStreamConfiguration) {
  stop();
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- The native WebView bridge takes one string.
  const post = (message: object) => window.ReactNativeWebView.postMessage(JSON.stringify(message));
  const { colors, platform } = configuration;
  Object.assign(document.documentElement.style, { height: "100%", overflow: "hidden" });
  Object.assign(document.body.style, {
    margin: "0",
    height: "100%",
    overflow: "hidden",
    background: colors.background,
    color: colors.foreground,
    fontFamily: "system-ui",
  });
  const container = document.createElement("div");
  Object.assign(container.style, {
    position: "fixed",
    inset: "0",
    containerType: "size",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  });
  const frame = document.createElement("div");
  frame.setAttribute("role", "application");
  frame.setAttribute("aria-label", configuration.labels.screen);
  frame.tabIndex = 0;
  Object.assign(frame.style, {
    position: "relative",
    touchAction: "none",
    userSelect: "none",
    webkitUserSelect: "none",
    webkitTouchCallout: "none",
    outline: "none",
  });
  const canvas = document.createElement("canvas");
  const image = document.createElement("img");
  image.alt = "";
  image.draggable = false;
  image.style.display = "none";
  const inputStatus = document.createElement("div");
  inputStatus.setAttribute("role", "status");
  inputStatus.textContent = configuration.labels.reconnectingControls;
  Object.assign(inputStatus.style, {
    position: "fixed",
    bottom: "12px",
    left: "0",
    right: "0",
    textAlign: "center",
    pointerEvents: "none",
    fontSize: "13px",
    color: colors.muted,
    background: colors.background,
  });
  frame.append(canvas, image);
  container.append(frame);
  document.body.replaceChildren(container, inputStatus);

  let pointerId: number | null = null;
  let inputConnected = false;
  let streaming = false;
  const reportStatus = (status: "connecting" | "streaming" | "error", detail?: string) => {
    if (activeClient !== client) return;
    streaming = status === "streaming";
    inputStatus.style.display = streaming && !inputConnected ? "block" : "none";
    post({ type: "status", status, detail });
  };
  const layout = (screen: DeviceScreenSize | null) => {
    const landscape =
      screen?.orientation === "landscape_left" || screen?.orientation === "landscape_right";
    const aspect = screen
      ? landscape
        ? Math.max(screen.width, screen.height) / Math.min(screen.width, screen.height)
        : Math.min(screen.width, screen.height) / Math.max(screen.width, screen.height)
      : 9 / 19.5;
    const rotation =
      platform === "ios" && screen && screen.width <= screen.height
        ? screen.orientation === "landscape_left"
          ? 90
          : screen.orientation === "landscape_right"
            ? -90
            : screen.orientation === "portrait_upside_down"
              ? 180
              : 0
        : 0;
    const sideways = Math.abs(rotation) === 90;
    frame.style.width = `min(100cqw, ${aspect * 100}cqh)`;
    frame.style.height = `min(100cqh, ${100 / aspect}cqw)`;
    for (const media of [canvas, image]) {
      Object.assign(media.style, {
        position: "absolute",
        width: sideways ? `${100 / aspect}%` : "100%",
        height: sideways ? `${100 * aspect}%` : "100%",
        left: "50%",
        top: "50%",
        transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
        pointerEvents: "none",
      });
    }
  };
  layout(null);
  const unauthorized = () => {
    if (activeClient === client) post({ type: "unauthorized" });
  };
  const ask = (message: object) =>
    new Promise<unknown>((resolve) => {
      const id = ++lastRequest;
      requests.set(id, resolve);
      post({ ...message, id });
    });
  const client = createDeviceStreamClient(
    configuration.serveSimOnly
      ? {
          ...configuration,
          pasteText: async (text) => {
            const delivery = await ask({ type: "hostPaste", text });
            if (delivery === "clipboard" || delivery === "typed") return delivery;
            throw new Error("The device host could not paste.");
          },
        }
      : configuration,
    canvas,
    {
      onStatus: reportStatus,
      onScreen: layout,
      onMjpegFallback: () => {
        canvas.style.display = "none";
        image.style.display = "block";
      },
      onCanvasVideo: () => {
        image.style.display = "none";
        canvas.style.display = "";
      },
      onUnauthorized: unauthorized,
      onInputConnected: (connected) => {
        inputConnected = connected;
        inputStatus.style.display = streaming && !connected ? "block" : "none";
        post({ type: "input", connected });
      },
    },
    keepMarked,
  );
  activeClient = client;
  client.setMjpegImage(image);
  const touch = (event: PointerEvent, phase: "begin" | "move" | "end") => {
    const rect = frame.getBoundingClientRect();
    client.sendTouch(
      phase,
      Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    );
  };
  frame.addEventListener("pointerdown", (event) => {
    if (!inputConnected || pointerId !== null) return;
    event.preventDefault();
    pointerId = event.pointerId;
    frame.setPointerCapture(event.pointerId);
    frame.focus();
    touch(event, "begin");
  });
  frame.addEventListener("pointermove", (event) => {
    if (pointerId === event.pointerId) touch(event, "move");
  });
  const endTouch = (event: PointerEvent) => {
    if (pointerId !== event.pointerId) return;
    pointerId = null;
    touch(event, "end");
  };
  frame.addEventListener("pointerup", endTouch);
  frame.addEventListener("pointercancel", endTouch);
  frame.addEventListener("lostpointercapture", endTouch);
  // The WebView gets no paste event without an editable target, so the app reads the clipboard.
  // Keys pressed during that read wait for it, so every paste and key arrives in the order pressed.
  let reading: Promise<void> | null = null;
  let pasteKeyHeld = false;
  let clipboardAtDeviceCopy: Promise<unknown> | null = null;
  const afterRead = (step: () => void, text?: Promise<unknown>) => {
    if (!reading && !text) return step();
    const next = (reading ?? Promise.resolve())
      .then(() => text)
      .then((value) => {
        if (activeClient !== client) return;
        if (text) client.sendText(typeof value === "string" ? value : "");
        else step();
      });
    reading = next;
    void next.then(() => {
      if (reading === next) reading = null;
    });
  };
  frame.addEventListener("keydown", (event) => {
    if (!inputConnected) return;
    event.preventDefault();
    const paste =
      (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.code === "KeyV";
    if (!paste) {
      // A copy or cut inside the simulator is newer than whatever the app's clipboard holds now.
      const copy =
        platform === "ios" &&
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.repeat &&
        (event.code === "KeyC" || event.code === "KeyX");
      if (copy) clipboardAtDeviceCopy = ask({ type: "clipboard" });
      return afterRead(() => client.sendKey(event, "down"));
    }
    pasteKeyHeld = true;
    if (event.repeat) return;
    const atCopy = clipboardAtDeviceCopy;
    afterRead(
      () => {},
      ask({ type: "clipboard" }).then(async (text) => {
        // Unchanged since that copy: the shortcut alone pastes what the simulator copied.
        if (atCopy && (await atCopy) === text) return "";
        if (clipboardAtDeviceCopy === atCopy) clipboardAtDeviceCopy = null;
        return text;
      }),
    );
  });
  frame.addEventListener("keyup", (event) => {
    // The device never saw this V go down.
    if (pasteKeyHeld && event.code === "KeyV") pasteKeyHeld = false;
    else afterRead(() => client.sendKey(event, "up"));
  });
  window.addEventListener("pagehide", stop, { once: true });
  post({ type: "input", connected: false });
  client.start();
}
