import { msg } from "gt-i18n";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { useRoute } from "react-nitro-navigation";
import { Image, View } from "react-nitro-renderer";

import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { useAssetUrl } from "../../state/assets.ts";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { shareUrl } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";

/** An image fitted to the screen below the navigation bar. */
export function FittedImage(props: { readonly url: string | null }) {
  const insets = useSafeArea("bottom", "left", "right", "top");
  return (
    <View
      layout={{
        flex: 1,
        paddingTop: insets.top + 8,
        paddingBottom: insets.bottom + 8,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {props.url === null ? null : (
        <Image image={imageLoaderFor(props.url)} resizeMode="contain" layout={{ flex: 1 }} />
      )}
    </View>
  );
}

/** A file this app cannot draw: it opens in Safari or the share sheet from its signed URL. */
export function ExternalFilePreview(props: {
  readonly url: string | null;
  readonly icon: string;
  readonly title: string;
  readonly detail: string;
}) {
  const { url } = props;
  const m = useMessages();
  return (
    <View layout={{ gap: 16, alignItems: "center" }}>
      <ListMessage icon={props.icon} title={props.title} detail={props.detail} />
      {url === null ? null : (
        <View layout={{ flexDirection: "row", gap: 12 }}>
          <Button
            label={m(msg("Open in Safari"))}
            icon="safari"
            tone="primary"
            onPress={() => openUrl(url)}
          />
          <Button
            label={m(msg("Share"))}
            icon="square.and.arrow.up"
            onPress={() => shareUrl(url)}
          />
        </View>
      )}
    </View>
  );
}

/** The menu items for a file's signed URL, like apps/mobile's media actions. */
export function urlMenuItems(url: string | null, resolve: MessageResolver) {
  return url === null
    ? []
    : [
        {
          id: "share",
          title: resolve(msg("Save or share")),
          icon: "square.and.arrow.up",
          onPress: () => shareUrl(url),
        },
        {
          id: "open",
          title: resolve(msg("Open in Safari")),
          icon: "safari",
          onPress: () => openUrl(url),
        },
      ];
}

/** One image full screen, from a message attachment, the workspace or the web. */
export function ImagePreviewScreen() {
  const params = useRoute().params as DetailRoutes["ImagePreview"];
  return "url" in params ? (
    <ImagePreview title={params.title} url={params.url} />
  ) : (
    <AssetImagePreview {...params} />
  );
}

function AssetImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly resource: AssetResource;
}) {
  return (
    <ImagePreview title={props.title} url={useAssetUrl(props.environmentId, props.resource)} />
  );
}

function ImagePreview(params: { readonly title: string; readonly url: string | null }) {
  const theme = useTheme();
  const m = useMessages();
  const { url } = params;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: params.title }}
        menu={{ title: m(msg("Image")), items: urlMenuItems(url, m) }}
      />
      <FittedImage url={url} />
    </View>
  );
}
