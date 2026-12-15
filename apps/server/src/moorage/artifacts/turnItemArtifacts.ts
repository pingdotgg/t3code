import type { ChatAttachment, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import {
  classifyMarkdownImageSource,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  inlineCodeFilePathCandidate,
  resolveMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";
import { isNetworkPath } from "@t3tools/shared/path";
import {
  htmlRenderFromToolItem,
  previewRecordingIdFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

import { parseAttachmentFileExtension } from "../../attachmentStore.ts";
import { artifactKindOfFile, cutTitle } from "./artifactKind.ts";
import { SITE_ENTRY } from "./artifactSite.ts";
import { type ArtifactSource, attachmentKey, screenshotKey } from "./ArtifactSource.ts";

type MadeFile = Pick<
  ArtifactSource,
  "key" | "file" | "kind" | "title" | "fileName" | "mimeType" | "madeBy" | "facts"
>;

/** T3 Code's own folders: a reply that shows a file in one of them shows something known. */
export interface KnownFolders {
  readonly attachmentsDir: string;
  readonly browserArtifactsDir: string;
}

function ofAttachment(
  attachment: ChatAttachment,
  madeBy: ArtifactSource["madeBy"],
): Array<MadeFile> {
  const { id, name, mimeType, type } = attachment;
  // A newer client's kind of attachment, whose file this server can't find.
  if (type !== "image" && type !== "file") return [];
  const snap =
    "source" in attachment &&
    attachment.source !== undefined &&
    "kind" in attachment.source &&
    attachment.source.kind === "snap-shot"
      ? attachment.source
      : undefined;
  return [
    {
      key: attachmentKey(id),
      file: { type: "attachment", attachmentId: id },
      kind: snap ? "snap" : artifactKindOfFile({ name, mimeType }),
      title: cutTitle(name, "File"),
      fileName: name,
      mimeType,
      madeBy,
      ...(snap && {
        facts: [
          ["Taken from", snap.appName],
          ...(snap.windowTitle ? [["Window", snap.windowTitle] as const] : []),
        ],
      }),
    },
  ];
}

/** Null when the text shows no picture, so a caller need not look up the thread's folder. */
export function pictureText(item: OrchestrationV2TurnItem): string | null {
  const text =
    item.type === "assistant_message" && !item.streaming
      ? item.text
      : item.type === "proposed_plan" && !item.streaming
        ? item.markdown
        : item.type === "dynamic_tool" && item.status === "completed"
          ? sentMessageFromToolItem(item)
          : undefined;
  return text !== undefined && (text.includes("![") || /<img/i.test(text)) ? text : null;
}

const fileNameOf = (path: string) => path.split(/[\\/]/).at(-1) ?? "";

/** An agent's finished reply that names an `index.html`, the way a website is pointed to. */
export function siteText(item: OrchestrationV2TurnItem): string | null {
  const text =
    item.type === "assistant_message" && !item.streaming
      ? item.text
      : item.type === "dynamic_tool" && item.status === "completed"
        ? sentMessageFromToolItem(item)
        : undefined;
  return text !== undefined && /index\.html?/i.test(text) ? text : null;
}

/**
 * The websites a reply links to: each link or file path to an `index.html` in the thread's
 * workspace names the folder it stands in. The folder is read, and checked, when it is kept.
 */
export function sitesInText(
  text: string,
  item: Pick<OrchestrationV2TurnItem, "id">,
  workspaceRoot: string,
): Array<MadeFile> {
  const named = [
    ...extractMarkdownLinkHrefs(text),
    ...extractInlineCodeSpans(text).flatMap((code) => inlineCodeFilePathCandidate(code) ?? []),
  ];
  const folders = new Set(
    named.flatMap((link) => {
      const path = resolveMarkdownFileLink(link, workspaceRoot)?.position.path;
      const fileName = path === undefined ? "" : fileNameOf(path);
      return path === undefined || !SITE_ENTRY.test(fileName) || isNetworkPath(path)
        ? []
        : [path.slice(0, -fileName.length - 1)];
    }),
  );
  return [...folders].map((folder) => ({
    key: `site:${item.id}:${folder}`,
    file: { type: "site", folder, workspaceRoot },
    kind: "website",
    title: cutTitle(fileNameOf(folder), "Website"),
    fileName: "index.html",
    mimeType: "text/html",
    madeBy: "agent",
  }));
}

/** The files of this computer that a reply shows. A picture from the web is only a link. */
export function picturesInText(
  text: string,
  item: Pick<OrchestrationV2TurnItem, "id">,
  workspaceRoot: string | null,
  folders: KnownFolders,
): Array<MadeFile> {
  return [...new Set(chatMarkdownImageSources(text))].flatMap((source): Array<MadeFile> => {
    const found = classifyMarkdownImageSource(source, workspaceRoot);
    if (found._tag !== "WorkspaceFile") return [];
    const { path } = found;
    const fileName = fileNameOf(path);
    const mimeType = hostPreviewMimeTypeFromExtension(/\.[^.]+$/.exec(fileName)?.[0] ?? "");
    // Opening a path on another machine would sign in to it.
    if (mimeType === null || isNetworkPath(path)) return [];
    const shown = {
      title: cutTitle(fileName, "Picture"),
      fileName: cutTitle(fileName, "picture"),
      mimeType,
      madeBy: "agent" as const,
      kind: artifactKindOfFile({ name: fileName, mimeType }),
    };
    if (shown.kind !== "picture" && shown.kind !== "video") return [];
    const folder = path.slice(0, -fileName.length - 1);
    if (folder === folders.browserArtifactsDir) {
      return [{ ...shown, key: screenshotKey(fileName), file: { type: "screenshot", fileName } }];
    }
    if (folder === folders.attachmentsDir) {
      const attachmentId = fileName.replace(/\.[^.]+$/, "");
      return [
        { ...shown, key: attachmentKey(attachmentId), file: { type: "attachment", attachmentId } },
      ];
    }
    // A later reply can show the same path with another picture in it, so the key names this one.
    return [{ ...shown, key: `shown:${item.id}:${path}`, file: { type: "shown", path } }];
  });
}

/** The files T3 Code stored for this item: what people and agents attached, pages, recordings. */
export function filesOfTurnItem(item: OrchestrationV2TurnItem): Array<MadeFile> {
  switch (item.type) {
    case "user_message": {
      const madeBy = item.createdBy === "user" ? "person" : "other-agent";
      return item.attachments.flatMap((attachment) => ofAttachment(attachment, madeBy));
    }
    case "assistant_message":
      return (item.attachments ?? []).flatMap((attachment) => ofAttachment(attachment, "agent"));
    case "user_input_request":
      return Object.values(item.questionAnswer?.attachmentsByQuestionId ?? {})
        .flat()
        .flatMap((attachment) => ofAttachment(attachment, "person"));
    case "dynamic_tool": {
      if (item.status !== "completed") return [];
      const page = htmlRenderFromToolItem(item);
      if (page !== undefined) {
        return [
          {
            key: attachmentKey(page.attachmentId),
            file: { type: "attachment", attachmentId: page.attachmentId },
            kind: "page",
            title: cutTitle(page.title, "Page"),
            fileName: htmlRenderFileName(page.title),
            mimeType: "text/html",
            madeBy: "agent",
          },
        ];
      }
      const recordingId = previewRecordingIdFromToolItem(item);
      if (recordingId === undefined) return [];
      const extension = parseAttachmentFileExtension(recordingId) ?? "webm";
      return [
        {
          key: attachmentKey(recordingId),
          file: { type: "attachment", attachmentId: recordingId },
          kind: "video",
          title: "Browser recording",
          fileName: `browser-recording.${extension}`,
          mimeType: extension === "mp4" ? "video/mp4" : "video/webm",
          madeBy: "agent",
        },
      ];
    }
    default:
      return [];
  }
}

const madeAtOf = (item: OrchestrationV2TurnItem) =>
  DateTime.toEpochMillis(item.startedAt ?? item.completedAt ?? item.updatedAt);

/** Completes what was found in an item with who made it, where and when. */
export const sourceInItem =
  (item: OrchestrationV2TurnItem) =>
  (made: MadeFile): ArtifactSource => ({
    ...made,
    madeAt: madeAtOf(item),
    threadId: item.threadId,
    makerThreadId: item.type === "user_message" ? (item.senderThreadId ?? null) : null,
    runId: item.runId,
    messageId:
      item.type === "user_message" || item.type === "assistant_message" ? item.messageId : null,
  });
