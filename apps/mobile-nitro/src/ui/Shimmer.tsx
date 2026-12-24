import { ShimmerView } from "app-t3uikit";
import type { ReactNode } from "react";
import { registerView, type SharedViewProps, View, viewPropsSetters } from "nitro-ui-renderer";

interface NativeProps extends SharedViewProps {
  active?: boolean;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    ShimmerView: { view: ShimmerView; props: NativeProps };
  }
}

const NativeShimmer = registerView("ShimmerView", () => new ShimmerView(), {
  ...viewPropsSetters,
  active: (view, value) => {
    view.active = value ?? false;
  },
});

const OVERLAY = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;
const HUG = { flexShrink: 1, minWidth: 0 } as const;

/**
 * apps/mobile's ShimmeringWorkContent: `base` (muted) with a `highlight` copy (foreground) swept
 * over it while `active`. The view hugs its content, so the sweep spans the text, not the row.
 */
export function Shimmer(props: {
  readonly active: boolean;
  readonly base: ReactNode;
  readonly highlight: ReactNode;
}) {
  if (!props.active) return props.base;
  return (
    <NativeShimmer active layout={HUG}>
      {props.base}
      <View layout={OVERLAY}>{props.highlight}</View>
    </NativeShimmer>
  );
}
