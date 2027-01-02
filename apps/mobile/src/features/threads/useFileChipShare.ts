import * as Dialog from "../../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Haptics from "expo-haptics";
import { useMessages, msg, useGT } from "gt-react-native";
import { useCallback, useRef } from "react";
import { useFocusEffect } from "@react-navigation/native";
import { AccessibilityInfo, Platform, ToastAndroid } from "react-native";

import {
  downloadAndShareAttachment,
  downloadAttachmentForPreview,
} from "../../lib/attachmentDownload";
import { mediaLibraryKind, saveToMediaLibrary } from "../../lib/saveToMediaLibrary";
import { assetEnvironment } from "../../state/assets";
import { usePreparedConnection } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { fileChipShareSource, type FileChipTarget } from "./fileChipMenu";

export function useFileChipShare(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
  sourceIdentifier: string,
  options?: {
    readonly draftCwd?: string | null;
    readonly filePath?: string | null;
    readonly failureTitle?: string;
    readonly onSavedToPhotos?: () => void;
  },
) {
  const m = useMessages();
  const gt = useGT();
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  const requestRef = useRef<{ scope: string; controller: AbortController } | null>(null);
  const scope = JSON.stringify([environmentId, threadId, options?.draftCwd, options?.filePath]);
  useFocusEffect(
    useCallback(
      () => () => {
        const request = requestRef.current;
        if (request?.scope === scope) {
          requestRef.current = null;
          request.controller.abort();
        }
      },
      [scope],
    ),
  );

  return (target: FileChipTarget, mode: "share" | "save-to-library" = "share"): Promise<void> => {
    const source = fileChipShareSource(target, threadId, options?.draftCwd ?? null);
    if (!source || requestRef.current || environmentId === null) return Promise.resolve();
    const libraryKind = mode === "save-to-library" ? mediaLibraryKind(source.mimeType) : null;
    if (mode === "save-to-library" && libraryKind === null) return Promise.resolve();
    const request = new AbortController();
    requestRef.current = { scope, controller: request };
    return (async () => {
      if (httpBaseUrl === null) throw new Error(gt`Reconnect to the environment and try again.`);
      const result = await createUrl(
        { environmentId, input: { resource: source.resource } },
        { signal: request.signal },
      );
      if (request.signal.aborted) return;
      const url =
        result._tag === "Success" ? resolveAssetUrl(httpBaseUrl, result.value.relativeUrl) : null;
      if (url === null) throw new Error(gt`The file could not be loaded. Reconnect and try again.`);
      if (mode === "save-to-library") {
        const file = await downloadAttachmentForPreview({
          url,
          attachment: source,
          signal: request.signal,
          background: libraryKind === "video",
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
          if (options?.onSavedToPhotos) options.onSavedToPhotos();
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
              : (options?.failureTitle ?? gt`Could not share file`),
            errorDisplayMessage(error, m) ?? gt`Try again.`,
          );
        }
      })
      .finally(() => {
        if (requestRef.current?.controller === request) {
          requestRef.current = null;
        }
      });
  };
}
