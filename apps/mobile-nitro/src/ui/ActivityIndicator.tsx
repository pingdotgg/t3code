import { ActivityIndicatorView } from "app-t3uikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "react-nitro-renderer";

declare module "react-nitro-renderer" {
  interface ViewDefinitionMap {
    ActivityIndicatorView: { view: ActivityIndicatorView; props: SharedViewProps };
  }
}

const NativeActivityIndicator = registerView(
  "ActivityIndicatorView",
  () => new ActivityIndicatorView(),
  viewPropsSetters,
);

/** apps/mobile's AppActivityIndicator: the platform spinner in a muted tint. */
export function ActivityIndicator(props: Pick<SharedViewProps, "layout">) {
  return <NativeActivityIndicator layout={props.layout ?? { width: 24, height: 24 }} />;
}
