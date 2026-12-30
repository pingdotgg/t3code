import { T, useGT } from "gt-react-native";

import { Button } from "./Button";
import * as Dialog from "./Dialog";
import { createContext, useContext, useEffect, useEffectEvent } from "react";
import { fetch } from "expo/fetch";
import { Modal, Pressable, View } from "react-native";
import ImageViewing from "react-native-image-viewing";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { FileResponseMismatchError, openAttachmentInViewer } from "../../lib/attachmentDownload";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { nativeSvgPreviewUri } from "../../lib/svgDataUrl";
import { useRefreshAssetUrl } from "../../state/assets";
import { useMediaActions } from "../../state/mediaActions";
import {
  handsOffToBrowser,
  type FilePreviewImages,
  type FilePreviewModalProps,
  type FilePreviewViewerProps,
  type ResolvedFilePreviewDocument,
} from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";
import { MediaPreviewHeader } from "../MediaPreviewHeader";

export type {
  FilePreviewItem,
  FilePreviewSource,
  ResolvedFilePreviewSource,
} from "./FilePreviewModal.types";
import { PdfPreview } from "../PdfPreview";
import { SheetHeader } from "./SheetHeader";
import { AppText as Text } from "./AppText";

function PdfDocumentPreview(props: {
  readonly source: ResolvedFilePreviewDocument;
  readonly onRequestClose: () => void;
  readonly onOpenError?: (error: unknown) => void;
  readonly onAttachFile?: FilePreviewViewerProps["onAttachFile"];
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const media = useMediaActions(props.source.actionsSource, props.onRequestClose, {
    onAttachFile: props.onAttachFile,
  });
  const remote =
    props.source.actionsSource && "resource" in props.source.actionsSource
      ? props.source.actionsSource
      : null;
  const refreshAssetUrl = useRefreshAssetUrl(
    remote?.environmentId ?? null,
    remote?.resource ?? null,
  );
  const save = media.actions.find((action) => action.id === "save");
  const addToChat = media.actions.find((action) => action.id === "add-to-chat");
  return (
    <Modal
      animationType="slide"
      onRequestClose={props.onRequestClose}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <View
        className="flex-1 bg-card"
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      >
        <SheetHeader
          presentation="inline"
          title={props.source.name ?? gt`PDF`}
          onClose={props.onRequestClose}
          actions={[
            ...(addToChat
              ? [
                  {
                    accessibilityLabel: addToChat.title,
                    icon: "plus.bubble" as const,
                    disabled: addToChat.disabled,
                    onPress: addToChat.run,
                  },
                ]
              : []),
            ...(save
              ? [
                  {
                    accessibilityLabel: gt`Save or share`,
                    icon: "square.and.arrow.up" as const,
                    disabled: save.disabled,
                    loading: media.sharing,
                    onPress: () => void save.run(),
                  },
                ]
              : []),
          ]}
        />
        <PdfPreview
          uri={props.source.uri}
          {...(remote
            ? {
                refreshUri: async () => {
                  const url = await refreshAssetUrl();
                  return url ? url + (props.source.srcFragment ?? "") : null;
                },
              }
            : {})}
          onNotPdf={
            props.source.webLink
              ? (error) => {
                  props.onOpenError?.(error);
                  props.onRequestClose();
                }
              : undefined
          }
        />
      </View>
    </Modal>
  );
}

function DocumentPreview(props: {
  readonly source: ResolvedFilePreviewDocument;
  readonly onRequestClose: () => void;
  readonly onOpenError?: (error: unknown) => void;
}) {
  const gt = useGT();
  const { uri, name } = props.source;
  const onRequestClose = useEffectEvent(props.onRequestClose);
  const onOpenError = useEffectEvent((error: unknown) => {
    if (props.onOpenError) props.onOpenError(error);
    else
      Dialog.alert(
        gt`Could not open document`,
        gt`A compatible viewer must be installed. Check your connection and try again.`,
      );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the attachment in an external viewer and aborts the open on cleanup
  useEffect(() => {
    const controller = new AbortController();
    const input = {
      uri,
      attachment: {
        name: name ?? "Document",
        mimeType:
          props.source.mimeType ??
          (props.source.kind === "pdf" ? "application/pdf" : "application/octet-stream"),
      },
      signal: controller.signal,
      webLink: props.source.webLink,
    };
    const opened = openAttachmentInViewer(input);
    void opened
      .catch((error: unknown) => {
        if (!controller.signal.aborted) onOpenError(error);
      })
      .finally(() => {
        if (!controller.signal.aborted) onRequestClose();
      });
    return () => controller.abort();
  }, [uri, name, props.source.mimeType, props.source.kind, props.source.webLink]);
  return (
    <Modal transparent animationType="fade" onRequestClose={props.onRequestClose}>
      <View className="flex-1 items-center justify-center bg-backdrop p-6">
        <View className="w-full max-w-sm gap-4 rounded-2xl bg-sheet-solid p-6">
          <Text className="font-t3-semibold text-foreground">
            <T>Opening document…</T>
          </Text>
          <Text className="text-foreground-muted" numberOfLines={2}>
            {name ?? gt`Document`}
          </Text>
          <View className="items-end">
            <Button label={gt`Cancel`} tone="text" onPress={props.onRequestClose} />
          </View>
        </View>
      </View>
    </Modal>
  );
}

type ImagePreviewProps = Pick<FilePreviewViewerProps, "onAttachFile" | "onOpenError"> & {
  readonly source: FilePreviewImages;
  readonly onRequestClose: () => void;
};

const ImagePreviewContext = createContext<ImagePreviewProps | null>(null);

/** A page whose image cannot be shown: its address may be a web page, or need the browser's login. */
function ImagePreviewFailure(page: { readonly imageIndex: number }) {
  const gt = useGT();
  const preview = useContext(ImagePreviewContext);
  const image = preview?.source.images[page.imageIndex];
  const originalUrl = image?.originalUrl;
  const uri = preview && handsOffToBrowser(preview.source) ? image?.uri : undefined;
  const handOff = useEffectEvent(() => {
    preview?.onOpenError?.(
      new FileResponseMismatchError({ message: "The link did not serve the file." }),
    );
    preview?.onRequestClose();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server whether a lone linked image that failed to load is a page or an HTTP error, which opens in the browser
  useEffect(() => {
    if (!uri) return;
    const controller = new AbortController();
    // Any answer means the server is reachable and what it serves is not an image.
    void fetch(uri, { signal: controller.signal }).then(
      () => {
        if (controller.signal.aborted) return;
        controller.abort();
        handOff();
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [uri]);
  if (!originalUrl) return null;
  return (
    <View className="flex-1 items-center justify-center gap-2 px-4">
      <Text className="text-center text-sm text-white/80">{gt`Image unavailable`}</Text>
      <Pressable
        accessibilityRole="link"
        onPress={() => void tryOpenWebLink(originalUrl, "file-preview")}
        className="min-h-11 justify-center px-4"
      >
        <Text className="text-sm text-white">{gt`Open original`}</Text>
      </Pressable>
    </View>
  );
}

// Keyed by page so swiping away clears the busy state and aborts pending share preparation.
function ImagePreviewHeader(header: { readonly imageIndex: number }) {
  return <ImagePreviewPageHeader key={header.imageIndex} imageIndex={header.imageIndex} />;
}

function ImagePreviewPageHeader(header: { readonly imageIndex: number }) {
  const props = useContext(ImagePreviewContext)!;
  const source = props.source.images[header.imageIndex];
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const mediaActions = useMediaActions(source?.actionsSource, props.onRequestClose, {
    keepSavingAfterClose: true,
    onAttachFile: props.onAttachFile,
  });
  return (
    <View className="bg-black/70" style={{ paddingTop: insets.top }}>
      <MediaPreviewHeader
        title={source?.name ?? gt`Image`}
        media={mediaActions}
        closeAccessibilityLabel={gt`Close image`}
        onClose={props.onRequestClose}
      />
    </View>
  );
}

// Images still resolving show the viewer's loading page, and remount by key once their URL arrives.
function imageViewingProps(source: FilePreviewImages) {
  return {
    images: source.images.map(({ uri }) => (uri ? { uri: nativeSvgPreviewUri(uri) } : {})),
    keyExtractor: (_: unknown, index: number) => source.images[index]?.uri ?? `pending:${index}`,
    // Stays fixed: react-native-image-viewing remounts the Modal and replays its fade when it changes.
    imageIndex: source.selectedIndex,
  };
}

function ImagePreview(props: ImagePreviewProps) {
  return (
    <ImagePreviewContext value={props}>
      <ImageViewing
        {...imageViewingProps(props.source)}
        visible
        presentationStyle="fullScreen"
        onRequestClose={props.onRequestClose}
        swipeToCloseEnabled={false}
        doubleTapToZoomEnabled
        HeaderComponent={ImagePreviewHeader}
        FailedComponent={ImagePreviewFailure}
      />
    </ImagePreviewContext>
  );
}

function AndroidFilePreview(props: FilePreviewViewerProps) {
  const { source } = props;
  if (source.kind === "pdf") return <PdfDocumentPreview {...props} source={source} />;
  if (source.kind !== "image") return <DocumentPreview {...props} source={source} />;
  const selected = source.images[source.selectedIndex]!;
  const images = source.images.filter((image) => !image.failed);
  const gallery = { ...source, images, selectedIndex: images.indexOf(selected) };
  if (selected.actionsSource)
    return (
      <ImagePreview
        source={gallery}
        onRequestClose={props.onRequestClose}
        onAttachFile={props.onAttachFile}
        onOpenError={props.onOpenError}
      />
    );
  return (
    <ImagePreviewContext
      value={{
        source: gallery,
        onRequestClose: props.onRequestClose,
        onOpenError: props.onOpenError,
      }}
    >
      <ImageViewing
        {...imageViewingProps(gallery)}
        visible
        onRequestClose={props.onRequestClose}
        swipeToCloseEnabled={false}
        doubleTapToZoomEnabled
        FailedComponent={ImagePreviewFailure}
      />
    </ImagePreviewContext>
  );
}

/** Shows images, PDFs and documents full screen. */
export function FilePreviewModal(props: FilePreviewModalProps) {
  return <FilePreviewSession {...props} progressiveGallery={false} Viewer={AndroidFilePreview} />;
}
