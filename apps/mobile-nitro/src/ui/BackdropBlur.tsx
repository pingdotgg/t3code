import { BackdropBlurView } from "app-t3uikit";
import {
  type ColorValue,
  processColor,
  registerView,
  type SharedViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";

interface NativeProps extends SharedViewProps {
  blurRadius?: number;
  tintColor?: ColorValue;
  backdropColor?: ColorValue;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    BackdropBlurView: { view: BackdropBlurView; props: NativeProps };
  }
}

/**
 * Android's frosted surface: the List behind it, blurred, under `tintColor`. Fill the rounded,
 * clipped container it frosts. See `Modules/T3UIKit/src/BackdropBlurView.nitro.ts`.
 */
export const BackdropBlur = registerView("BackdropBlurView", () => new BackdropBlurView(), {
  ...viewPropsSetters,
  blurRadius: (view, value) => {
    view.blurRadius = value ?? 0;
  },
  tintColor: (view, value) => {
    view.tintColor = value === undefined ? 0 : processColor(value);
  },
  backdropColor: (view, value) => {
    view.backdropColor = value === undefined ? 0 : processColor(value);
  },
});
