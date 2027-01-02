import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useState } from "react";
import { Image, View } from "nitro-ui-renderer";

import { useImageAssetUrlState } from "../../state/assets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useAssetImageLoader } from "../../ui/assetImages.ts";
import { useTheme } from "../../ui/theme.ts";

export function CaptainAvatar({
  environmentId,
  attachmentId,
  size,
}: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly size: number;
}) {
  const theme = useTheme();
  const resource = { _tag: "attachment", attachmentId } as const;
  const state = useImageAssetUrlState(environmentId, resource);
  const image = useAssetImageLoader(environmentId, resource, state);
  const [loaded, setLoaded] = useState<typeof image>(null);
  // Nitro Image has no error event. Keep the captain glyph until the loader has decoded the photo.
  useEffect(() => {
    if (!image) return;
    let current = true;
    image.loadImage().then(
      () => {
        if (current) setLoaded(image);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [image]);
  const layout = { width: size, height: size, overflow: "hidden" } as const;
  const style = { background: theme.subtle, cornerRadius: size / 4 };
  return image === null || image !== loaded ? (
    <View layout={{ ...layout, alignItems: "center", justifyContent: "center" }} style={style}>
      <Icon name="square.stack.3d.up" size={size * 0.6} color={theme.iconMuted} />
    </View>
  ) : (
    <Image
      image={image}
      recyclingKey={`${environmentId}:${attachmentId}`}
      decodeSize="original"
      resizeMode="cover"
      layout={layout}
      style={style}
    />
  );
}
