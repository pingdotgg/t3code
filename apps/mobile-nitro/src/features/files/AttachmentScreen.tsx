import type { VideoPlayerView as NativeVideoPlayerView } from "app-t3uikit";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import {
  type DownloadProgress,
  withDownloadProgress,
} from "@t3tools/client-runtime/download-progress";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  downloadError,
  downloadWithRetry,
  filePreviewResponseSize,
  readFilePreviewResponse,
} from "@t3tools/client-runtime/file-preview";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import {
  decodeFilePreviewText,
  FILE_TEXT_PREVIEW_MAX_BYTES,
  isFilePreviewDecodeError,
} from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, View } from "nitro-ui-renderer";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText, randomUUID, t3Platform } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useShownAssetUrl } from "../../state/assets.ts";
import { threadPendingMessageAtom } from "../../state/threadOutbox.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { formatQueryError } from "../../state/forge.ts";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { attachmentViewer } from "./attachmentViewer.ts";
import { AudioFilePreview } from "./AudioFilePreview.tsx";
import { DelimitedFilePreview } from "./DelimitedFilePreview.tsx";
import { EpubFilePreview } from "./EpubFilePreview.tsx";
import {
  ExternalFilePreview,
  FileDownloadStatus,
  FittedImage,
  SystemFilePreview,
  urlMenuItems,
} from "./FilePreviews.tsx";
import { HtmlFilePreview } from "./HtmlFilePreview.tsx";
import { PdfFilePreview } from "./PdfFilePreview.tsx";
import { SourceView } from "./SourceView.tsx";
import { SvgFilePreview } from "./SvgFilePreview.tsx";
import { VideoFilePreview } from "./VideoFilePreview.tsx";
import { ZipArchiveView } from "./ZipArchiveView.tsx";

class AttachmentTextError extends Schema.TaggedError<AttachmentTextError>()("AttachmentTextError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

const textProgress = Atom.family((_url: string) => Atom.make<DownloadProgress | null>(null));

async function readText(
  url: string,
  ranged: boolean,
  fresh: boolean,
  signal: AbortSignal,
  update: (received: number, total?: number) => void,
) {
  const response = await fetch(url, {
    signal,
    headers: {
      ...(ranged ? { Range: `bytes=0-${FILE_TEXT_PREVIEW_MAX_BYTES}` } : {}),
      ...(fresh ? { "Cache-Control": "no-cache" } : {}),
    },
  });
  if (response.body && typeof response.body.getReader === "function") {
    return readFilePreviewResponse(response, signal, filePreviewResponseSize(response), update);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  // Android keeps the start of a cut download, and can return only that part the next time.
  const size = Math.min(filePreviewResponseSize(response) ?? 0, FILE_TEXT_PREVIEW_MAX_BYTES + 1);
  if (!response.ok || bytes.byteLength < size)
    throw downloadError(
      response,
      new Error(mNow(msg("The file could not be loaded. Reconnect and try again."))),
    );
  return decodeFilePreviewText(bytes);
}

const attachmentTextAtom = Atom.family((key: { readonly url: string; readonly ranged: boolean }) =>
  Atom.make((get) =>
    Effect.tryPromise({
      // Not with a new address: that one changes `key.url`, which starts another read.
      try: (signal) => {
        const progress = textProgress(key.url);
        return withDownloadProgress(
          signal,
          (value) => get.set(progress, value),
          (update) =>
            downloadWithRetry(
              (_, isRetry) => readText(key.url, key.ranged, isRetry, signal, update),
              {
                signal,
              },
            ),
        );
      },
      catch: (cause) =>
        new AttachmentTextError({
          message: cause instanceof Error ? cause.message : mNow(msg("Could not read this file.")),
          cause,
        }),
    }),
  ).pipe(Atom.withLabel("nitro:attachment-text")),
);

/**
 * apps/mobile's AttachmentFileScreen: full rich in-app previews for attachments
 * (text/source, Markdown, CSV/TSV, SVG, pinch-zoomable images, PDF, Video, Audio, EPUB, HTML, ZIP).
 */
export function ThreadAttachmentScreen() {
  const params = useRoute().params as DetailRoutes["ThreadAttachment"];
  const { attachment, environmentId, threadId } = params;
  return "id" in attachment ? (
    <AttachmentContent environmentId={environmentId} attachment={attachment} />
  ) : (
    <PendingRecording environmentId={environmentId} threadId={threadId} attachment={attachment} />
  );
}

type AttachmentParams = DetailRoutes["ThreadAttachment"];

// The outbox removes local files on delivery, even when the viewer is still open.
function PendingRecording(
  props: AttachmentParams & {
    readonly attachment: Extract<AttachmentParams["attachment"], { recordingIndex: number }>;
  },
) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, threadId, attachment } = props;
  const threadRef = { environmentId, threadId };
  const pending = useAtomValue(threadPendingMessageAtom(scopedThreadKey(threadRef)));
  const deleted = useAtomValue(environmentThreadDetails.statusAtom(threadRef)) === "deleted";
  const error = useAtomValue(environmentThreadDetails.errorAtom(threadRef));
  const delivered = useAtomValue(
    environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef),
    (items) => {
      const item = items.find(
        ({ item }) => item.type === "user_message" && item.messageId === attachment.messageId,
      )?.item;
      return item?.type === "user_message" ? item.attachments : undefined;
    },
  );
  const files =
    delivered ?? (pending?.messageId === attachment.messageId ? pending.attachments : []);
  const file = files.filter((file) => voiceMessageDuration(file) !== null)[
    attachment.recordingIndex
  ];
  const [path] = useState(() => (file && "path" in file ? file.path : null));
  const [localUrl, setLocalUrl] = useState<string | null>();
  useEffect(() => {
    if (!path) return;
    let disposed = false;
    const copy = `composer-attachments/${randomUUID()}.${path.endsWith(".m4a") ? "m4a" : "wav"}`;
    const preview = t3Platform()
      .copyCacheFile(path, copy)
      .catch(() => null);
    void preview.then((url) => {
      if (!disposed) setLocalUrl(url);
    });
    return () => {
      disposed = true;
      void preview.then(() => t3Platform().removeCacheFiles(copy)).catch(() => undefined);
    };
  }, [path]);
  const [opened, setOpened] = useState<Extract<AttachmentParams["attachment"], { id: string }>>();
  if (!opened && file && "type" in file) setOpened(file);
  if (localUrl || (opened && (!path || localUrl === null))) {
    return (
      <AttachmentContent
        environmentId={environmentId}
        attachment={opened ?? attachment}
        localAudioUrl={localUrl}
      />
    );
  }
  const unavailable =
    (delivered !== undefined && !opened) ||
    (localUrl === null && pending && "commandId" in pending);
  const failure = deleted
    ? m(msg("This thread was deleted."))
    : (pending?.failure ??
      (error === null ? null : threadErrorText(error, m)) ??
      (unavailable ? m(msg("File unavailable")) : null));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Audio")) }} />
      <ListMessage
        icon={failure ? "exclamationmark.triangle" : "ellipsis"}
        title={failure ?? m(msg("Loading file..."))}
      />
    </View>
  );
}

export function AttachmentContent(props: {
  readonly environmentId: AttachmentParams["environmentId"];
  readonly attachment: AttachmentParams["attachment"];
  readonly localAudioUrl?: string | null | undefined;
}) {
  const [player, setPlayer] = useState<NativeVideoPlayerView | null>(null);
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { attachment } = props;
  const { state: asset } = useShownAssetUrl(
    props.environmentId,
    "id" in attachment
      ? {
          _tag: "attachment",
          attachmentId: attachment.id,
          fileName: attachment.name,
          mimeType: attachment.mimeType,
          disposition: "inline",
        }
      : null,
  );
  const url = asset._tag === "Success" ? asset.url : null;
  // The file cannot be had (refused, or never loaded and the environment is away): say so instead
  // of loading forever. A URL that already resolved stays a Success through a dropped connection,
  // so a viewer that is already open does not close.
  const unavailable = asset._tag === "Failure" && !props.localAudioUrl;
  const viewer = attachmentViewer(attachment);
  const textual = viewer === "text" || viewer === "markdown" || viewer === "svg";
  const subtitle =
    attachment.sizeBytes > 0
      ? m(msg`Attachment · ${{ size: formatAttachmentSize(attachment.sizeBytes, m, locale) }}`)
      : m(msg("Attachment"));

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {unavailable ? (
        <>
          <NavigationBar title={{ text: attachment.name, subtitle }} />
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg("File unavailable"))}
            detail={m(msg("Reconnect to this environment and try again."))}
          />
        </>
      ) : textual ? (
        url === null ? (
          <>
            <NavigationBar title={{ text: attachment.name, subtitle }} />
            <ListMessage icon="ellipsis" title={m(msg("Loading file..."))} />
          </>
        ) : (
          <AttachmentText
            url={url}
            name={attachment.name}
            mimeType={attachment.mimeType}
            subtitle={subtitle}
            kind={viewer}
            ranged={attachment.sizeBytes > 0}
          />
        )
      ) : (
        <>
          <NavigationBar
            title={{
              text: voiceMessageDuration(attachment) === null ? attachment.name : m(msg("Audio")),
              subtitle,
            }}
            menu={{
              title: m(msg("File actions")),
              items: urlMenuItems(
                url,
                m,
                {
                  name: attachment.name,
                  mimeType: attachment.mimeType,
                },
                player,
              ),
            }}
          />
          {viewer === "zip" ? (
            <ZipArchiveView name={attachment.name} url={url} sizeBytes={attachment.sizeBytes} />
          ) : viewer === "image" ? (
            <FittedImage url={url} />
          ) : viewer === "pdf" ? (
            <PdfFilePreview url={url} />
          ) : viewer === "video" ? (
            <VideoFilePreview
              playerRef={setPlayer}
              url={url}
              media={{ name: attachment.name, mimeType: attachment.mimeType }}
            />
          ) : viewer === "audio" ? (
            <AudioFilePreview url={props.localAudioUrl ?? url} />
          ) : viewer === "epub" ? (
            <EpubFilePreview url={url} name={attachment.name} />
          ) : viewer === "html" ? (
            <HtmlFilePreview url={url} />
          ) : (
            <SystemFilePreview url={url} name={attachment.name} />
          )}
        </>
      )}
    </View>
  );
}

function AttachmentText(props: {
  readonly url: string;
  readonly name: string;
  readonly mimeType: string;
  readonly subtitle: string;
  readonly kind: "text" | "markdown" | "svg";
  readonly ranged: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const markdownBottomPadding = useListBottomPadding(32);
  const [rendered, setRendered] = useState(true);
  const defaultWordWrap = useAtomValue(preferencesAtom, (p) => p.codeWordBreak);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const setWordWrap = (update: (current: boolean) => boolean) =>
    setWordWrapOverride((current) => update(current ?? defaultWordWrap));
  const [url, setUrl] = useState(props.url);
  const atom = attachmentTextAtom({ url, ranged: props.ranged });
  const result = useAtomValue(atom);
  const progress = useAtomValue(textProgress(url));
  const retry = useAtomRefresh(atom);
  const content = AsyncResult.getOrElse(result, () => null);
  const readError = Option.getOrNull(AsyncResult.error(result))?.cause;
  // A URL minted again, as after a reconnect, loads only a text that is not shown yet.
  if (url !== props.url && content === null && !isFilePreviewDecodeError(readError))
    setUrl(props.url);
  const delimiter = filePreviewDelimiter({ name: props.name, mimeType: props.mimeType });
  const table =
    content && delimiter
      ? parseDelimitedPreview(content.text, delimiter, { inputComplete: !content.truncated })
      : null;
  const hasRenderedView = props.kind === "markdown" || props.kind === "svg" || table !== null;
  const showsSource = !hasRenderedView || !rendered;

  const menu: MenuItem[] = [
    ...(hasRenderedView
      ? [
          {
            id: "preview",
            title: m(msg({ context: "file view mode" })`Preview`),
            icon: "eye",
            selected: rendered,
            onPress: () => setRendered(true),
          },
          {
            id: "source",
            title: m(msg({ context: "file view mode, raw source text" })`Source`),
            icon: "doc.text",
            selected: !rendered,
            onPress: () => setRendered(false),
          },
        ]
      : []),
    ...(showsSource
      ? [
          {
            id: "word-wrap",
            title: wordWrap ? m(msg("Disable word wrap")) : m(msg("Enable word wrap")),
            icon: "text.alignleft",
            onPress: () => setWordWrap((wrap) => !wrap),
          },
        ]
      : []),
    ...(content === null
      ? []
      : [
          {
            id: "copy",
            title: content.truncated ? m(msg("Copy preview")) : m(msg("Copy contents")),
            icon: "doc.on.doc",
            onPress: () => copyText(content.text),
          },
        ]),
    ...urlMenuItems(props.url, m),
  ];

  return (
    <View
      layout={{ flex: 1 }}
      style={{ background: showsSource && content !== null ? theme.codeBackground : theme.screen }}
    >
      <NavigationBar
        title={{ text: props.name, subtitle: props.subtitle }}
        menu={{ title: m(msg("File actions")), items: menu }}
      />
      {content === null ? (
        result._tag === "Failure" ? (
          isFilePreviewDecodeError(readError) ? (
            <SystemFilePreview url={props.url} name={props.name} />
          ) : (
            <ExternalFilePreview
              url={props.url}
              icon="exclamationmark.triangle"
              title={m(msg("Couldn't show this file"))}
              detail={formatQueryError(result.cause, m)}
              onRetry={retry}
            />
          )
        ) : progress ? (
          <FileDownloadStatus progress={progress} />
        ) : (
          <ListMessage icon="ellipsis" title={m(msg("Loading file..."))} />
        )
      ) : props.kind === "svg" && rendered ? (
        <SvgFilePreview svg={content.text} />
      ) : table !== null && rendered ? (
        <DelimitedFilePreview table={table} />
      ) : props.kind === "markdown" && rendered ? (
        <ScrollView>
          <ScrollViewContent
            layout={{
              paddingTop: 12,
              paddingBottom: markdownBottomPadding,
              paddingLeft: insets.left + 16,
              paddingRight: insets.right + 16,
            }}
          >
            <Markdown text={content.text} />
          </ScrollViewContent>
        </ScrollView>
      ) : (
        <SourceView
          path={props.name}
          contents={content.text}
          wordWrap={wordWrap}
          {...(content.truncated
            ? { notice: m(msg("Preview limited to the first 1 MB of this file.")) }
            : {})}
        />
      )}
    </View>
  );
}
