import { flattenThemeColor, themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { SegmentedControlView } from "app-t3uikit";
import { useCallback, useLayoutEffect, useRef } from "react";
import { registerView, type SharedViewProps, View, viewPropsSetters } from "nitro-ui-renderer";

import { Pressable } from "./Pressable.tsx";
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

const COVER_LAYOUT = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;

function segmentedColors(theme: Theme) {
  const dark = theme.appearance === "dark";
  // Leave track empty so iOS UISegmentedControl uses native translucent chrome instead of
  // double-compositing a fill over UIKit's backdrop. In dark mode, tone the thumb to a rich
  // elevated charcoal so it doesn't look chalky on OLED black sheets.
  return {
    trackColor: "",
    selectedColor: dark
      ? flattenThemeColor(themeColorWithAlpha(theme.foreground, 0.12), theme.groupedCard)
      : "",
    textColor: theme.foreground,
    mutedColor: themeColorWithAlpha(theme.foreground, dark ? 0.68 : 0.62),
  };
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
  readonly disabled?: boolean;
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

  const control = (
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
  if (props.disabled === undefined) return control;
  // The native control moves its own highlight on touch, so a cover takes the touches instead.
  return (
    <View
      layout={props.flex === undefined ? {} : { flex: props.flex }}
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      {control}
      {props.disabled ? <Pressable disabled onPress={() => {}} layout={COVER_LAYOUT} /> : null}
    </View>
  );
}
