import { isModelPreviewError } from "@t3tools/client-runtime/model-preview/error";
import {
  MODEL_COMPANION_MAX_BYTES,
  MODEL_MAX_BYTES,
} from "@t3tools/client-runtime/model-preview/limits";
import { loadModel } from "@t3tools/client-runtime/model-preview/load";
import {
  fingerprintModelCompanions,
  modelRevision,
} from "@t3tools/client-runtime/model-preview/revision";
import { ModelScene } from "@t3tools/client-runtime/model-preview/scene";
import { disposeThreeObject } from "@t3tools/client-runtime/three/dispose-object";
import { isZipError } from "@t3tools/client-runtime/zip/error";

import {
  createModelByteSink,
  modelByteBudget,
  modelStream,
  type ModelByteBudget,
  type ModelViewerCommand,
  type ModelViewerEvent,
  type ModelViewerPin,
} from "./model-viewer-protocol";

declare global {
  interface Window {
    ReactNativeWebView: { postMessage: (message: string) => void };
  }
}

// A tap moves less than this and lifts within TAP_MS.
const TAP_SLOP_PX = 8;
const TAP_MS = 400;

const post = (event: ModelViewerEvent) =>
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the React Native bridge takes only the message
  window.ReactNativeWebView.postMessage(JSON.stringify(event));

interface Stream {
  readonly sink: ReturnType<typeof createModelByteSink>;
  readonly settle: (bytes: ArrayBuffer | null) => void;
}

/**
 * The native model viewer's page: it parses and draws with the shared `ModelScene`, moves the
 * numbered pins after every frame, and reports taps, camera changes and captures to native.
 */
export function start() {
  const viewport = document.createElement("div");
  viewport.id = "viewport";
  const pinLayer = document.createElement("div");
  pinLayer.id = "pins";
  document.body.append(viewport, pinLayer);

  let scene: ModelScene | null = null;
  let loading: { id: number; controller: AbortController } | null = null;
  let shading: Extract<ModelViewerCommand, { type: "shading" }>["shading"] = "shaded";
  let gridVisible = true;
  let foreground = "#f5f5f5";
  let pinColor = "#346bf1";
  let annotating = false;
  let pins: ReadonlyArray<ModelViewerPin> = [];
  let activeId: string | null = null;
  let nextCompanion = 0;
  const streams = new Map<string, Stream>();
  const elements = new Map<string, HTMLButtonElement>();

  const receive = (stream: string, budget: ModelByteBudget, signal: AbortSignal) =>
    new Promise<ArrayBuffer | null>((resolve) => {
      const settle = (bytes: ArrayBuffer | null) => {
        streams.delete(stream);
        signal.removeEventListener("abort", abort);
        resolve(bytes);
      };
      const abort = () => settle(null);
      signal.addEventListener("abort", abort, { once: true });
      streams.set(stream, { sink: createModelByteSink(budget), settle });
    });

  const placePins = () => {
    if (!scene) return;
    for (const pin of pins) {
      const element = elements.get(pin.id);
      if (!element) continue;
      const at = scene.project(pin.point, pin.normal);
      element.style.visibility = at ? "visible" : "hidden";
      if (!at) continue;
      element.style.transform = `translate(${at.x}px, ${at.y}px) translate(-50%, -50%)`;
      element.dataset.behind = String(!at.facing);
    }
  };

  const renderPins = () => {
    for (const [id, element] of elements) {
      if (pins.some((pin) => pin.id === id)) continue;
      element.remove();
      elements.delete(id);
    }
    for (const pin of pins) {
      let element = elements.get(pin.id);
      if (!element) {
        element = document.createElement("button");
        element.type = "button";
        element.className = "pin";
        element.append(document.createElement("span"));
        const id = pin.id;
        element.addEventListener("click", () => post({ type: "pin", id }));
        pinLayer.append(element);
        elements.set(pin.id, element);
      }
      element.firstElementChild!.textContent = String(pin.number);
      element.dataset.stale = String(pin.stale);
      element.dataset.active = String(pin.id === activeId);
    }
    placePins();
  };

  // OrbitControls moves the camera on pointer moves, so comparing the camera when a gesture
  // starts and ends tells native once whether it moved.
  const pointers = new Set<number>();
  let gestureStart: string | null = null;
  let tap: { x: number; y: number; at: number } | null = null;
  viewport.addEventListener(
    "pointerdown",
    (event) => {
      pointers.add(event.pointerId);
      if (pointers.size === 1) gestureStart = scene ? JSON.stringify(scene.cameraView) : null;
      tap =
        pointers.size === 1 ? { x: event.clientX, y: event.clientY, at: event.timeStamp } : null;
    },
    { capture: true },
  );
  const endPointer = (event: PointerEvent) => {
    if (!pointers.delete(event.pointerId)) return;
    const started = tap;
    tap = null;
    if (pointers.size > 0 || !scene) return;
    const view = scene.cameraView;
    if (gestureStart !== null && gestureStart !== JSON.stringify(view)) {
      gestureStart = null;
      post({ type: "view", view });
      return;
    }
    if (
      !annotating ||
      event.type !== "pointerup" ||
      !started ||
      event.timeStamp - started.at > TAP_MS ||
      Math.hypot(event.clientX - started.x, event.clientY - started.y) > TAP_SLOP_PX
    ) {
      return;
    }
    const hit = scene.pick(event.clientX, event.clientY);
    if (hit) post({ type: "pick", point: hit.point, normal: hit.normal });
  };
  viewport.addEventListener("pointerup", endPointer, { capture: true });
  viewport.addEventListener("pointercancel", endPointer, { capture: true });

  const load = async (command: Extract<ModelViewerCommand, { type: "load" }>) => {
    loading?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    loading = { id: command.id, controller };
    try {
      const bytes = await receive(
        modelStream(command.id),
        modelByteBudget(MODEL_MAX_BYTES),
        signal,
      );
      signal.throwIfAborted();
      if (!bytes) {
        post({ type: "failed", id: command.id, code: "model-invalid" });
        return;
      }
      // Hashed first: a 3MF's bytes are re-packed while it loads.
      const fileRevision = await modelRevision(bytes);
      // Native charges the same allowance before it sends, so excess never crosses the bridge.
      const companionBudget = modelByteBudget(MODEL_COMPANION_MAX_BYTES);
      const companions = fingerprintModelCompanions(
        command.path === null
          ? undefined
          : async (path, companionSignal) => {
              const stream = `companion:${command.id}:${++nextCompanion}`;
              const received = receive(stream, companionBudget, companionSignal);
              post({ type: "companion", stream, path });
              const body = await received;
              return body ? new Response(body) : null;
            },
      );
      const model = await loadModel({
        bytes,
        format: command.format,
        path: command.path,
        readCompanion: companions.reader,
        signal,
      });
      const revision = await companions.revision(fileRevision).catch((cause: unknown) => {
        disposeThreeObject(model.content);
        throw cause;
      });
      if (signal.aborted) {
        disposeThreeObject(model.content);
        return;
      }
      // The old scene stays up until the new one is ready, so a reload keeps its camera.
      const previous = scene;
      const mounted = ModelScene.mount(viewport, model);
      mounted.setShading(shading);
      mounted.setGridVisible(gridVisible);
      mounted.setThemeColor(foreground);
      if (previous) mounted.setView(previous.cameraView);
      previous?.dispose();
      scene = mounted;
      mounted.onRender(placePins);
      renderPins();
      post({
        type: "loaded",
        id: command.id,
        revision,
        summary: mounted.summary,
        view: mounted.cameraView,
      });
    } catch (cause) {
      if (signal.aborted) return;
      post({
        type: "failed",
        id: command.id,
        code: isModelPreviewError(cause) || isZipError(cause) ? cause.code : "model-invalid",
      });
    } finally {
      if (loading?.controller === controller) loading = null;
    }
  };

  const command = (input: ModelViewerCommand) => {
    switch (input.type) {
      case "theme":
        document.body.style.background = input.background;
        document.documentElement.style.setProperty("--pin", input.pin);
        foreground = input.foreground;
        pinColor = input.pin;
        scene?.setThemeColor(foreground);
        return;
      case "load":
        void load(input);
        return;
      case "bytes": {
        const stream = streams.get(input.stream);
        if (!stream) return;
        try {
          stream.sink.push(input.data);
        } catch {
          stream.settle(null);
          return;
        }
        post({ type: "ack", stream: input.stream });
        return;
      }
      case "end": {
        const stream = streams.get(input.stream);
        stream?.settle(input.ok ? stream.sink.bytes() : null);
        return;
      }
      case "cancel":
        if (loading?.id === input.id) loading.controller.abort();
        return;
      case "shading":
        shading = input.shading;
        scene?.setShading(shading);
        return;
      case "grid":
        gridVisible = input.visible;
        scene?.setGridVisible(gridVisible);
        return;
      case "preset":
        if (!scene) return;
        scene.setPreset(input.preset);
        post({ type: "view", view: scene.cameraView });
        return;
      case "view":
        if (!scene) return;
        scene.setView(input.view);
        post({ type: "view", view: scene.cameraView });
        return;
      case "annotate":
        annotating = input.on;
        return;
      case "pins":
        pins = input.pins;
        activeId = input.activeId;
        renderPins();
        return;
      case "capture": {
        if (!scene) return;
        let capture = null;
        try {
          capture = scene.capture(input.pins, pinColor);
        } catch {}
        post({ type: "captured", requestId: input.requestId, capture, view: scene.cameraView });
        return;
      }
    }
  };

  // The page leaves with the native view; free the GPU context instead of waiting for collection.
  window.addEventListener("pagehide", () => {
    loading?.controller.abort();
    scene?.dispose();
    scene = null;
  });
  post({ type: "ready" });
  return { command };
}
