import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Image } from "expo-image";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { assetImageSource } from "../../lib/assetImageSource";
import { useImageAssetUrlState } from "../../state/assets";

export function CaptainAvatar({
  environmentId,
  attachmentId,
  size,
}: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly size: number;
}) {
  const resource = { _tag: "attachment", attachmentId } as const;
  const state = useImageAssetUrlState(environmentId, resource);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <View
      pointerEvents="none"
      className="items-center justify-center overflow-hidden bg-subtle"
      style={{ width: size, height: size, borderRadius: size / 4 }}
    >
      {state._tag === "Success" && state.url !== failedUrl ? (
        <Image
          source={assetImageSource(environmentId, resource, state.url)}
          recyclingKey={`${environmentId}:${attachmentId}`}
          contentFit="cover"
          cachePolicy="memory-disk"
          onError={() => setFailedUrl(state.url)}
          style={{ width: size, height: size }}
        />
      ) : (
        <SymbolView
          name="square.stack.3d.up"
          size={size * 0.6}
          tintColorClassName="accent-icon-muted"
        />
      )}
    </View>
  );
}
