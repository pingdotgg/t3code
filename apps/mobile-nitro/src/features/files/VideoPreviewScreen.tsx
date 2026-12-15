import { blockedAssetUrlState } from "@t3tools/client-runtime/state/assets";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { type AssetUrlState, refreshAssetUrl, watchAssetUrlState } from "../../state/assets.ts";
import { useFilesystemReadAccess } from "../../state/filesystem.ts";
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
  const access = useFilesystemReadAccess(props.environmentId);
  const blocked = blockedAssetUrlState(props.resource, access);
  const isBlocked = blocked !== null;
  const [observedState, setState] = useState<AssetUrlState>({ _tag: "Loading" });
  const [pinnedUrl, setPinnedUrl] = useState<string | null>(null);
  if (isBlocked && pinnedUrl !== null) setPinnedUrl(null);
  const state = blocked ?? observedState;
  const url = isBlocked ? null : pinnedUrl;
  useEffect(() => {
    if (isBlocked) return;
    return watchAssetUrlState(props.environmentId, props.resource, (next) => {
      setState(next);
      if (
        next._tag === "Success" &&
        next.expiresAt > toServerClock(props.environmentId, Date.now())
      ) {
        setPinnedUrl((current) => current ?? next.url);
      }
    });
  }, [props.environmentId, props.resource, isBlocked]);
  const retry = async () => {
    if (isBlocked) return false;
    const next = await refreshAssetUrl(props.environmentId, props.resource);
    if (next === null) return false;
    setPinnedUrl(next);
    return true;
  };
  if (url === null && state._tag === "Failure") {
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
        ) : isBlocked ? (
          <View layout={{ gap: 12 }}>
            <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
              {access.error ?? ""}
            </Text>
            <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
              {m(msg("Reconnect the environment to load the preview."))}
            </Text>
          </View>
        ) : (
          <Button label={m(msg("Try again"))} tone="secondary" onPress={() => void retry()} />
        )}
      </View>
    );
  }
  return (
    <VideoFilePreview
      url={url === null ? null : url + (props.srcFragment ?? "")}
      media={props.media}
      autoplay
      onRetry={retry}
    />
  );
}
