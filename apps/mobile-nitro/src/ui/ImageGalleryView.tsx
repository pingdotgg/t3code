import { useAtomValue } from "@effect/atom-react";
import type { FaviconColorScheme } from "@t3tools/shared/projectFaviconColorScheme";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import { AsyncResult, Atom } from "effect/reactivity";
import { ImageGalleryView as NativeImageGalleryView } from "app-t3uikit";
import { useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { isSvgUrl } from "./dataImageUri.ts";
import { loadSvg } from "./RemoteImage.tsx";
import { useTheme } from "./theme.ts";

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

const svgDisplayUrl = Atom.family(
  ({ url, scheme }: { readonly url: string; readonly scheme: FaviconColorScheme }) =>
    Atom.make(
      Effect.promise(() =>
        loadSvg(url, scheme).then(
          (svg) => `data:image/svg+xml;base64,${Base64.encode(svg)}`,
          () => url,
        ),
      ),
    ).pipe(Atom.withLabel("gallery-svg-display-url")),
);

/** SVG URLs become data URLs in the scheme's colors; an empty one is still loading. */
const displayUrls = Atom.family(
  (source: { readonly urls: ReadonlyArray<string>; readonly scheme: FaviconColorScheme }) =>
    Atom.make((get) =>
      source.urls.map((url) =>
        isSvgUrl(url)
          ? AsyncResult.getOrElse(get(svgDisplayUrl({ url, scheme: source.scheme })), () => "")
          : url,
      ),
    ).pipe(Atom.withLabel("gallery-display-urls")),
);

export interface ImageGalleryViewProps extends Pick<SharedViewProps, "layout" | "style"> {
  readonly urls: ReadonlyArray<string>;
  readonly initialIndex?: number;
  readonly onPageChange?: (index: number) => void;
}

export function ImageGalleryView(props: ImageGalleryViewProps) {
  const urls = useAtomValue(displayUrls({ urls: props.urls, scheme: useTheme().appearance }));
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
  return (
    <NativeGalleryHost
      layout={props.layout}
      style={props.style}
      urls={urls}
      initialIndex={props.initialIndex ?? 0}
      ref={attach}
    />
  );
}
