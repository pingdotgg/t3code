import { msg } from "gt-i18n";
import { useAtomValue } from "@effect/atom-react";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  decodeFilePreviewText,
  FILE_TEXT_PREVIEW_MAX_BYTES,
  filePreviewKind,
} from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { useRoute } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, View } from "react-nitro-renderer";

import { copyText } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useAssetUrl } from "../../state/assets.ts";
import { formatQueryError } from "../../state/forge.ts";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { ExternalFilePreview, FittedImage, urlMenuItems } from "./FilePreviews.tsx";
import { SourceView } from "./SourceView.tsx";

class AttachmentTextError extends Schema.TaggedError<AttachmentTextError>()("AttachmentTextError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

async function readAttachmentText(url: string, ranged: boolean, signal: AbortSignal) {
  const response = await fetch(url, {
    signal,
    ...(ranged ? { headers: { Range: `bytes=0-${FILE_TEXT_PREVIEW_MAX_BYTES}` } } : {}),
  });
  if (!response.ok)
    throw new Error(mNow(msg("The file could not be loaded. Reconnect and try again.")));
  return decodeFilePreviewText(new Uint8Array(await response.arrayBuffer()));
}

// The first megabyte of an attachment as text, read once per signed URL. Plain-object keys
// compare structurally, and the last reader leaving aborts the request.
const attachmentTextAtom = Atom.family((key: { readonly url: string; readonly ranged: boolean }) =>
  Atom.make(
    Effect.tryPromise({
      try: (signal) => readAttachmentText(key.url, key.ranged, signal),
      catch: (cause) =>
        new AttachmentTextError({
          message: cause instanceof Error ? cause.message : mNow(msg("Could not read this file.")),
          cause,
        }),
    }),
  ).pipe(Atom.withLabel("nitro:attachment-text")),
);

/**
 * apps/mobile's AttachmentFileScreen: a message's attached file as source or rendered Markdown, an
 * image full screen, or, for documents it cannot draw, Safari and the share sheet.
 */
export function ThreadAttachmentScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["ThreadAttachment"];
  const { attachment } = params;
  const url = useAssetUrl(params.environmentId, {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition: "inline",
  });
  const kind = filePreviewKind({ name: attachment.name, mimeType: attachment.mimeType });
  const textual = kind === "text" || kind === "markdown";
  const subtitle =
    attachment.sizeBytes > 0
      ? m(msg("Attachment · {size}", { size: formatAttachmentSize(attachment.sizeBytes) }))
      : m(msg("Attachment"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {textual ? (
        url === null ? (
          <>
            <NavigationBar title={{ text: attachment.name, subtitle }} />
            <ListMessage icon="ellipsis" title={m(msg("Loading file..."))} />
          </>
        ) : (
          <AttachmentText
            url={url}
            name={attachment.name}
            subtitle={subtitle}
            markdown={kind === "markdown"}
            ranged={attachment.sizeBytes > 0}
          />
        )
      ) : (
        <>
          <NavigationBar
            title={{ text: attachment.name, subtitle }}
            menu={{ title: m(msg("File actions")), items: urlMenuItems(url, m) }}
          />
          {kind === "image" ? (
            <FittedImage url={url} />
          ) : (
            <ExternalFilePreview
              url={url}
              icon="doc"
              title={m(msg("Preview not available here"))}
              detail={m(msg("Open it in Safari or share it to another app."))}
            />
          )}
        </>
      )}
    </View>
  );
}

function AttachmentText(props: {
  readonly url: string;
  readonly name: string;
  readonly subtitle: string;
  readonly markdown: boolean;
  readonly ranged: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const [rendered, setRendered] = useState(true);
  const [wordWrap, setWordWrap] = useState(false);
  const result = useAtomValue(attachmentTextAtom({ url: props.url, ranged: props.ranged }));
  const content = AsyncResult.getOrElse(result, () => null);
  const showsSource = !props.markdown || !rendered;
  const menu: MenuItem[] = [
    ...(props.markdown
      ? [
          {
            id: "preview",
            title: m(msg("Preview", { $context: "file view mode" })),
            icon: "eye",
            selected: rendered,
            onPress: () => setRendered(true),
          },
          {
            id: "source",
            title: m(msg("Source", { $context: "file view mode, raw source text" })),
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
          <ExternalFilePreview
            url={props.url}
            icon="exclamationmark.triangle"
            title={m(msg("Couldn't show this file"))}
            detail={formatQueryError(result.cause)}
          />
        ) : (
          <ListMessage icon="ellipsis" title={m(msg("Loading file..."))} />
        )
      ) : props.markdown && rendered ? (
        <ScrollView>
          <ScrollViewContent
            layout={{
              paddingTop: 12,
              paddingBottom: 32,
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
