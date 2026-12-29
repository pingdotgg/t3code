import { ImageGalleryView as NativeImageGalleryView } from "app-t3uikit";
import { useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { drawableImageUrl, useConvertedImageUrls } from "./tiffPreviews.ts";

interface NativeImageGalleryProps extends SharedViewProps {
  urls?: string[];
  initialIndex?: number;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    ImageGalleryView: { view: NativeImageGalleryView; props: NativeImageGalleryProps };
  }
}

const NativeGalleryHost = registerView("ImageGalleryView", () => new NativeImageGalleryView(), {
  ...viewPropsSetters,
  urls: (view, value) => {
    view.urls = value ?? [];
  },
  initialIndex: (view, value) => {
    view.initialIndex = value ?? 0;
  },
});

export interface ImageGalleryViewProps extends Pick<SharedViewProps, "layout" | "style"> {
  readonly urls: ReadonlyArray<string>;
  readonly initialIndex?: number;
  readonly onPageChange?: (index: number) => void;
}

export function ImageGalleryView(props: ImageGalleryViewProps) {
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });
  const [attach] = useState(() => (view: NativeImageGalleryView | null) => {
    if (view === null) return;
    view.setOnPageChange((index) => handlers.current.onPageChange?.(index));
    return () => {
      view.setOnPageChange(undefined);
    };
  });
  const converted = useConvertedImageUrls(props.urls);
  return (
    <NativeGalleryHost
      layout={props.layout}
      style={props.style}
      urls={props.urls.map((url) => drawableImageUrl(converted, url) ?? "")}
      initialIndex={props.initialIndex ?? 0}
      ref={attach}
    />
  );
}
