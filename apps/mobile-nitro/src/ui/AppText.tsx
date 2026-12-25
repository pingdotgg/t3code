import { useAtomValue } from "@effect/atom-react";
import { Text, type TextProps } from "nitro-ui-renderer";
import type { ReactNode } from "react";

import { appearanceTypographyAtom } from "./fonts.ts";
import { textScale, TextScaleContext, useTextScale } from "./typography.ts";

/** Goes once around a React root, so its scaled text follows a change of the text size. */
export function TextScaleProvider(props: { readonly children: ReactNode }) {
  const scale = useAtomValue(appearanceTypographyAtom, textScale);
  return <TextScaleContext value={scale}>{props.children}</TextScaleContext>;
}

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
