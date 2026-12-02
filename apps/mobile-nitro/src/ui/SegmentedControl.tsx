import {
  flattenThemeColor,
  themeColorWithAlpha,
  themeColorWithContrast,
} from "@t3tools/shared/mobileTheme";
import { SegmentedControlView } from "app-t3uikit";
import { useCallback, useLayoutEffect, useRef } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { type Theme, useTheme } from "./theme.ts";

interface NativeSegmentedControlProps extends SharedViewProps {
  labels?: ReadonlyArray<string>;
  selectedIndex?: number;
  apportionsSegmentWidthsByContent?: boolean;
  fontSize?: number;
  trackColor?: string;
  selectedColor?: string;
  textColor?: string;
  mutedColor?: string;
  appearance?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    SegmentedControlView: { view: SegmentedControlView; props: NativeSegmentedControlProps };
  }
}

const NativeSegmentedControl = registerView(
  "SegmentedControlView",
  () => new SegmentedControlView(),
  {
    ...viewPropsSetters,
    labels: (view, value) => {
      view.labels = value ? [...value] : [];
    },
    selectedIndex: (view, value) => {
      view.selectedIndex = value ?? -1;
    },
    apportionsSegmentWidthsByContent: (view, value) => {
      view.apportionsSegmentWidthsByContent = value ?? false;
    },
    fontSize: (view, value) => {
      view.fontSize = value ?? 0;
    },
    trackColor: (view, value) => {
      view.trackColor = value ?? "";
    },
    selectedColor: (view, value) => {
      view.selectedColor = value ?? "";
    },
    textColor: (view, value) => {
      view.textColor = value ?? "";
    },
    mutedColor: (view, value) => {
      view.mutedColor = value ?? "";
    },
    appearance: (view, value) => {
      view.appearance = value ?? "light";
    },
  },
);

function segmentedColors(theme: Theme) {
  const dark = theme.appearance === "dark";
  const accent = theme.variables["--color-prominent-action"];
  const trackColor = flattenThemeColor(
    themeColorWithAlpha(accent, dark ? 0.12 : 0.08),
    theme.screen,
  );
  const selectedColor = dark
    ? flattenThemeColor(themeColorWithAlpha(accent, 0.32), theme.screen)
    : theme.card;
  const textColor = themeColorWithContrast(
    dark ? theme.foreground : theme.secondaryFillForeground,
    selectedColor,
  );
  const mutedColor = themeColorWithContrast(theme.muted, trackColor, dark ? 7 : 4.5);
  return { trackColor, selectedColor, textColor, mutedColor };
}

/**
 * Native draggable UISegmentedControl on iOS (with Liquid Glass lens & scrub-to-select)
 * and native segmented bar on Android.
 */
export function SegmentedControl<Value extends string | number>(props: {
  readonly options: readonly { readonly value: Value; readonly label: string }[];
  readonly selected: Value | undefined;
  readonly onSelect: (value: Value) => void;
  readonly compact?: boolean;
  readonly apportionsSegmentWidthsByContent?: boolean;
  readonly fontSize?: number;
  readonly flex?: number;
}) {
  const theme = useTheme();
  const colors = segmentedColors(theme);
  const height = props.compact === true ? 34 : 38;
  const fontSize =
    props.fontSize ?? (props.compact === true ? 13 : props.options.length >= 5 ? 13 : 14);
  const apportionsByContent = props.apportionsSegmentWidthsByContent ?? props.options.length >= 4;
  const selectedIndex = props.options.findIndex((option) => option.value === props.selected);

  const latest = useRef({ options: props.options, onSelect: props.onSelect });
  useLayoutEffect(() => {
    latest.current = { options: props.options, onSelect: props.onSelect };
  });

  const ref = useCallback((view: SegmentedControlView | null) => {
    if (view === null) return;
    view.setOnSelectionChange((index) => {
      const option = latest.current.options[Math.round(index)];
      if (option !== undefined) latest.current.onSelect(option.value);
    });
    return () => {
      view.setOnSelectionChange(undefined);
    };
  }, []);

  return (
    <NativeSegmentedControl
      labels={props.options.map((option) => option.label)}
      selectedIndex={selectedIndex}
      apportionsSegmentWidthsByContent={apportionsByContent}
      fontSize={fontSize}
      trackColor={colors.trackColor}
      selectedColor={colors.selectedColor}
      textColor={colors.textColor}
      mutedColor={colors.mutedColor}
      appearance={theme.appearance}
      layout={props.flex === undefined ? { height } : { height, flex: props.flex }}
      ref={ref}
    />
  );
}
