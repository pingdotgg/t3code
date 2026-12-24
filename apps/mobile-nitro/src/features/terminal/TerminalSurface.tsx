import type { TerminalGrid, TerminalOutputState } from "@t3tools/client-runtime/state/terminal";
import { T3TerminalView } from "app-t3terminal";
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { createTerminalOutputWriter } from "./terminalOutputWriter.ts";
import { buildGhosttyThemeConfig, type TerminalTheme } from "./terminalTheme.ts";

interface NativeProps extends SharedViewProps {
  terminalKey?: string;
  fontSize?: number;
  fontFamily?: string;
  focusRequest?: number;
  readOnly?: boolean;
  autoFocus?: boolean;
  appearanceScheme?: string;
  themeConfig?: string;
  terminalBackground?: string;
  sharedCols?: number;
  sharedRows?: number;
  captureRequest?: number;
  accessoryJson?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    T3TerminalView: { view: T3TerminalView; props: NativeProps };
  }
}

const NativeTerminal = registerView("T3TerminalView", () => new T3TerminalView(), {
  ...viewPropsSetters,
  terminalKey: (view, value) => {
    view.terminalKey = value ?? "";
  },
  fontSize: (view, value) => {
    view.fontSize = value ?? 10;
  },
  fontFamily: (view, value) => {
    view.fontFamily = value ?? "ui-monospace";
  },
  focusRequest: (view, value) => {
    view.focusRequest = value ?? 0;
  },
  readOnly: (view, value) => {
    view.readOnly = value ?? false;
  },
  autoFocus: (view, value) => {
    view.autoFocus = value ?? true;
  },
  appearanceScheme: (view, value) => {
    view.appearanceScheme = value ?? "dark";
  },
  themeConfig: (view, value) => {
    view.themeConfig = value ?? "";
  },
  terminalBackground: (view, value) => {
    view.terminalBackground = value ?? "#24292e";
  },
  sharedCols: (view, value) => {
    view.sharedCols = value ?? 0;
  },
  sharedRows: (view, value) => {
    view.sharedRows = value ?? 0;
  },
  captureRequest: (view, value) => {
    view.captureRequest = value ?? 0;
  },
  accessoryJson: (view, value) => {
    view.accessoryJson = value ?? "";
  },
});

/** One button of the keyboard accessory bar; `trailing` pins it after the scrolling keys. */
export interface TerminalAccessoryItem {
  readonly key: string;
  readonly label?: string;
  readonly systemImage?: string;
  readonly accessibilityLabel?: string;
  readonly active?: boolean;
  readonly trailing?: boolean;
}

export interface TerminalSurfaceHandle {
  /** Drops the native field's IME context after input that bypassed it. */
  readonly resetInput: () => void;
  /** Returns to the prompt for input that bypassed the native field, which does so itself. */
  readonly scrollToBottom: () => void;
  readonly dismissKeyboard: () => void;
}

interface TerminalEvents {
  readonly onInput: (data: string) => void;
  readonly onPaste: (text: string) => void;
  readonly onResize: (size: { readonly cols: number; readonly rows: number }) => void;
  readonly onCapture: (text: string) => void;
  readonly onAccessoryAction: (key: string) => void;
}

/**
 * apps/mobile's NativeTerminalSurface: the native terminal, fed the attached session's output
 * through a writer that sends only what the view has not drawn. Mount one per terminal (key it by
 * `terminalKey`), since the writer's cursor belongs to the view it fed.
 */
export function TerminalSurface(
  props: TerminalEvents & {
    readonly handle?: Ref<TerminalSurfaceHandle>;
    readonly terminalKey: string;
    readonly output: TerminalOutputState | null;
    readonly grid: TerminalGrid | null;
    readonly fontSize: number;
    readonly fontFamily?: string;
    readonly theme: TerminalTheme;
    readonly appearance: "light" | "dark";
    readonly readOnly: boolean;
    readonly autoFocus: boolean;
    readonly focusRequest: number;
    readonly captureRequest: number;
    readonly accessory: ReadonlyArray<TerminalAccessoryItem>;
  },
) {
  const [view, setView] = useState<T3TerminalView | null>(null);
  const writer = useRef<ReturnType<typeof createTerminalOutputWriter> | null>(null);
  const events = useRef<TerminalEvents>(props);
  // Native events read the latest handlers.
  useEffect(() => {
    events.current = props;
  });
  // Stable, so a re-render does not detach and re-attach the view's listeners.
  const [attach] = useState(() => (native: T3TerminalView | null) => {
    if (native === null) return;
    setView(native);
    native.setOnInput((data) => events.current.onInput(data));
    native.setOnPaste((text) => events.current.onPaste(text));
    native.setOnResize((cols, rows) => events.current.onResize({ cols, rows }));
    native.setOnCapture((text) => events.current.onCapture(text));
    native.setOnAccessoryAction((key) => events.current.onAccessoryAction(key));
    return () => {
      setView(null);
      native.setOnInput(undefined);
      native.setOnPaste(undefined);
      native.setOnResize(undefined);
      native.setOnCapture(undefined);
      native.setOnAccessoryAction(undefined);
    };
  });

  useEffect(() => {
    if (view === null) return;
    const next = createTerminalOutputWriter(async (data, reset) => view.writeOutput(data, reset));
    writer.current = next;
    return () => {
      writer.current = null;
      next.dispose();
    };
  }, [view]);

  // Output goes through the view's method; as a prop it would resend the whole history.
  useEffect(() => {
    if (view === null || props.output === null) return;
    void writer.current?.write(props.output).catch((error: unknown) => {
      console.error("Terminal output delivery failed", error);
    });
  }, [view, props.output]);

  useImperativeHandle(
    props.handle,
    () => ({
      resetInput: () => view?.resetInput(),
      scrollToBottom: () => view?.scrollToBottom(),
      dismissKeyboard: () => view?.dismissKeyboard(),
    }),
    [view],
  );

  return (
    <NativeTerminal
      layout={{ flex: 1 }}
      terminalKey={props.terminalKey}
      fontSize={props.fontSize}
      fontFamily={props.fontFamily ?? "ui-monospace"}
      focusRequest={props.focusRequest}
      readOnly={props.readOnly}
      autoFocus={props.autoFocus}
      appearanceScheme={props.appearance}
      themeConfig={buildGhosttyThemeConfig(props.theme)}
      terminalBackground={props.theme.background}
      sharedCols={props.grid?.cols ?? 0}
      sharedRows={props.grid?.rows ?? 0}
      captureRequest={props.captureRequest}
      accessoryJson={props.accessory.length === 0 ? "" : JSON.stringify(props.accessory)}
      ref={attach}
    />
  );
}
