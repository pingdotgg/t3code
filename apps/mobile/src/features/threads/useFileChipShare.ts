import * as Dialog from "../../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { msg, useGT } from "gt-react-native";
import { m } from "../../i18n/messages";
import { useEffect, useRef } from "react";
import { AccessibilityInfo, Platform, ToastAndroid } from "react-native";

import {
  downloadAndShareAttachment,
  downloadAttachmentForPreview,
} from "../../lib/attachmentDownload";
import { mediaLibraryKind, saveToMediaLibrary } from "../../lib/saveToMediaLibrary";
import { assetEnvironment } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession, usePreparedConnection } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { fileChipShareSource, type FileChipTarget } from "./fileChipMenu";

export function useFileChipShare(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  sourceIdentifier: string,
  onSavedToPhotos?: () => void,
) {
  const gt = useGT();
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  const requestRef = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the in-flight file share download when the component unmounts
  useEffect(() => () => requestRef.current?.abort(), []);

  return (target: FileChipTarget, mode: "share" | "save-to-library" = "share") => {
    const source = fileChipShareSource(target, threadId);
    if (!source || requestRef.current) return;
    const libraryKind = mode === "save-to-library" ? mediaLibraryKind(source.mimeType) : null;
    if (mode === "save-to-library" && libraryKind === null) return;
    const request = new AbortController();
    requestRef.current = request;
    void (async () => {
      if (httpBaseUrl === null) throw new Error(gt`Reconnect to the environment and try again.`);
      const result = await createUrl(
        { environmentId, input: { resource: source.resource } },
        { signal: request.signal },
      );
      if (request.signal.aborted) return;
      // A route can change while the query runs; resolve against the connection now current.
      const current = appAtomRegistry.get(
        environmentSession.preparedConnectionValueAtom(environmentId),
      );
      const url =
        result._tag === "Success" && Option.isSome(current)
          ? resolveAssetUrl(current.value.httpBaseUrl, result.value.relativeUrl)
          : null;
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
        if (requestRef.current === request) {
          requestRef.current = null;
        }
      });
  };
}
