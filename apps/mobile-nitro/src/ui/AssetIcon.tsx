import type { ComponentProps, ReactNode } from "react";
import { Image, type ImageStyleProps } from "nitro-ui-renderer";

import { sourceControlMarks } from "../features/settings/sourceControlIcons/index.ts";
import { fileIcons } from "./icons/fileIcons.ts";

/** `Icon`'s file-type icons and source-control marks, which only screens past Chats show. */
export function AssetIcon(props: {
  readonly kind: "file" | "mark";
  readonly token: string;
  readonly layout: ComponentProps<typeof Image>["layout"];
  readonly alphaStyle: ImageStyleProps | undefined;
  readonly tintStyle: ImageStyleProps;
  readonly fallback: ReactNode;
}) {
  if (props.kind === "file") {
    return (
      <Image
        image={fileIcons[props.token] ?? fileIcons.default!}
        resizeMode="contain"
        layout={props.layout}
        {...(props.alphaStyle === undefined ? {} : { style: props.alphaStyle })}
      />
    );
  }
  const mark = sourceControlMarks[props.token];
  if (mark === undefined) return props.fallback;
  return (
    <Image
      image={mark.image}
      resizeMode="contain"
      layout={props.layout}
      {...(mark.tinted
        ? { style: props.tintStyle }
        : props.alphaStyle === undefined
          ? {}
          : { style: props.alphaStyle })}
    />
  );
}
