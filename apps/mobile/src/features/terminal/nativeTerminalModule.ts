import type { ComponentType, Ref } from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";
import { requireNativeView, requireOptionalNativeModule } from "expo";

import { NativeViewResolutionError } from "../../native/nativeViewResolutionError";

const NATIVE_TERMINAL_MODULE_NAME = "T3TerminalSurface";

interface ExpoGlobalWithViewConfig {
  readonly expo?: {
    getViewConfig?: (moduleName: string, viewName?: string) => unknown;
  };
}

interface TerminalInputEvent {
  readonly data: string;
}

interface TerminalPasteEvent {
  readonly text: string;
}

interface TerminalResizeEvent {
  readonly cols: number;
  readonly rows: number;
}

export interface NativeTerminalSurfaceProps extends ViewProps {
  readonly ref?: Ref<NativeTerminalSurfaceHandle>;
  readonly appearanceScheme?: "light" | "dark";
  readonly autoFocus?: boolean;
  readonly readOnly?: boolean;
  readonly focusRequest?: number;
  readonly captureRequest?: number;
  readonly onCapture?: (event: NativeSyntheticEvent<{ readonly text: string }>) => void;
  readonly themeConfig?: string;
  readonly backgroundColor?: string;
  readonly foregroundColor?: string;
  readonly mutedForegroundColor?: string;
  readonly terminalKey: string;
  readonly initialBuffer: string;
  readonly fontSize: number;
  /** React Native family name; a system mono name selects the platform monospace font. */
  readonly fontFamily: string;
  /** `[cols, rows]` of the shared PTY, or empty before the server reports one. */
  readonly sharedGrid?: ReadonlyArray<number>;
  readonly onInput?: (event: NativeSyntheticEvent<TerminalInputEvent>) => void;
  /** iOS only: clipboard text from a system paste (edit menu, ⌘V, shortcut bar). */
  readonly onPaste?: (event: NativeSyntheticEvent<TerminalPasteEvent>) => void;
  readonly onResize?: (event: NativeSyntheticEvent<TerminalResizeEvent>) => void;
}

export interface NativeTerminalSurfaceHandle {
  /**
   * From output revision 2 the view also takes the PTY grid the output was written for
   * (0 when unknown), and `history` for output a later resize follows.
   */
  readonly writeOutput: (
    data: string,
    reset: boolean,
    cols?: number,
    rows?: number,
    history?: boolean,
  ) => Promise<void>;
  /** Absent on native builds that predate it. */
  readonly resetInput?: () => Promise<void>;
}

let cachedNativeTerminalSurfaceView: ComponentType<NativeTerminalSurfaceProps> | undefined;
let nativeTerminalSurfaceViewResolutionFailed = false;

function getExpoViewConfig(moduleName: string) {
  return (globalThis as typeof globalThis & ExpoGlobalWithViewConfig).expo?.getViewConfig?.(
    moduleName,
  );
}

export function resolveNativeTerminalSurfaceView(): ComponentType<NativeTerminalSurfaceProps> | null {
  if (cachedNativeTerminalSurfaceView) {
    return cachedNativeTerminalSurfaceView;
  }

  if (nativeTerminalSurfaceViewResolutionFailed) {
    return null;
  }

  if (getExpoViewConfig(NATIVE_TERMINAL_MODULE_NAME) == null) {
    return null;
  }

  try {
    cachedNativeTerminalSurfaceView = requireNativeView<NativeTerminalSurfaceProps>(
      NATIVE_TERMINAL_MODULE_NAME,
    );
  } catch (cause) {
    nativeTerminalSurfaceViewResolutionFailed = true;
    console.error(
      new NativeViewResolutionError({
        nativeModuleName: NATIVE_TERMINAL_MODULE_NAME,
        cause,
      }),
    );
    return null;
  }

  return cachedNativeTerminalSurfaceView ?? null;
}

export function getNativeTerminalHardwareKeyRevision(): number | null {
  try {
    if (typeof requireOptionalNativeModule !== "function") {
      return null;
    }
    const module = requireOptionalNativeModule<{ readonly hardwareKeyRevision?: number }>(
      NATIVE_TERMINAL_MODULE_NAME,
    );
    return module?.hardwareKeyRevision ?? null;
  } catch {
    return null;
  }
}

export function hasNativeTerminalSurface() {
  return resolveNativeTerminalSurfaceView() !== null;
}

function nativeTerminalOutputRevision(): number {
  try {
    const module = requireOptionalNativeModule<{ readonly outputRevision?: number }>(
      NATIVE_TERMINAL_MODULE_NAME,
    );
    return hasNativeTerminalSurface() ? (module?.outputRevision ?? 0) : 0;
  } catch {
    return 0;
  }
}

export function supportsNativeTerminalOutput(): boolean {
  return nativeTerminalOutputRevision() >= 1;
}

/** The view resizes its terminal in step with the grid each write carries. */
export function supportsNativeTerminalOutputGrid(): boolean {
  return nativeTerminalOutputRevision() >= 2;
}
