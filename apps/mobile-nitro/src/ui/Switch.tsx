import { SwitchView } from "app-t3uikit";
import { Platform } from "nitro-ui-core";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import { useTheme } from "./theme.ts";

interface NativeProps extends SharedViewProps {
  value?: boolean;
  disabled?: boolean;
  handlesTouches?: boolean;
  accessibilityTitle?: string;
  trackColor?: string;
  thumbColor?: string;
  offTrackColor?: string;
  offThumbColor?: string;
  appearance?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    SwitchView: { view: SwitchView; props: NativeProps };
  }
}

const NativeSwitch = registerView("SwitchView", () => new SwitchView(), {
  ...viewPropsSetters,
  value: (view, value) => {
    view.value = value ?? false;
  },
  disabled: (view, value) => {
    view.disabled = value ?? false;
  },
  handlesTouches: (view, value) => {
    view.handlesTouches = value ?? true;
  },
  accessibilityTitle: (view, value) => {
    view.accessibilityTitle = value ?? "";
  },
  trackColor: (view, value) => {
    view.trackColor = value ?? "";
  },
  thumbColor: (view, value) => {
    view.thumbColor = value ?? "";
  },
  offTrackColor: (view, value) => {
    view.offTrackColor = value ?? "";
  },
  offThumbColor: (view, value) => {
    view.offThumbColor = value ?? "";
  },
  appearance: (view, value) => {
    view.appearance = value ?? "";
  },
});

// iOS 26's switch, and Material's to the height the rows were built for.
const LAYOUT = Platform.OS === "ios" ? { width: 63, height: 28 } : { width: 52, height: 31 };
/** By then the switch has finished moving to what the user picked. */
const SETTLE_MS = 300;
/** A row that stays disabled for longer is not saving, so the switch tells how it stands. */
const LONGEST_SAVE_MS = 30_000;

/** The platform's switch. In a list that reuses rows, its row needs a `key` so it starts at its value. */
export function Switch(props: {
  readonly value: boolean;
  readonly disabled?: boolean;
  /** Ignores taps without looking disabled. */
  readonly saving?: boolean;
  /**
   * The row toggles too when it is tapped. UIKit keeps a tap on the switch from its row, but on
   * Android both would get it, so there the row takes it.
   */
  readonly inRow?: boolean;
  readonly accessibilityTitle: string;
  /** The track while on, for a switch whose look is its own. */
  readonly trackColor?: string;
  /** The switch waits for a promise before it moves back. */
  readonly onChange: (value: boolean) => unknown;
}) {
  const theme = useTheme();
  const { value, onChange } = props;
  const busy = props.disabled === true || props.saving === true;
  const view = useRef<SwitchView | null>(null);
  const latest = useRef({ value, busy, onChange });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useLayoutEffect(() => {
    latest.current = { value, busy, onChange };
  });
  useEffect(() => () => clearTimeout(timer.current), []);
  const ref = useCallback((next: SwitchView | null) => {
    view.current = next;
    if (next === null) return;
    next.setOnChange((picked) => {
      // A change that was refused leaves the value as it was, so nothing else moves the switch back.
      let running = true;
      const deadline = performance.now() + LONGEST_SAVE_MS;
      const settle = () => {
        if ((running || latest.current.busy) && performance.now() < deadline) wait();
        else if (view.current !== null) view.current.value = latest.current.value;
      };
      const wait = () => {
        clearTimeout(timer.current);
        timer.current = setTimeout(settle, SETTLE_MS);
      };
      const done = () => {
        running = false;
      };
      void Promise.resolve(latest.current.onChange(picked)).then(done, done);
      wait();
    });
    return () => {
      view.current = null;
      next.setOnChange(undefined);
    };
  }, []);
  return (
    <NativeSwitch
      ref={ref}
      value={value}
      disabled={props.disabled === true}
      handlesTouches={props.saving !== true && !(props.inRow === true && Platform.OS === "android")}
      accessibilityTitle={props.accessibilityTitle}
      trackColor={props.trackColor ?? theme.switchActiveTrack}
      thumbColor={props.trackColor === undefined ? theme.switchActiveThumb : "#ffffff"}
      offTrackColor={theme.switchInactiveTrack}
      offThumbColor={theme.switchInactiveThumb}
      appearance={theme.appearance}
      layout={LAYOUT}
    />
  );
}
