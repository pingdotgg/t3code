import * as Dialog from "../../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { useMessages, msg, useGT } from "gt-react-native";

import { useEffect, useRef } from "react";
import { AccessibilityInfo, Platform, ToastAndroid } from "react-native";

import {
  downloadAndShareAttachment,
  downloadAttachmentForPreview,
} from "../../lib/attachmentDownload";
import { mediaLibraryKind, saveToMediaLibrary } from "../../lib/saveToMediaLibrary";
import { refreshAssetUrl } from "../../state/assets";
import { fileChipShareSource, type FileChipTarget } from "./fileChipMenu";

export function useFileChipShare(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  sourceIdentifier: string,
  noise: boolean,
  onSavedToPhotos?: () => void,
) {
  const m = useMessages();
  const gt = useGT();
  const requestRef = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the in-flight file share download when the component unmounts
  useEffect(() => () => requestRef.current?.abort(), []);

  return (target: FileChipTarget, mode: "share" | "save-to-library" = "share") => {
    const source = fileChipShareSource(target, threadId, noise);
    if (!source || requestRef.current) return;
    const libraryKind = mode === "save-to-library" ? mediaLibraryKind(source.mimeType) : null;
    if (mode === "save-to-library" && libraryKind === null) return;
    const request = new AbortController();
    requestRef.current = request;
    let releaseFile: (() => void) | undefined;
    void (async () => {
      const url = await refreshAssetUrl(
        environmentId,
        source.resource,
        request.signal,
        (release) => {
          releaseFile = release;
        },
      );
      if (request.signal.aborted) return;
      if (url === null) throw new Error(gt`The file could not be loaded. Reconnect and try again.`);
      if (mode === "save-to-library") {
        const file = await downloadAttachmentForPreview({
          url,
          attachment: source,
          signal: request.signal,
        });
        if (!file) return;
        const saved = request.signal.aborted
          ? null
          : await settlePromise(() => saveToMediaLibrary(file.uri, source.mimeType, source.name));
        file.dispose();
        if (saved === null) return;
        if (AsyncResult.isFailure(saved)) throw squashAtomCommandFailure(saved);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
        if (Platform.OS === "android") {
          const folder = libraryKind === "video" ? "Movies/T3 Code" : "Pictures/T3 Code";
          ToastAndroid.show(gt`Saved to ${{ folder }}`, ToastAndroid.SHORT);
        } else if (Platform.OS === "ios") {
          if (onSavedToPhotos) onSavedToPhotos();
          else AccessibilityInfo.announceForAccessibility(m(msg("Saved to Photos")));
        }
        return;
      }
      await downloadAndShareAttachment({
        url,
        attachment: source,
        signal: request.signal,
        sourceIdentifier,
      });
    })()
      .catch((error: unknown) => {
        if (!request.signal.aborted) {
          Dialog.alert(
            mode === "save-to-library"
              ? libraryKind === "video"
                ? gt`Could not save video`
                : gt`Could not save image`
              : gt`Could not share file`,
            errorDisplayMessage(error, m) ?? gt`Try again.`,
          );
        }
      })
      .finally(() => {
        releaseFile?.();
        if (requestRef.current === request) {
          requestRef.current = null;
        }
      });
  };
}
