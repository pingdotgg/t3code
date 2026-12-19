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
  type EnvironmentId,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts";
import { normalizeNativeMarkdownUrl } from "../lib/markdownLinks";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform, ToastAndroid } from "react-native";

import { useRefreshAssetUrlSuccess } from "./assets";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";
import {
  downloadAndShareAttachment,
  downloadAttachmentForPreview,
  shareLocalAttachment,
} from "../lib/attachmentDownload";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { isAbsolutePath, resolveWorkspaceFilePath } from "../features/files/filePath";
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
  const resource = source && "resource" in source ? source.resource : null;
  const environmentId = source && "environmentId" in source ? source.environmentId : null;
  const refresh = useRefreshAssetUrlSuccess(environmentId, resource);
  // A file in the workspace is signed without the file revision that lets a finished download be
  // reused. Asking for it as a media file, or by its absolute path in a draft, returns one.
  const refreshWithRevision = useRefreshAssetUrlSuccess(
    environmentId,
    resource?._tag === "workspace-file"
      ? { _tag: "media-file", threadId: resource.threadId, path: resource.path }
      : resource?._tag === "draft-workspace-file" &&
          !resource.path.startsWith("~") &&
          !isAbsolutePath(resource.path)
        ? { ...resource, path: resolveWorkspaceFilePath(resource.cwd, resource.path) }
        : null,
  );
  const libraryKind = source ? mediaLibraryKind(source.mimeType) : null;
  const controller = useRef<AbortController | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [busy, setBusy] = useState<"share" | "save-to-library" | "attach-file" | null>(null);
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
            kind === "share"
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
    const minted = "uri" in source ? null : ((await refreshWithRevision()) ?? (await refresh()));
    const uri = "uri" in source ? normalizeNativeMarkdownUrl(source.uri) : (minted?.url ?? null);
    if (signal.aborted || !canReadHostMedia(hostEnvironmentId)) return null;
    if (uri === null) {
      throw new Error(m(msg("The file could not be loaded. Reconnect and try again.")));
    }
    return { uri, fileRevision: minted?.fileRevision };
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
      const host = await hostUri(source, signal);
      if (host === null) return;
      const { uri, fileRevision } = host;
      const input = {
        attachment: { name: source.name, mimeType: source.mimeType },
        signal,
        sourceIdentifier: source.sourceIdentifier,
      };
      if (/^(file|content):/i.test(uri)) await shareLocalAttachment({ ...input, uri });
      else await downloadAndShareAttachment({ ...input, url: uri, fileRevision });
    });

  const localMediaFile = async (
    source: MediaActionsSource,
    signal: AbortSignal,
    allowInlineImage = false,
  ) => {
    if ("attachment" in source) return loadLocalAttachmentPreview(source.attachment, signal);
    const host = await hostUri(source, signal);
    if (host === null) return null;
    const { uri, fileRevision } = host;
    if (/^(file|content):/i.test(uri)) return { uri, dispose: () => {} };
    return downloadAttachmentForPreview({
      url: uri,
      fileRevision,
      attachment: { name: source.name, mimeType: source.mimeType },
      signal,
      allowInlineImage,
    });
  };

  const saveToLibrary = () =>
    run("save-to-library", async (source, signal, mounted) => {
      if (savedTimer.current !== null) {
        clearTimeout(savedTimer.current);
        savedTimer.current = null;
      }
      setSaved(false);
      const file = await localMediaFile(source, signal);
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
        const folder = libraryKind === "video" ? "Movies/T3 Code" : "Pictures/T3 Code";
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
                        const file = await localMediaFile(source, signal, true);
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
                      path: relativePath.split("/"),
                    });
                  },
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
    sharing: busy === "share",
    saving: busy === "save-to-library",
    saved,
    share,
    saveToLibrary,
  };
}
