import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useCallback, useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrl } from "../../state/assets.ts";
import { Button } from "../../ui/Button.tsx";
import { ImageGalleryView } from "../../ui/ImageGalleryView.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { shareUrl } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";

export type ImageGalleryItem = {
  readonly title: string;
} & ({ readonly url: string } | { readonly resource: AssetResource });

/** A pinch-to-zoom image fitted to the screen below the navigation bar. */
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
      {props.url === null ? null : <ImageGalleryView urls={[props.url]} layout={{ flex: 1 }} />}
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
  const insets = useSafeArea("left", "right");
  return (
    <View
      layout={{
        flex: 1,
        justifyContent: "center",
        gap: 16,
        alignItems: "center",
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      <ListMessage icon={props.icon} title={props.title} detail={props.detail} />
      {url === null ? null : (
        <View layout={{ flexDirection: "row", gap: 12 }}>
          <Button
            label={Platform.OS === "android" ? m(msg("Open in Browser")) : m(msg("Open in Safari"))}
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
          title:
            Platform.OS === "android"
              ? resolve(msg("Open in Browser"))
              : resolve(msg("Open in Safari")),
          icon: "safari",
          onPress: () => openUrl(url),
        },
      ];
}

/**
 * Full-screen pinch-to-zoom image viewer and multi-image swipe gallery, matching RN's FilePreviewGallery.
 */
export function ImagePreviewScreen() {
  const params = useRoute().params as DetailRoutes["ImagePreview"];
  if ("items" in params) {
    if (params.items.length === 0) {
      return <ImagePreview title={params.title} url={null} />;
    }
    return (
      <GalleryPreview
        environmentId={params.environmentId}
        items={params.items}
        initialIndex={params.initialIndex ?? 0}
      />
    );
  }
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

function ResolvedGalleryItemUrl(props: {
  readonly environmentId: EnvironmentId;
  readonly index: number;
  readonly resource: AssetResource;
  readonly onResolved: (index: number, url: string | null) => void;
}) {
  const signed = useAssetUrl(props.environmentId, props.resource);
  const { index, onResolved } = props;
  useEffect(() => {
    onResolved(index, signed);
  }, [index, onResolved, signed]);
  return null;
}

function GalleryPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<ImageGalleryItem>;
  readonly initialIndex: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("bottom", "left", "right", "top");
  const clampedInitial = Math.max(0, Math.min(props.items.length - 1, props.initialIndex));
  const [page, setPage] = useState(clampedInitial);
  const [resolvedUrls, setResolvedUrls] = useState<Array<string | null>>(() =>
    props.items.map((item) => ("url" in item ? item.url : null)),
  );
  const handleResolved = useCallback((index: number, url: string | null) => {
    setResolvedUrls((prev) => {
      if (prev[index] === url) return prev;
      const next = [...prev];
      next[index] = url;
      return next;
    });
  }, []);

  const currentItem = props.items[page] ?? props.items[0];
  const currentUrl = resolvedUrls[page] ?? null;
  const subtitle = props.items.length > 1 ? `${page + 1} / ${props.items.length}` : undefined;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {props.items.map((item, index) =>
        "resource" in item ? (
          <ResolvedGalleryItemUrl
            key={`${item.title}:${JSON.stringify(item.resource)}`}
            environmentId={props.environmentId}
            index={index}
            resource={item.resource}
            onResolved={handleResolved}
          />
        ) : null,
      )}
      <NavigationBar
        title={{
          text: currentItem?.title ?? m(msg("Image")),
          ...(subtitle === undefined ? {} : { subtitle }),
        }}
        menu={{ title: m(msg("Image")), items: urlMenuItems(currentUrl, m) }}
      />
      <View
        layout={{
          flex: 1,
          paddingTop: insets.top + 8,
          paddingBottom: insets.bottom + 8,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        <ImageGalleryView
          urls={resolvedUrls.map((url) => url ?? "")}
          initialIndex={clampedInitial}
          onPageChange={setPage}
          layout={{ flex: 1 }}
        />
      </View>
    </View>
  );
}
