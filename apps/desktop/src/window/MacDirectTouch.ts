import type { BrowserWindow } from "electron";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  DesktopDirectTouchRegionSchema,
  type DesktopDirectTouchEvent,
  type DesktopDirectTouchRegion,
} from "@t3tools/contracts";
import { DIRECT_TOUCH_EVENT_CHANNEL, DIRECT_TOUCH_REGION_CHANNEL } from "../ipc/channels.ts";

const decodeRegion = Schema.decodeUnknownOption(DesktopDirectTouchRegionSchema);
const PHASES = ["begin", "move", "end", "cancel"] as const;
const LIBRARY = "t3-direct-touch";
const MAX_REGIONS = 16;

export async function bindMacDirectTouch(window: BrowserWindow, libraryPath: string) {
  const {
    DataType,
    PointerType,
    createPointer,
    freePointer,
    funcConstructor,
    isNullPointer,
    load,
    open,
    unwrapPointer,
  } = await import("ffi-rs");
  if (window.isDestroyed()) return;
  open({ library: LIBRARY, path: libraryPath });
  const contents = window.webContents;
  const regions = new Set<number>();
  const callbackType = funcConstructor({
    paramsType: [DataType.I32, DataType.I32, DataType.I32, DataType.Double, DataType.Double],
    retType: DataType.Void,
  });
  const callback = createPointer({
    paramsType: [callbackType],
    paramsValue: [
      (region: number, phase: number, contact: number, x: number, y: number) => {
        const name = PHASES[phase];
        // Not filtered by registered regions: removing one sends its cancellation afterwards.
        if (!name || contents.isDestroyed()) return;
        const zoom = contents.getZoomFactor();
        const event: DesktopDirectTouchEvent = {
          region,
          phase: name,
          contact,
          x: x / zoom,
          y: y / zoom,
        };
        contents.send(DIRECT_TOUCH_EVENT_CHANNEL, event);
      },
    ],
  });
  const freeCallback = () =>
    freePointer({
      paramsType: [callbackType],
      paramsValue: callback,
      pointerType: PointerType.RsPointer,
    });
  const recognizer = load({
    library: LIBRARY,
    funcName: "t3DirectTouchInstall",
    retType: DataType.External,
    paramsType: [DataType.BigInt, DataType.External],
    paramsValue: [window.getNativeWindowHandle().readBigInt64LE(), ...unwrapPointer(callback)],
  });
  if (isNullPointer(recognizer)) {
    freeCallback();
    return;
  }

  const setRegion = (region: number, rect: DesktopDirectTouchRegion["rect"]) => {
    if (rect) regions.add(region);
    else if (!regions.delete(region)) return;
    const zoom = contents.getZoomFactor();
    load({
      library: LIBRARY,
      funcName: "t3DirectTouchSetRegion",
      retType: DataType.Void,
      paramsType: [
        DataType.External,
        DataType.I32,
        DataType.Double,
        DataType.Double,
        DataType.Double,
        DataType.Double,
      ],
      paramsValue: [
        recognizer,
        region,
        (rect?.x ?? 0) * zoom,
        (rect?.y ?? 0) * zoom,
        (rect?.width ?? 0) * zoom,
        (rect?.height ?? 0) * zoom,
      ],
    });
  };
  const clearRegions = () => {
    for (const region of regions) setRegion(region, null);
  };

  contents.ipc.on(DIRECT_TOUCH_REGION_CHANNEL, (event, input: unknown) => {
    if (event.senderFrame !== contents.mainFrame) return;
    const decoded = decodeRegion(input);
    if (Option.isNone(decoded)) return;
    const { region, rect } = decoded.value;
    if (rect && !regions.has(region) && regions.size >= MAX_REGIONS) return;
    setRegion(region, rect);
  });
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) clearRegions();
  });
  contents.on("render-process-gone", clearRegions);
  window.once("closed", () => {
    regions.clear();
    load({
      library: LIBRARY,
      funcName: "t3DirectTouchRemove",
      retType: DataType.Void,
      paramsType: [DataType.External],
      paramsValue: [recognizer],
    });
    freeCallback();
  });
}
