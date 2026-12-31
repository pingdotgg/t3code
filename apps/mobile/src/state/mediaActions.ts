import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "../components/ui/Dialog";
import type { AttachPreviewFile, MediaActionsSource } from "../lib/mediaActionsSource";
import { useNavigation } from "@react-navigation/native";
import { useMessages, msg, useGT } from "gt-react-native";

import {
  formatFilePathForClipboard,
  type MediaActionId,
} from "@t3tools/client-runtime/media-actions";
import {
  AuthFilesystemReadScope,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { normalizeNativeMarkdownUrl } from "../lib/markdownLinks";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { VideoPlayer } from "expo-video";
import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform, ToastAndroid } from "react-native";

import { useRefreshAssetUrl } from "./assets";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";
import {
  downloadAndShareAttachment,
  downloadAttachmentForPreview,
  shareLocalAttachment,
} from "../lib/attachmentDownload";
import { copyVideoFrame } from "../lib/copyVideoFrame";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { loadLocalAttachmentPreview } from "../lib/localAttachmentPreview";
import { mediaLibraryKind, saveToMediaLibrary } from "../lib/saveToMediaLibrary";

type MediaMenuActionId = MediaActionId | "add-to-chat";

const SAVED_CONFIRMATION_MS = 2_000;

function allowsHostMedia(session: SessionGrantInput | null) {
  return session === null || sessionGrantsScope(session, AuthFilesystemReadScope);
}

function canReadHostMedia(environmentId: EnvironmentId | null): boolean {
  if (environmentId === null) return true;
  const result = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  return result._tag !== "Failure" && allowsHostMedia(AsyncResult.getOrElse(result, () => null));
}

export function useMediaActions(
  source: MediaActionsSource | undefined,
  onOpenFile?: () => void,
  options?: {
    /** Lets a started save finish after the viewer closes; only its result UI stops with unmount. */
    readonly keepSavingAfterClose?: boolean;
    readonly onAttachFile?: AttachPreviewFile | undefined;
  },
) {
  const m = useMessages();
  const navigation = useNavigation();
  const gt = useGT();
  const hostEnvironmentId =
    source &&
    "resource" in source &&
    (source.resource._tag === "workspace-file" || source.resource._tag === "media-file")
      ? source.environmentId
      : null;
  const fileSession = useEnvironmentQuery(
    hostEnvironmentId === null ? null : environmentSession.sessionStateAtom(hostEnvironmentId),
  );
  const canReadMedia =
    hostEnvironmentId === null ||
    (fileSession.error === null && fileSession.data !== null && allowsHostMedia(fileSession.data));
  const refresh = useRefreshAssetUrl(
    source && "environmentId" in source ? source.environmentId : null,
    source && "resource" in source ? source.resource : null,
  );
  const libraryKind = source ? mediaLibraryKind(source.mimeType) : null;
  const controller = useRef<AbortController | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [videoPlayer, setVideoPlayer] = useState<VideoPlayer | null>(null);
  const [busy, setBusy] = useState<
    "share" | "save-to-library" | "attach-file" | "copy-video-frame" | null
  >(null);
  const [saved, setSaved] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels page-owned work and stops updating busy state on unmount
  useEffect(
    () => () => {
      controller.current?.abort();
      if (savedTimer.current !== null) clearTimeout(savedTimer.current);
    },
    [],
  );

  const run = (
    kind: NonNullable<typeof busy>,
    task: (source: MediaActionsSource, signal: AbortSignal, mounted: AbortSignal) => Promise<void>,
  ) => {
    if (!source || controller.current || !canReadHostMedia(hostEnvironmentId)) return;
    const request = new AbortController();
    controller.current = request;
    setBusy(kind);
    const signal =
      kind === "save-to-library" && options?.keepSavingAfterClose
        ? new AbortController().signal
        : request.signal;
    return task(source, signal, request.signal)
      .catch((error: unknown) => {
        if (!signal.aborted) {
          Dialog.alert(
            kind === "copy-video-frame"
              ? m(msg("Could not copy video frame"))
              : kind === "share"
                ? m(msg("Could not share file"))
                : kind === "attach-file"
                  ? /^(image|video)\//.test(source?.mimeType ?? "")
                    ? m(msg("Could not attach photo or video"))
                    : m(msg("Could not attach file"))
                  : libraryKind === "video"
                    ? m(msg("Could not save video"))
                    : m(msg("Could not save image")),
            errorDisplayMessage(error, m) ?? m(msg("Try again.")),
          );
        }
      })
      .finally(() => {
        if (controller.current === request) {
          controller.current = null;
          if (!request.signal.aborted) setBusy(null);
        }
      });
  };

  const hostUri = async (source: MediaActionsSource, signal: AbortSignal) => {
    const uri = "uri" in source ? normalizeNativeMarkdownUrl(source.uri) : await refresh();
    if (signal.aborted || !canReadHostMedia(hostEnvironmentId)) return null;
    if (uri === null) {
      throw new Error(m(msg("The file could not be loaded. Reconnect and try again.")));
    }
    return uri;
  };

  const share = () =>
    run("share", async (source, signal) => {
      if ("attachment" in source) {
        const preview = await loadLocalAttachmentPreview(source.attachment, signal);
        if (!preview) return;
        const shared = await settlePromise(() => preview.share(signal, source.sourceIdentifier));
        preview.dispose();
        if (AsyncResult.isFailure(shared)) throw squashAtomCommandFailure(shared);
        return;
      }
      const uri = await hostUri(source, signal);
      if (uri === null) return;
      const input = {
        attachment: { name: source.name, mimeType: source.mimeType },
        signal,
        sourceIdentifier: source.sourceIdentifier,
      };
      if (/^(file|content):/i.test(uri)) await shareLocalAttachment({ ...input, uri });
      else await downloadAndShareAttachment({ ...input, url: uri });
    });

  const localMediaFile = async (
    source: MediaActionsSource,
    signal: AbortSignal,
    options: { readonly allowInlineImage?: boolean; readonly background?: boolean } = {},
  ) => {
    if ("attachment" in source) return loadLocalAttachmentPreview(source.attachment, signal);
    const uri = await hostUri(source, signal);
    if (uri === null) return null;
    if (/^(file|content):/i.test(uri)) return { uri, dispose: () => {} };
    return downloadAttachmentForPreview({
      url: uri,
      attachment: { name: source.name, mimeType: source.mimeType },
      signal,
      ...options,
    });
  };

  const saveToLibrary = () =>
    run("save-to-library", async (source, signal, mounted) => {
      if (savedTimer.current !== null) {
        clearTimeout(savedTimer.current);
        savedTimer.current = null;
      }
      setSaved(false);
      const file = await localMediaFile(source, signal, { background: libraryKind === "video" });
      if (!file) return;
      const result = signal.aborted
        ? null
        : await settlePromise(() => saveToMediaLibrary(file.uri, source.mimeType, source.name));
      file.dispose();
      if (result === null) return;
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      if (!mounted.aborted) {
        setSaved(true);
        savedTimer.current = setTimeout(() => {
          savedTimer.current = null;
          setSaved(false);
        }, SAVED_CONFIRMATION_MS);
      }
      // The menu or viewer stays as it was, so Android says where the file went.
      if (Platform.OS === "android") {
        const folder = libraryKind === "video" ? "Movies/base-layer" : "Pictures/base-layer";
        ToastAndroid.show(gt`Saved to ${{ folder }}`, ToastAndroid.SHORT);
      } else if (Platform.OS === "ios") {
        AccessibilityInfo.announceForAccessibility(m(msg("Saved to Photos")));
      }
    });

  const reference = source?.reference;
  const onAttachFile = options?.onAttachFile;
  const relativePath = reference?.kind === "file" ? reference.relativePath : undefined;
  const threadId = source && "threadId" in source ? source.threadId : undefined;
  const actions: { id: MediaMenuActionId; title: string; run: () => void; disabled?: boolean }[] =
    source
      ? [
          ...(onAttachFile
            ? [
                {
                  id: "add-to-chat" as const,
                  title: gt`Add to chat`,
                  disabled: busy !== null || !canReadMedia,
                  run: () =>
                    run("attach-file", (source) =>
                      onAttachFile(async (signal) => {
                        const file = await localMediaFile(source, signal, {
                          allowInlineImage: true,
                        });
                        return file && { ...file, name: source.name, mimeType: source.mimeType };
                      }),
                    ),
                },
              ]
            : []),
          ...(reference?.kind === "file"
            ? [
                {
                  id: "copy-full-path" as const,
                  title: gt`Copy full path`,
                  run: () => copyTextWithHaptic(formatFilePathForClipboard(reference.path)),
                },
              ]
            : []),
          ...(relativePath && reference?.kind === "file"
            ? [
                {
                  id: "copy-relative-path" as const,
                  title: gt`Copy relative path`,
                  run: () =>
                    copyTextWithHaptic(formatFilePathForClipboard(relativePath, reference.path)),
                },
              ]
            : []),
          ...(reference?.kind === "url"
            ? [
                {
                  id: "copy-url" as const,
                  title: gt`Copy URL`,
                  run: () => copyTextWithHaptic(reference.url),
                },
              ]
            : []),
          ...(relativePath && "environmentId" in source && threadId !== undefined
            ? [
                {
                  id: "open-file" as const,
                  title: gt`Open in file viewer`,
                  disabled: !canReadMedia,
                  run: () => {
                    if (!canReadHostMedia(hostEnvironmentId)) return;
                    onOpenFile?.();
                    navigation.navigate("ThreadFile", {
                      environmentId: String(source.environmentId),
                      threadId: String(threadId),
                      path: projectPanelPath(relativePath).split("/"),
                    });
                  },
                },
              ]
            : []),
          ...(videoPlayer
            ? [
                {
                  id: "copy-video-frame" as const,
                  title: gt`Copy video frame`,
                  disabled: busy !== null || !canReadMedia,
                  run: () =>
                    run("copy-video-frame", (_, signal) => copyVideoFrame(videoPlayer, signal)),
                },
              ]
            : []),
          ...(libraryKind !== null
            ? [
                {
                  id: "save-to-library" as const,
                  title:
                    libraryKind === "video"
                      ? busy === "save-to-library"
                        ? gt`Saving video…`
                        : gt`Save video`
                      : busy === "save-to-library"
                        ? gt`Saving image…`
                        : gt`Save image`,
                  run: saveToLibrary,
                  disabled: busy !== null || !canReadMedia,
                },
              ]
            : []),
          {
            id: "save" as const,
            title:
              busy === "share"
                ? gt`Opening share sheet…`
                : libraryKind !== null
                  ? gt({ context: "verb, opens the system share sheet" })`Share`
                  : gt`Save or share`,
            run: share,
            disabled: busy !== null || !canReadMedia,
          },
        ]
      : [];
  return {
    title: reference?.kind === "file" ? reference.path : reference?.url,
    actions,
    setVideoPlayer,
    sharing: busy === "share",
    saving: busy === "save-to-library",
    saved,
    share,
    saveToLibrary,
  };
}
