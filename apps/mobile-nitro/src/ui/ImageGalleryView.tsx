import { ImageGalleryView as NativeImageGalleryView } from "app-t3uikit";
import { useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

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
  readonly onImageFailed?: (url: string) => void;
}

export function ImageGalleryView(props: ImageGalleryViewProps) {
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });
  const [attach] = useState(() => (view: NativeImageGalleryView | null) => {
    if (view === null) return;
    view.setOnPageChange((index) => handlers.current.onPageChange?.(index));
    view.setOnImageFailed((url) => handlers.current.onImageFailed?.(url));
    return () => {
      view.setOnPageChange(undefined);
      view.setOnImageFailed(undefined);
    };
  });
  return (
    <NativeGalleryHost
      layout={props.layout}
      style={props.style}
      urls={[...props.urls]}
      initialIndex={props.initialIndex ?? 0}
      ref={attach}
    />
  );
}
