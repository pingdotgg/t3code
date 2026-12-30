import { useEffect, useState } from "react";
import { Image, View } from "nitro-ui-renderer";

import { isInlineSvgDataUrl } from "./dataImageUri.ts";
import { Icon } from "./Icon.tsx";
import { imageLoaderFor, svgImageLoaderFor } from "./RemoteImage.tsx";
import { useTheme } from "./theme.ts";

const SIZE = 20;
const BOX = { width: 22, height: 22, alignItems: "center", justifyContent: "center" } as const;
const IMAGE_LAYOUT = { width: SIZE, height: SIZE, overflow: "hidden" } as const;
const IMAGE_STYLE = { cornerRadius: 4 } as const;

const loaderFor = (icon: string) =>
  isInlineSvgDataUrl(icon) || /\.svg(?:$|[?#])/i.test(icon)
    ? svgImageLoaderFor(icon, SIZE * 3)
    : imageLoaderFor(icon);

/** As on web: the MCP server's own icon, else a globe for an address or a terminal for a command. */
export function McpServerIcon(props: {
  readonly icon: string | undefined;
  readonly command: boolean;
}) {
  const theme = useTheme();
  const { icon } = props;
  const [loaded, setLoaded] = useState<string | null>(null);
  // An Image never reports a failed load, so the glyph stays until the icon has arrived.
  useEffect(() => {
    if (icon === undefined) return;
    let current = true;
    loaderFor(icon)
      .loadImage()
      .then(
        () => {
          if (current) setLoaded(icon);
        },
        () => undefined,
      );
    return () => {
      current = false;
    };
  }, [icon]);
  return (
    <View layout={BOX}>
      {icon !== undefined && icon === loaded ? (
        <Image
          image={loaderFor(icon)}
          resizeMode="contain"
          layout={IMAGE_LAYOUT}
          style={IMAGE_STYLE}
        />
      ) : (
        <Icon name={props.command ? "terminal" : "globe"} size={SIZE} color={theme.iconMuted} />
      )}
    </View>
  );
}
