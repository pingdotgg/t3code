import { Text, type TextProps } from "nitro-ui-renderer";

import { useTextScale } from "./typography.ts";

/**
 * apps/mobile's AppText: `fontSize` and `lineHeight` are given for the default 16 pt text size and
 * follow the reader's Appearance text size. Text in a box that cannot grow uses the renderer's Text.
 */
export function AppText({ fontSize = 17, lineHeight, ...props }: TextProps) {
  const size = useTextScale();
  return (
    <Text
      {...props}
      fontSize={size(fontSize)}
      {...(lineHeight === undefined ? {} : { lineHeight: size(lineHeight) })}
    />
  );
}
