import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "./Dialog";
import { requireNativeModule } from "expo";
import { useMessages, msg } from "gt-react-native";
import { useEffect, useEffectEvent, useId } from "react";

import { loadLocalAttachmentPreview } from "../../lib/localAttachmentPreview";
import { usePreviewPresentation, videoPreviewKey } from "../../lib/previewPresentation";
import { fullscreenVideoClosed, fullscreenVideoOpened } from "../../lib/videoAudioSession";
import type { AttachPreviewFile } from "../../lib/mediaActionsSource";
import { mediaVideoPreviewUri, type VideoPreviewSource } from "../../lib/videoPreviewSource";
import { getPlayableAssetUrl, refreshAssetUrl } from "../../state/assets";
import { usePreparedConnection } from "../../state/session";
import {
  acquireAudioSession,
  activateAudioSession,
  getAudioSessionEpoch,
  isAudioSessionOwner,
  releaseAudioSession,
} from "../../lib/audioSession";

export type { VideoPreviewSource } from "../../lib/videoPreviewSource";

const NativeControls = requireNativeModule<{
  presentVideo(
    uri: string,
    title: string,
    sourceIdentifier: string,
    identifier: string,
  ): Promise<void>;
  dismissVideo(identifier: string): Promise<void>;
  addListener(
    event: "videoPlaybackChange",
    listener: (event: { identifier: string; isPlaying: boolean }) => void,
  ): { remove(): void };
}>("T3NativeControls");

// dismissVideo only requests dismissal. presentVideo settles once UIKit frees the presenter.
let activeNativePresentation: Promise<void> = Promise.resolve();

function enqueuePresentation(present: () => Promise<void>) {
  const result = activeNativePresentation.then(present);
  activeNativePresentation = result.catch(() => {});
  return result;
}

function isPreviewUnavailable(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (("message" in error && error.message === "The video preview is no longer available.") ||
      ("code" in error && (error.code === 2 || error.code === "2")))
  );
}

function NativeVideoPreview(props: {
  readonly source: VideoPreviewSource;
  readonly onRequestClose: () => void;
}) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const { source } = props;
  const localAttachment = source.type === "local" ? source.attachment : null;
  const identifier = useId();
  const onRequestClose = useEffectEvent(props.onRequestClose);
  const environmentId =
    source.type === "media" && "environmentId" in source ? source.environmentId : null;
  const preparedConnection = usePreparedConnection(environmentId);
  const name = source.type === "media" ? source.name : source.attachment.name;
  const resolvePlaybackUrl = useEffectEvent(async (signal: AbortSignal, force = false) => {
    if (source.type !== "media") throw new Error(m(msg("Could not load this video.")));
    if (!("resource" in source)) return { uri: source.uri, fromCache: false };
    const asset = await getPlayableAssetUrl(source.environmentId, source.resource, {
      signal,
      force,
    }).catch(() => null);
    const uri = mediaVideoPreviewUri(source, asset?.url ?? null);
    if (uri !== null && asset) return { uri, fromCache: asset.fromCache };
    throw new Error(
      preparedConnection._tag === "None"
        ? m(msg("Reconnect to this environment and open the video again."))
        : m(msg("Could not load this video. Check the connection and try again.")),
    );
  });
  const reauthorize = useEffectEvent(() => {
    if (source.type === "media" && "resource" in source) {
      void refreshAssetUrl(source.environmentId, source.resource).catch(() => {});
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- presents the native fullscreen video and owns its audio session and file lease until cleanup
  useEffect(() => {
    const controller = new AbortController();
    let expectedAudioEpoch = getAudioSessionEpoch();
    let interrupted = false;
    // A pause while AVKit still loads is the user's too; a retry would autoplay over it.
    let playbackChanged = false;
    let token: ReturnType<typeof acquireAudioSession> | null = null;
    const release = () => {
      if (token) void releaseAudioSession(token).catch(() => {});
      token = null;
    };
    const onInterrupt = () => {
      interrupted = true;
      release();
      void NativeControls.dismissVideo(identifier).catch(() => {});
    };
    const acquire = () => {
      const next = acquireAudioSession("playback", onInterrupt);
      if (!isAudioSessionOwner(next)) {
        onInterrupt();
        return null;
      }
      token = next;
      return next;
    };
    const subscription = NativeControls.addListener("videoPlaybackChange", (event) => {
      if (event.identifier !== identifier || controller.signal.aborted || interrupted) return;
      playbackChanged = true;
      if (event.isPlaying) {
        if (!token) acquire();
      } else release();
    });
    let ready = false;
    const present = async (uri: string) => {
      if (controller.signal.aborted || interrupted) return;
      await enqueuePresentation(async () => {
        if (controller.signal.aborted || interrupted) return;
        if (getAudioSessionEpoch() !== expectedAudioEpoch) {
          interrupted = true;
          return;
        }
        const current = acquire();
        if (!current) return;
        expectedAudioEpoch = getAudioSessionEpoch();
        if (
          !(await activateAudioSession(current, { nativePlayback: true })) ||
          controller.signal.aborted ||
          interrupted
        ) {
          return;
        }
        ready = true;
        await NativeControls.presentVideo(uri, name, source.sourceIdentifier ?? "", identifier);
      }).finally(release);
    };
    fullscreenVideoOpened();
    void (async () => {
      const file =
        localAttachment !== null
          ? await loadLocalAttachmentPreview(localAttachment, controller.signal)
          : null;
      if (localAttachment !== null && !file) return;
      if (file) {
        // Native completion follows dismissal, so local playback keeps its file lease.
        await present(file.uri).finally(() => file.dispose());
      } else {
        const initial = await resolvePlaybackUrl(controller.signal);
        try {
          await present(initial.uri);
        } catch (error) {
          if (
            !ready ||
            !initial.fromCache ||
            playbackChanged ||
            controller.signal.aborted ||
            interrupted ||
            isPreviewUnavailable(error)
          ) {
            throw error;
          }
          // A valid signature can still refer to an inode replaced since the poster loaded.
          ready = false;
          const fresh = await resolvePlaybackUrl(controller.signal, true);
          if (fresh.fromCache) throw error;
          await present(fresh.uri);
        }
      }
      if (!controller.signal.aborted) onRequestClose();
    })().catch((error: unknown) => {
      release();
      if (controller.signal.aborted) return;
      if (interrupted) {
        onRequestClose();
        return;
      }
      // AVKit gives no retry, so re-mint now; the minted URL may already be unusable.
      if (ready && !isPreviewUnavailable(error)) reauthorize();
      Dialog.alert(
        readMessages()(msg("Could not open video")),
        ready
          ? readMessages()(
              msg(
                "This video couldn't be loaded or played. Check the connection, or touch and hold the video to save or share the original.",
              ),
            )
          : error instanceof Error
            ? (errorDisplayMessage(error, readMessages()) ?? error.message)
            : readMessages()(msg("Could not load this video.")),
      );
      onRequestClose();
    });
    return () => {
      controller.abort();
      fullscreenVideoClosed();
      subscription.remove();
      release();
      void NativeControls.dismissVideo(identifier).catch(() => undefined);
    };
  }, [localAttachment, name, source.sourceIdentifier, identifier]);

  return null;
}

export function VideoPreviewModal(props: {
  readonly source: VideoPreviewSource | null;
  readonly onRequestClose: () => void;
  /** Android only: iOS plays in AVKit, which has no app actions. */
  readonly onAttachFile?: AttachPreviewFile | undefined;
}) {
  usePreviewPresentation(
    props.source === null ? null : videoPreviewKey(props.source),
    props.onRequestClose,
  );
  if (!props.source) return null;
  return (
    <NativeVideoPreview
      key={videoPreviewKey(props.source)}
      source={props.source}
      onRequestClose={props.onRequestClose}
    />
  );
}
