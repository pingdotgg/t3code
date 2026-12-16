import { useUiTranslation } from "../../lib/useUiTranslation";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { createContext, useContext, useId, useState, type ReactElement } from "react";
import { fetch } from "expo/fetch";
import { parse, SvgAst, type JsxAST } from "react-native-svg";
import { Pressable, StyleSheet, View, type ViewStyle } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useFilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { AppText as Text } from "../../components/ui/AppText";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { MediaActionsMenu } from "../../components/MediaActionsMenu";
import { PresentationSource } from "../../components/ui/NativePresentation";
import { useMediaActions } from "../../state/mediaActions";
import type { MediaActionsSource } from "../../lib/mediaActionsSource";
import { useImageAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import { WorkspaceMutationIdContext } from "./workspaceMutationIdContext";
import { ZoomableImagePressable } from "./ZoomableImagePressable";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { filePreviewSourceIdentifier } from "../../lib/filePreviewGallery";
import {
  decodeDataUriComponent,
  INLINE_SVG_DATA_URL,
  SVG_BASE64_MARKER,
} from "../../lib/svgDataUrl";
import {
  MARKDOWN_IMAGE_MAX_WIDTH,
  type MarkdownImageDisplaySize,
  resolveMarkdownImageDisplaySize,
  resolveSvgImageSize,
} from "./markdownImageSize";

/** Use known feed width immediately; later image measurement would move already-positioned rows. */
export const MarkdownImageAvailableWidthContext = createContext(0);

type ImageSize = { readonly width: number; readonly height: number };

class SvgLoadError extends Schema.TaggedError<SvgLoadError, { readonly brand: unique symbol }>()(
  "SvgLoadError",
  {
    cause: Schema.Defect(),
  },
) {}

async function readSvgXml(uri: string, signal: AbortSignal): Promise<string> {
  if (INLINE_SVG_DATA_URL.test(uri)) {
    const comma = uri.indexOf(",");
    const content = uri.slice(comma + 1);
    if (!SVG_BASE64_MARKER.test(uri.slice(0, comma))) return decodeDataUriComponent(content);
    const base64 = decodeURIComponent(content.split("#", 1)[0]!);
    return new TextDecoder().decode(
      Uint8Array.from(atob(base64), (character) => character.charCodeAt(0)),
    );
  }
  // expo/fetch, not the runtime HttpClient: it is the one that reads file:// URIs.
  const response = await fetch(uri, { signal });
  if (!response.ok && !(response.status === 0 && uri.startsWith("file://")))
    throw new Error(`SVG request failed: ${response.status}`);
  return response.text();
}

type SvgDocument = { readonly ast: JsxAST; readonly size: ImageSize | null };

// Feed rows unmount as they scroll away. Only parsed documents outlive their
// readers (for the row that scrolls back); a failed load is dropped with its last
// reader so the next mount fetches again.
const parsedSvgDocumentAtom = Atom.family((_uri: string) =>
  Atom.make<SvgDocument | null>(null).pipe(
    Atom.setIdleTTL(60_000),
    Atom.withLabel("mobile:thread-markdown-svg-parsed"),
  ),
);

const svgDocumentAtom = Atom.family((uri: string) =>
  Atom.make((get) => {
    const parsed = parsedSvgDocumentAtom(uri);
    const cached = get(parsed);
    if (cached !== null) return Effect.succeed(cached);
    return Effect.tryPromise({
      try: async (signal): Promise<SvgDocument> => {
        const xml = await readSvgXml(uri, signal);
        signal.throwIfAborted();
        const ast = parse(xml);
        if (!ast) throw new Error("SVG has no root element");
        return { ast, size: resolveSvgImageSize(ast.props) };
      },
      catch: (cause) => new SvgLoadError({ cause }),
    }).pipe(Effect.tap((document) => Effect.sync(() => get.set(parsed, document))));
  }).pipe(Atom.withLabel("mobile:thread-markdown-svg")),
);

const noSvgDocumentAtom = Atom.make(AsyncResult.initial<SvgDocument, SvgLoadError>());

export function ThreadMarkdownImageView(props: {
  readonly uri: string | null;
  readonly sourceKey: string;
  /** Where the viewer closes after a swipe to this image's gallery page, which has no tapped copy. */
  readonly galleryIdentifier?: string;
  readonly cacheKey?: string | undefined;
  readonly unavailable: boolean;
  readonly unavailableDetail?: string | undefined;
  readonly alt: string | null;
  readonly knownSize?: { readonly width: number; readonly height: number } | undefined;
  readonly format?: "svg";
  readonly actionsSource?: MediaActionsSource;
  readonly refreshUri?: (() => Promise<string | null>) | undefined;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const t = useUiTranslation();

  const gt = useGT();
  const withGallery = useFilePreviewGallery();
  const sourceIdentifier = useId();
  const mediaActions = useMediaActions(props.actionsSource);
  const contextWidth = useContext(MarkdownImageAvailableWidthContext);
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const availableWidth =
    measuredWidth > 0 && contextWidth > 0
      ? Math.min(contextWidth, measuredWidth)
      : contextWidth || measuredWidth;
  const [request, setRequest] = useState({
    inputUri: props.uri,
    uri: props.uri,
    attempt: 0,
    failed: false,
    refreshing: false,
  });
  if (request.inputUri !== props.uri) {
    setRequest({
      inputUri: props.uri,
      uri: props.uri,
      attempt: 0,
      failed: false,
      refreshing: false,
    });
  }
  const { uri } = request;
  const svgAtom = props.format === "svg" && uri !== null ? svgDocumentAtom(uri) : noSvgDocumentAtom;
  const svg = useAtomValue(svgAtom);
  const refreshSvg = useAtomRefresh(svgAtom);
  const svgDocument = AsyncResult.isSuccess(svg) ? svg.value : null;
  // Keyed by source so a new source drops the previous image's decoded dimensions.
  const [decoded, setDecoded] = useState<{ sourceKey: string; size: ImageSize } | null>(null);
  const decodedSize =
    svgDocument?.size ?? (decoded?.sourceKey === props.sourceKey ? decoded.size : null);
  const sourceSize = decodedSize ?? props.knownSize ?? null;
  const displaySize: MarkdownImageDisplaySize | null =
    sourceSize === null || availableWidth <= 0
      ? null
      : resolveMarkdownImageDisplaySize({
          sourceWidth: sourceSize.width,
          sourceHeight: sourceSize.height,
          availableWidth,
        });
  const svgFailed = AsyncResult.isFailure(svg) && !svg.waiting;
  const failed = !request.refreshing && (props.unavailable || request.failed || svgFailed);
  const canRetry =
    failed && (props.refreshUri !== undefined || (!props.unavailable && uri !== null));
  const retry = async () => {
    const refreshing = { ...request, refreshing: true };
    setRequest(refreshing);
    const nextUri = props.refreshUri ? await props.refreshUri().catch(() => null) : uri;
    if (props.format === "svg" && nextUri === uri) refreshSvg();
    setRequest((current) =>
      current === refreshing
        ? { ...current, uri: nextUri ?? uri, attempt: 0, failed: !nextUri, refreshing: false }
        : current,
    );
  };
  const placeholderWidth: ViewStyle["width"] =
    availableWidth > 0 ? Math.min(availableWidth, MARKDOWN_IMAGE_MAX_WIDTH) : "100%";
  const frameStyle: ViewStyle = displaySize ?? { width: placeholderWidth, aspectRatio: 16 / 9 };

  return (
    <View
      onLayout={(event) => setMeasuredWidth(event.nativeEvent.layout.width)}
      style={{ alignSelf: "stretch", gap: 6 }}
    >
      {uri === null || failed || request.refreshing ? (
        <MediaActionsMenu media={mediaActions}>
          <Pressable
            accessibilityRole={canRetry ? "button" : "imagebutton"}
            accessibilityLabel={canRetry ? t("Retry") : (props.alt ?? t("Markdown image"))}
            accessibilityHint={
              mediaActions.actions.length > 0 ? t("Touch and hold for media actions") : undefined
            }
            onPress={canRetry ? retry : undefined}
            className="items-center justify-center rounded-[10px] bg-md-code-bg"
            style={frameStyle}
          >
            {failed ? (
              <Text className="px-3 text-center text-xs text-foreground-muted">
                {props.unavailableDetail
                  ? gt`Image unavailable. ${{ detail: props.unavailableDetail }}`
                  : gt`Image unavailable`}
              </Text>
            ) : (
              <AppActivityIndicator />
            )}
            {canRetry ? <Text className="text-xs text-foreground">{t("Retry")}</Text> : null}
          </Pressable>
        </MediaActionsMenu>
      ) : (
        <GalleryPresentationSource identifier={props.galleryIdentifier}>
          <PresentationSource identifier={sourceIdentifier} style={{ alignSelf: "flex-start" }}>
            <MediaActionsMenu media={mediaActions}>
              <ZoomableImagePressable
                key={props.sourceKey}
                accessibilityRole="imagebutton"
                accessibilityLabel={props.alt ?? t("Markdown image")}
                accessibilityHint={
                  mediaActions.actions.length > 0
                    ? t("Touch and hold for media actions")
                    : undefined
                }
                onPress={() =>
                  props.onPressPreview(
                    withGallery({
                      kind: "image",
                      uri,
                      name: props.actionsSource?.name ?? props.alt ?? gt`Image`,
                      sourceIdentifier,
                      actionsSource: props.actionsSource,
                    }),
                  )
                }
                className="overflow-hidden rounded-[10px] bg-md-code-bg"
                style={{ alignSelf: "flex-start", ...frameStyle }}
              >
                {props.format === "svg" ? (
                  <ThreadMarkdownSvg ast={svgDocument?.ast ?? null} />
                ) : (
                  <ThreadMarkdownImageRequest
                    key={request.attempt}
                    uri={uri}
                    cacheKey={uri === props.uri ? props.cacheKey : undefined}
                    onLoad={(size) =>
                      // Only the first decode counts: later loads report the bitmap
                      // downsampled for the current frame (969 vs 970 wide), so keeping
                      // them resizes the frame, which reloads the image, and so on.
                      setDecoded((current) =>
                        current?.sourceKey === props.sourceKey
                          ? current
                          : { sourceKey: props.sourceKey, size },
                      )
                    }
                    onError={() =>
                      setRequest((current) => {
                        if (current !== request) return current;
                        return request.attempt === 0 && /^https?:\/\//i.test(uri)
                          ? { ...request, attempt: 1 }
                          : { ...request, failed: true };
                      })
                    }
                  />
                )}
              </ZoomableImagePressable>
            </MediaActionsMenu>
          </PresentationSource>
        </GalleryPresentationSource>
      )}
      {props.alt ? (
        <Text selectable className="text-xs text-foreground-muted">
          {props.alt}
        </Text>
      ) : null}
    </View>
  );
}

// The tapped copy opens and closes through its own identifier, so a repeated image stays apart;
// only gallery pages without a tapped copy resolve this shared one, to whichever copy is visible.
function GalleryPresentationSource(props: {
  readonly identifier: string | undefined;
  readonly children: ReactElement;
}) {
  return props.identifier === undefined ? (
    props.children
  ) : (
    <PresentationSource identifier={props.identifier} style={{ alignSelf: "flex-start" }}>
      {props.children}
    </PresentationSource>
  );
}

function ThreadMarkdownImageRequest(props: {
  readonly uri: string;
  readonly cacheKey: string | undefined;
  readonly onLoad: (sourceSize: ImageSize) => void;
  readonly onError: () => void;
}) {
  const [loaded, setLoaded] = useState(false);

  return (
    <>
      <Image
        source={{ uri: props.uri, cacheKey: props.cacheKey }}
        contentFit="contain"
        cachePolicy="memory-disk"
        accessible={false}
        onLoad={(event) => {
          setLoaded(true);
          props.onLoad(event.source);
        }}
        onError={props.onError}
        style={{ width: "100%", height: "100%", opacity: loaded ? 1 : 0 }}
      />
      {loaded ? null : <ThreadMarkdownImageLoading />}
    </>
  );
}

function ThreadMarkdownImageLoading() {
  const t = useUiTranslation();

  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }]}
    >
      <Text className="text-xs text-foreground-muted">{t("Loading image…")}</Text>
    </View>
  );
}

function ThreadMarkdownSvg(props: { readonly ast: JsxAST | null }) {
  return props.ast === null ? (
    <ThreadMarkdownImageLoading />
  ) : (
    <SvgAst ast={props.ast} override={{ width: "100%", height: "100%", accessible: false }} />
  );
}

export function ThreadMarkdownImage(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: Extract<
    AssetResource,
    { readonly _tag: "attachment" | "media-file" | "draft-workspace-file" | "tool-output-image" }
  >;
  readonly alt: string | null;
  /** The size its message recorded, used until the asset URL brings the file's own. */
  readonly storedSize?: { readonly width: number; readonly height: number } | undefined;
  readonly srcFragment?: string;
  readonly actionsSource?: MediaActionsSource;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const gt = useGT();
  const withGallery = useFilePreviewGallery();
  const workspaceMutationId = useContext(WorkspaceMutationIdContext);
  const assetUrl = useImageAssetUrlState(
    props.environmentId,
    props.resource,
    props.resource._tag === "media-file" ? workspaceMutationId : undefined,
  );
  const refreshAssetUrl = useRefreshAssetUrl(props.environmentId, props.resource);
  const resourceKey =
    props.resource._tag === "attachment"
      ? `attachment:${props.resource.attachmentId}`
      : props.resource._tag === "tool-output-image"
        ? `tool-output:${props.resource.itemId}:${props.resource.index}`
        : `workspace:${props.resource.path}`;
  // The view keeps the first decoded size per key, so a file edited in place needs a
  // new key; a re-signed URL for the same revision must not get one.
  const sourceKey =
    assetUrl._tag === "Success" && assetUrl.fileRevision !== undefined
      ? `${resourceKey}@${assetUrl.fileRevision}`
      : resourceKey;

  return (
    <ThreadMarkdownImageView
      uri={assetUrl._tag === "Success" ? assetUrl.url + (props.srcFragment ?? "") : null}
      refreshUri={
        assetUrl._tag === "Success" || (assetUrl._tag === "Failure" && assetUrl.reason === "failed")
          ? async () => {
              const url = await refreshAssetUrl();
              return url === null ? null : url + (props.srcFragment ?? "");
            }
          : undefined
      }
      cacheKey={
        assetUrl._tag === "Success"
          ? assetImageCacheKey(props.environmentId, props.resource, assetUrl.fileRevision)
          : undefined
      }
      sourceKey={sourceKey}
      galleryIdentifier={filePreviewSourceIdentifier({
        kind: "image",
        environmentId: props.environmentId,
        resource: props.resource,
      })}
      unavailable={assetUrl._tag === "Failure"}
      unavailableDetail={
        assetUrl._tag === "Failure" && assetUrl.reason === "missing-file-access"
          ? gt`This connection cannot read host files. Pair again with a new link to view it.`
          : undefined
      }
      knownSize={
        (assetUrl._tag === "Success" ? assetUrl.imageDimensions : undefined) ?? props.storedSize
      }
      format={
        (props.resource._tag === "media-file" || props.resource._tag === "draft-workspace-file") &&
        /\.svg$/i.test(props.resource.path)
          ? "svg"
          : undefined
      }
      alt={props.alt}
      actionsSource={props.actionsSource}
      onPressPreview={(source) => {
        const { uri: _uri, ...rest } = source as FilePreviewSource & { uri?: string };
        props.onPressPreview(
          withGallery({
            ...rest,
            gallery: undefined,
            environmentId: props.environmentId,
            resource: props.resource,
            ...(props.srcFragment === undefined ? {} : { srcFragment: props.srcFragment }),
          }),
        );
      }}
    />
  );
}

export function ThreadMarkdownImageUnavailable(props: { readonly alt: string | null }) {
  return (
    <ThreadMarkdownImageView
      uri={null}
      sourceKey="unavailable"
      unavailable
      alt={props.alt}
      onPressPreview={() => undefined}
    />
  );
}
