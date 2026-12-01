import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "./Dialog";
import { requireNativeModule } from "expo";
import { fetch } from "expo/fetch";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";
import { useEffect, useEffectEvent, useId } from "react";

import { m } from "../../i18n/messages";
import { loadLocalAttachmentPreview } from "../../lib/localAttachmentPreview";
import { usePreviewPresentation, videoPreviewKey } from "../../lib/previewPresentation";
import { fullscreenVideoClosed, fullscreenVideoOpened } from "../../lib/videoAudioSession";
import { mediaVideoPreviewUri, type VideoPreviewSource } from "../../lib/videoPreviewSource";
import { isMatroskaVideo } from "../../lib/videoFormat";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { refreshAssetUrl } from "../../state/assets";
import { usePreparedConnection } from "../../state/session";
import {
  acquireAudioSession,
  activateAudioSession,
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

function NativeVideoPreview(props: {
  readonly source: VideoPreviewSource;
  readonly onRequestClose: () => void;
}) {
  const { source } = props;
  const localAttachment = source.type === "local" ? source.attachment : null;
  const identifier = useId();
  const onRequestClose = useEffectEvent(props.onRequestClose);
  const environmentId =
    source.type === "media" && "environmentId" in source ? source.environmentId : null;
  const preparedConnection = usePreparedConnection(environmentId);
  const name = source.type === "media" ? source.name : source.attachment.name;
  // Mints a fresh URL for each presentation: AVKit retains the URL and offers no retry,
  // so a cached link that expired while the app was suspended would fail to play.
  const resolvePlaybackUrl = useEffectEvent(async (): Promise<string> => {
    if (source.type !== "media") throw new Error(m(msg("Could not load this video.")));
    if (!("resource" in source)) return source.uri;
    const url = await refreshAssetUrl(source.environmentId, source.resource).catch(() => null);
    const playbackUrl = mediaVideoPreviewUri(source, url);
    if (playbackUrl !== null) return playbackUrl;
    throw new Error(
      preparedConnection._tag === "None"
        ? m(msg("Reconnect to this environment and open the video again."))
        : m(msg("Could not load this video. Check the connection and try again.")),
    );
  });
  // AVKit reports no reason, so a failed WebM would otherwise read like a connection problem.
  const isUnsupportedFormat = useEffectEvent((uri: string, signal: AbortSignal) =>
    isMatroskaVideo({ uri, name }, fetch, signal),
  );
  const alertUnsupportedFormat = useEffectEvent(() => {
    const openUrl = source.type === "media" ? source.openUrl : undefined;
    Dialog.alert(
      m(msg("Could not open video")),
      m(msg("This video format can't be played on this device.")),
      openUrl
        ? [
            { text: m(msg("Cancel")), style: "cancel" },
            {
              text: m(msg("Open in Safari")),
              onPress: () => void tryOpenWebLink(openUrl, "pull-request"),
            },
          ]
        : undefined,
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
    let token: ReturnType<typeof acquireAudioSession> | null = null;
    const release = () => {
      if (token) void releaseAudioSession(token).catch(() => {});
      token = null;
    };
    const acquire = () => {
      const next = acquireAudioSession("playback", () => {
        release();
        void NativeControls.dismissVideo(identifier).catch(() => {});
      });
      if (!isAudioSessionOwner(next)) {
        void NativeControls.dismissVideo(identifier).catch(() => {});
        return null;
      }
      token = next;
      return next;
    };
    const subscription = NativeControls.addListener("videoPlaybackChange", (event) => {
      if (event.identifier !== identifier || controller.signal.aborted) return;
      if (event.isPlaying) {
        if (!token) acquire();
      } else release();
    });
    let ready = false;
    let playedUri: string | null = null;
    fullscreenVideoOpened();
    void (async () => {
      const file =
        localAttachment !== null
          ? await loadLocalAttachmentPreview(localAttachment, controller.signal)
          : null;
      if (localAttachment !== null && !file) return;
      const uri = file?.uri ?? (await resolvePlaybackUrl());
      if (controller.signal.aborted) {
        file?.dispose();
        return;
      }
      const current = acquire();
      if (
        !current ||
        !(await activateAudioSession(current, { nativePlayback: true })) ||
        controller.signal.aborted
      ) {
        release();
        file?.dispose();
        if (!controller.signal.aborted) onRequestClose();
        return;
      }
      ready = true;
      playedUri = uri;
      const presented = await settlePromise(() =>
        NativeControls.presentVideo(uri, name, source.sourceIdentifier ?? "", identifier),
      );
      // Native completion follows dismissal, so local playback keeps its file lease.
      file?.dispose();
      release();
      if (AsyncResult.isFailure(presented)) throw squashAtomCommandFailure(presented);
      if (!controller.signal.aborted) onRequestClose();
    })().catch(async (error: unknown) => {
      release();
      if (controller.signal.aborted) return;
      const unsupported =
        ready && playedUri !== null && (await isUnsupportedFormat(playedUri, controller.signal));
      if (controller.signal.aborted) return;
      if (unsupported) {
        alertUnsupportedFormat();
        onRequestClose();
        return;
      }
      // AVKit gives no retry, so re-mint now; the minted URL may already be unusable.
      if (ready) reauthorize();
      Dialog.alert(
        m(msg("Could not open video")),
        ready
          ? m(
              msg(
                "This video couldn't be loaded or played. Check the connection, or touch and hold the video to save or share the original.",
              ),
            )
          : error instanceof Error
            ? (errorDisplayMessage(error, m) ?? error.message)
            : m(msg("Could not load this video.")),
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
}) {
  usePreviewPresentation(
    props.source === null ? null : videoPreviewKey(props.source),
    props.onRequestClose,
  );
  if (!props.source) return null;
  return <NativeVideoPreview source={props.source} onRequestClose={props.onRequestClose} />;
}
