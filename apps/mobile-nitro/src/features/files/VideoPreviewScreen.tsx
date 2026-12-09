import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { type AssetUrlState, refreshAssetUrl, watchAssetUrlState } from "../../state/assets.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { VideoFilePreview } from "./VideoFilePreview.tsx";

export function VideoPreviewScreen() {
  const params = useRoute().params as DetailRoutes["VideoPreview"];
  return "url" in params ? (
    <VideoFilePreview url={params.url} media={params.media} autoplay />
  ) : (
    <AssetVideoPreview
      key={`${params.environmentId}:${JSON.stringify(params.resource)}`}
      {...params}
    />
  );
}

function AssetVideoPreview(
  props: Extract<DetailRoutes["VideoPreview"], { readonly resource: unknown }>,
) {
  const theme = useTheme();
  const m = useMessages();
  const [state, setState] = useState<AssetUrlState>({ _tag: "Loading" });
  const [pinnedUrl, setPinnedUrl] = useState<string | null>(null);
  useEffect(
    () =>
      watchAssetUrlState(props.environmentId, props.resource, (next) => {
        setState(next);
        if (next._tag === "Success" && next.expiresAt > Date.now()) {
          setPinnedUrl((current) => current ?? next.url);
        }
      }),
    [props.environmentId, props.resource],
  );
  const retry = async () => {
    const next = await refreshAssetUrl(props.environmentId, props.resource);
    if (next === null) return false;
    setPinnedUrl(next);
    return true;
  };
  if (pinnedUrl === null && state._tag === "Failure") {
    return (
      <View
        layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 }}
        style={{ background: theme.screen }}
      >
        <Text fontSize={16} color={theme.foreground} textAlign="center">
          {m(msg("Couldn't show this file"))}
        </Text>
        {state.reason === "missing-file-access" ? (
          <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
            {m(
              msg("This connection cannot read host files. Pair again with a new link to view it."),
            )}
          </Text>
        ) : (
          <Button label={m(msg("Try again"))} tone="secondary" onPress={() => void retry()} />
        )}
      </View>
    );
  }
  return (
    <VideoFilePreview
      url={pinnedUrl === null ? null : pinnedUrl + (props.srcFragment ?? "")}
      media={props.media}
      autoplay
      onRetry={retry}
    />
  );
}
