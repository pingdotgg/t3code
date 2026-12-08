import { useRoute } from "nitro-ui-navigation";

import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import { VideoFilePreview } from "./VideoFilePreview.tsx";

export function VideoPreviewScreen() {
  const params = useRoute().params as DetailRoutes["VideoPreview"];
  return "url" in params ? (
    <VideoFilePreview url={params.url} media={params.media} autoplay />
  ) : (
    <AssetVideoPreview {...params} />
  );
}

function AssetVideoPreview(
  props: Extract<DetailRoutes["VideoPreview"], { readonly resource: unknown }>,
) {
  const state = useAssetUrlState(props.environmentId, props.resource);
  const url = state._tag === "Success" ? state.url + (props.srcFragment ?? "") : null;
  return <VideoFilePreview url={url} media={props.media} autoplay />;
}
