import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Image } from "expo-image";
import { useIsFocused } from "@react-navigation/native";
import { useState } from "react";
import { StyleSheet } from "react-native";

import type { DraftComposerFileAttachment } from "../lib/composerImages";
import { loadLocalAttachmentPreview } from "../lib/localAttachmentPreview";
import type { VideoPosterFrame } from "../lib/videoFrame";
import { cachedVideoThumbnail, loadVideoThumbnail } from "../lib/videoThumbnails";

interface VideoThumbnailTarget {
  readonly cacheKey: string;
  readonly source: string | DraftComposerFileAttachment;
  readonly contentKey: string | undefined;
}

// Plain-object keys compare structurally (Effect `Equal`/`Hash`).
const videoThumbnailAtom = Atom.family((target: VideoThumbnailTarget) =>
  Atom.make(
    Effect.promise((signal) =>
      loadVideoThumbnail(
        target.cacheKey,
        async (sourceSignal) =>
          typeof target.source === "string"
            ? { uri: target.source, dispose: () => undefined }
            : loadLocalAttachmentPreview(target.source, sourceSignal),
        signal,
        target.contentKey,
      ),
    ),
  ).pipe(Atom.withLabel(`video-thumbnail:${target.cacheKey}`)),
);

const noVideoThumbnail = Atom.make(AsyncResult.initial<VideoPosterFrame | null>()).pipe(
  Atom.withLabel("video-thumbnail:none"),
);

export function VideoThumbnailImage(props: {
  readonly cacheKey: string;
  readonly source: string | DraftComposerFileAttachment | null;
  readonly contentKey?: string | undefined;
  readonly contentFit?: "cover" | "contain";
}) {
  const { cacheKey, source, contentKey } = props;
  // Extraction starts only while the screen is focused; leaving it skips queued loads.
  const isFocused = useIsFocused();
  const loaded = useAtomValue(
    source && isFocused ? videoThumbnailAtom({ cacheKey, source, contentKey }) : noVideoThumbnail,
  );
  const thumbnail =
    (loaded._tag === "Success" ? loaded.value : null) ?? cachedVideoThumbnail(cacheKey, contentKey);

  // iOS draws a frame object the moment its prop is set, with the contentFit the view has then,
  // and a later contentFit never refits it. Send the frame after mount so contentFit is set first.
  const [laidOut, setLaidOut] = useState(false);
  return (
    <Image
      onLayout={() => setLaidOut(true)}
      source={laidOut ? thumbnail : null}
      style={StyleSheet.absoluteFill}
      contentFit={props.contentFit ?? "cover"}
      recyclingKey={cacheKey}
      accessible={false}
    />
  );
}
