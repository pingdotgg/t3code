import { SliderView } from "app-t3uikit";
import { Platform } from "nitro-ui-core";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { useTheme } from "./theme.ts";

type SliderSettings = Pick<SliderView, "min" | "max" | "step" | "value" | "label" | "valueLabel">;

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    SliderView: { view: SliderView; props: SharedViewProps & SliderSettings & { tint: string } };
  }
}

const NativeSlider = registerView("SliderView", () => new SliderView(), {
  ...viewPropsSetters,
  min: (view, value) => {
    view.min = value;
  },
  max: (view, value) => {
    view.max = value;
  },
  step: (view, value) => {
    view.step = value;
  },
  value: (view, value) => {
    view.value = value;
  },
  label: (view, value) => {
    view.label = value;
  },
  valueLabel: (view, value) => {
    view.valueLabel = value;
  },
  tint: (view, value) => {
    view.tint = value;
  },
});

export interface SliderProps extends SliderSettings {
  readonly onChange: (value: number) => void;
}

export function Slider({ onChange, ...settings }: SliderProps) {
  const theme = useTheme();
  return (
    <NativeSlider
      {...settings}
      tint={theme.primary}
      layout={{ flex: 1, height: Platform.OS === "ios" ? 44 : 48 }}
      ref={(view) => {
        if (view === null) return;
        view.setOnChange(onChange);
        return () => view.setOnChange(undefined);
      }}
    />
  );
}
