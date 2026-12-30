import { useGT } from "gt-react-native";
import { useId, useState } from "react";
import { Image, Pressable, View } from "react-native";

import { useBarOverlap, useUnadjustedBottomInset } from "../../components/ui/useBarInset";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import { drawableUri, useConvertedImageUris } from "../../lib/tiffPreviews";
import { EmptyState } from "../../components/ui/EmptyState";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { PresentationSource } from "../../components/ui/NativePresentation";
import { useMediaActions } from "../../state/mediaActions";
import { type MediaActionsSource } from "../../lib/mediaActionsSource";
import { MediaActionsMenu } from "../../components/MediaActionsMenu";

function ResolvedWorkspaceFileImagePreview(props: {
  readonly accessibilityLabel: string;
  readonly uri: string;
  readonly actionsSource?: MediaActionsSource;
}) {
  const gt = useGT();
  const barOverlap = useBarOverlap();
  const bottomInset = useUnadjustedBottomInset();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const sourceIdentifier = useId();
  const mediaActions = useMediaActions(props.actionsSource);
  // Null when Android cannot read the TIFF: the image view then reports the file's own failure.
  const drawUri = drawableUri(useConvertedImageUris([props.uri]), props.uri);
  const imageSource = { uri: drawUri ?? props.uri, cache: "force-cache" as const };

  return (
    <View
      className="relative flex-1 bg-subtle"
      style={{ marginTop: barOverlap, paddingBottom: bottomInset }}
    >
      <MediaActionsMenu media={mediaActions} style={{ flex: 1 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open full-screen preview of ${{ name: props.accessibilityLabel }}`}
          accessibilityHint={
            mediaActions.actions.length > 0 ? gt`Touch and hold for media actions` : undefined
          }
          disabled={loadError !== null}
          className="flex-1 p-4 active:bg-subtle-strong"
          onPress={() =>
            setPreview({
              kind: "image",
              uri: props.uri,
              name: props.accessibilityLabel,
              sourceIdentifier,
              actionsSource: props.actionsSource,
            })
          }
        >
          <PresentationSource identifier={sourceIdentifier} style={{ flex: 1 }}>
            <Image
              accessible={false}
              source={drawUri === undefined ? undefined : imageSource}
              className="h-full w-full"
              resizeMode="contain"
              onLoadStart={() => setLoadError(null)}
              onError={(event) => {
                setLoadError(event.nativeEvent.error || gt`The image could not be rendered.`);
              }}
            />
          </PresentationSource>
        </Pressable>
      </MediaActionsMenu>
      {loadError !== null ? (
        <View
          pointerEvents="none"
          className="absolute inset-0 items-center justify-center bg-card px-6"
        >
          <EmptyState title={gt`Image unavailable`} detail={loadError} />
        </View>
      ) : null}
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}

export function WorkspaceFileImagePreview(props: {
  readonly accessibilityLabel: string;
  readonly uri: string | null;
  readonly actionsSource?: MediaActionsSource;
}) {
  const gt = useGT();
  if (props.uri === null) {
    return <FilePreviewLoading message={gt`Preparing image preview...`} background="card" />;
  }

  return (
    <ResolvedWorkspaceFileImagePreview
      accessibilityLabel={props.accessibilityLabel}
      uri={props.uri}
      actionsSource={props.actionsSource}
    />
  );
}
