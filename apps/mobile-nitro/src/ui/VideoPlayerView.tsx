import { VideoPlayerView as NativeVideoPlayerView } from "app-t3uikit";
import { useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

interface NativeVideoProps extends SharedViewProps {
  url?: string;
  autoplay?: boolean;
  muted?: boolean;
  loop?: boolean;
  showsControls?: boolean;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    VideoPlayerView: { view: NativeVideoPlayerView; props: NativeVideoProps };
  }
}

const NativeVideoHost = registerView("VideoPlayerView", () => new NativeVideoPlayerView(), {
  ...viewPropsSetters,
  url: (view, value) => {
    view.url = value ?? "";
  },
  autoplay: (view, value) => {
    view.autoplay = value ?? false;
  },
  muted: (view, value) => {
    view.muted = value ?? false;
  },
  loop: (view, value) => {
    view.loop = value ?? false;
  },
  showsControls: (view, value) => {
    view.showsControls = value ?? true;
  },
});

export interface VideoPlayerViewProps extends Pick<SharedViewProps, "layout" | "style"> {
  readonly url: string;
  readonly autoplay?: boolean;
  readonly muted?: boolean;
  readonly loop?: boolean;
  readonly showsControls?: boolean;
  readonly playerRef?: (player: NativeVideoPlayerView | null) => void;
  readonly onReady?: (width: number, height: number, durationSec: number) => void;
  readonly onError?: (message: string) => void;
}

export function VideoPlayerView(props: VideoPlayerViewProps) {
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });
  const [attach] = useState(() => (view: NativeVideoPlayerView | null) => {
    if (view === null) return;
    view.setOnReady((w, h, d) => {
      handlers.current.playerRef?.(view);
      handlers.current.onReady?.(w, h, d);
    });
    view.setOnError((message) => handlers.current.onError?.(message));
    return () => {
      handlers.current.playerRef?.(null);
      view.pause();
      view.setOnReady(undefined);
      view.setOnError(undefined);
    };
  });
  return (
    <NativeVideoHost
      layout={props.layout}
      style={props.style}
      url={props.url}
      autoplay={props.autoplay ?? false}
      muted={props.muted ?? false}
      loop={props.loop ?? false}
      showsControls={props.showsControls ?? true}
      ref={attach}
    />
  );
}
