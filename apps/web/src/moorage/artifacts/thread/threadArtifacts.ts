/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import { turnItemOutputImages } from "@t3tools/client-runtime/work-log/item-detail";
import type {
  AssetResource,
  ChatAttachment,
  EnvironmentId,
  OrchestrationV2TurnItem,
  RunId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { htmlRenderFromToolItem, previewRecordingIdFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentProjects } from "~/state/projects";
import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";
import { formatRelativeTime } from "~/timestampFormat";
import { isImageAttachment } from "~/types";
import type { Artifact, Kind } from "../sample";
import { exampleArtifacts } from "./examples";

/** The stored file behind a real artifact. */
export interface ArtifactFile {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number | null;
  /** A page an agent drew, which runs its scripts in T3 Code's own frame. */
  readonly htmlRender?: boolean;
}

/** An artifact as a thread holds it. Only a real one has a `file`; its number is not one to show. */
export interface ThreadArtifact extends Artifact {
  readonly key: string;
  readonly runId: RunId | null;
  readonly createdAt?: string;
  /** The conversation already shows it, so the reply that made it does not show it again. */
  readonly drawn: boolean;
  readonly file?: ArtifactFile;
}

export const isPicture = (artifact: Artifact) =>
  artifact.kind === "picture" || artifact.kind === "snap";

const NONE: ReadonlyArray<ThreadArtifact> = [];
const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))/g;
const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;

function kindOf(file: { readonly name: string; readonly mimeType: string }): Kind {
  if (file.mimeType.startsWith("image/")) return "picture";
  const kind = filePreviewKind(file);
  if (kind === "image") return "picture";
  if (kind === "video" || kind === "audio") return "video";
  if (kind === "html") return "page";
  return /\.(?:csv|tsv|json|jsonl|xlsx?|parquet|db|sqlite)$/i.test(file.name) ? "data" : "document";
}

type Found = Pick<ThreadArtifact, "key" | "kind" | "title" | "drawn"> & {
  readonly file: Omit<ArtifactFile, "environmentId">;
};

function fromAttachment(attachment: ChatAttachment, drawn: boolean): Found {
  const { id, name, mimeType, sizeBytes } = attachment;
  const snap = isImageAttachment(attachment) && attachment.source?.kind === "snap-shot";
  return {
    key: `file:${id}`,
    kind: snap ? "snap" : kindOf({ name, mimeType }),
    title: name,
    drawn,
    file: {
      resource: { _tag: "attachment", attachmentId: id, fileName: name, mimeType },
      name,
      mimeType,
      sizeBytes,
    },
  };
}

function fromText(
  item: Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>,
  root: string,
) {
  if (item.streaming || !item.text.includes("![")) return [];
  return [...item.text.replace(CODE_BLOCK, "").matchAll(MARKDOWN_IMAGE)].flatMap(
    (match): Array<Found> => {
      const media = resolveMediaSource(match[1] ?? match[2] ?? "", {
        threadId: item.threadId,
        workspaceRoot: root,
      });
      // A picture from the web is a link, not something this thread holds.
      if (media?.access !== "environment") return [];
      return [
        {
          key: `path:${media.resource.path}`,
          kind: media.kind === "video" ? "video" : "picture",
          title: media.name,
          drawn: true,
          file: {
            resource: media.resource,
            name: media.name,
            mimeType: media.mimeType,
            sizeBytes: null,
          },
        },
      ];
    },
  );
}

function fromTool(item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>): Array<Found> {
  const page = htmlRenderFromToolItem(item);
  if (page) {
    return [
      {
        key: `file:${page.attachmentId}`,
        kind: "page",
        title: page.title,
        drawn: true,
        file: {
          resource: { _tag: "attachment", attachmentId: page.attachmentId },
          name: htmlRenderFileName(page.title),
          mimeType: "text/html",
          sizeBytes: null,
          htmlRender: true,
        },
      },
    ];
  }
  const recording = previewRecordingIdFromToolItem(item);
  if (recording) {
    return [
      {
        key: `file:${recording}`,
        kind: "video",
        title: "Browser recording",
        drawn: false,
        file: {
          resource: { _tag: "attachment", attachmentId: recording },
          name: "Browser recording.mp4",
          mimeType: "video/mp4",
          sizeBytes: null,
        },
      },
    ];
  }
  const browser = resolveT3McpToolId(item.toolName)?.startsWith("preview_") === true;
  return turnItemOutputImages(item).map((resource) => ({
    key: `tool:${resource.itemId}:${resource.index}`,
    kind: "picture",
    title: browser ? "Browser picture" : "Picture from a tool",
    drawn: false,
    file: {
      resource,
      name: `${browser ? "Browser picture" : "Picture from a tool"}.png`,
      mimeType: "image/png",
      sizeBytes: null,
    },
  }));
}

function find(item: OrchestrationV2TurnItem, root: string): Array<Found> {
  switch (item.type) {
    case "user_message":
      return item.attachments.map((attachment) => fromAttachment(attachment, true));
    case "assistant_message":
      return [
        // T3 Code does not draw the files of a reply, so they count as new.
        ...(item.attachments ?? []).map((attachment) => fromAttachment(attachment, false)),
        ...fromText(item, root),
      ];
    case "dynamic_tool":
      return fromTool(item);
    default:
      return [];
  }
}

// An item is replaced when it changes, so what was read from it stays right.
const readItems = new WeakMap<
  OrchestrationV2TurnItem,
  { readonly root: string; readonly artifacts: ReadonlyArray<ThreadArtifact> }
>();

function read(environmentId: EnvironmentId, item: OrchestrationV2TurnItem, root: string) {
  if (
    item.type !== "dynamic_tool" &&
    item.type !== "assistant_message" &&
    item.type !== "user_message"
  )
    return NONE;
  const known = readItems.get(item);
  if (known?.root === root) return known.artifacts;
  const found = find(item, root);
  const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
  const artifacts =
    found.length === 0
      ? NONE
      : found.map((entry): ThreadArtifact => ({
          ...entry,
          file: { ...entry.file, environmentId },
          number: 0,
          scene: "text",
          by: item.type === "user_message" && item.createdBy === "user" ? "You" : "Agent",
          size: "",
          age: formatRelativeTime(createdAt)?.value ?? "",
          createdAt,
          runId: item.runId,
        }));
  readItems.set(item, { root, artifacts });
  return artifacts;
}

const isExampleAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = parseScopedThreadKey(key);
    const shell = ref && get(environmentThreadShells.quietThreadShellAtom(ref));
    return shell?.title.startsWith("Example") === true;
  }),
);

const rootAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = parseScopedThreadKey(key);
    const shell = ref && get(environmentThreadShells.quietThreadShellAtom(ref));
    if (!ref || !shell) return "";
    const { environmentId } = ref;
    const { projectId, worktreePath } = shell;
    return (
      worktreePath ??
      get(environmentProjects.projectAtom({ environmentId, projectId }))?.workspaceRoot ??
      ""
    );
  }),
);

const threadArtifactsAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  if (ref === null) return Atom.make(() => NONE);
  let sources: ReadonlyArray<ReadonlyArray<ThreadArtifact>> = [];
  let wasExample = false;
  let exampleRuns = "";
  let previous = NONE;
  return Atom.make((get) => {
    const root = get(rootAtom(key));
    const example = get(isExampleAtom(key));
    const next: Array<ReadonlyArray<ThreadArtifact>> = [];
    const runs = new Set<RunId>();
    for (const { item } of get(environmentThreadDetails.timelineVisibleTurnItemsAtom(ref))) {
      const artifacts = read(ref.environmentId, item, root);
      if (artifacts !== NONE) next.push(artifacts);
      if (example && item.type === "assistant_message" && item.runId) runs.add(item.runId);
    }
    const runKey = [...runs].join();
    const same =
      example === wasExample &&
      runKey === exampleRuns &&
      next.length === sources.length &&
      next.every((artifacts, index) => artifacts === sources[index]);
    if (same) return previous;
    sources = next;
    wasExample = example;
    exampleRuns = runKey;
    // Shown twice, it counts where it was shown last.
    const byKey = new Map<string, ThreadArtifact>();
    for (const artifact of next.flat()) {
      byKey.delete(artifact.key);
      byKey.set(artifact.key, artifact);
    }
    const real = [...byKey.values()]
      // Below zero, so a place in this thread is never taken for an artifact's number.
      .map((artifact, index) => ({ ...artifact, number: -1 - index }))
      .toReversed();
    previous = example ? [...real, ...exampleArtifacts([...runs])] : real.length ? real : NONE;
    return previous;
  }).pipe(Atom.withLabel(`moorage-thread-artifacts:${key}`));
});

const NONE_ATOM = Atom.make(() => NONE);

const atomOf = (threadRef: ScopedThreadRef | null | undefined) =>
  threadRef ? threadArtifactsAtom(scopedThreadKey(threadRef)) : NONE_ATOM;

/**
 * What a thread holds, newest first. It reads the part of the conversation that is loaded; a
 * server can answer it later without a change for those who ask.
 */
export function useThreadArtifacts(threadRef: ScopedThreadRef | null | undefined) {
  return useAtomValue(atomOf(threadRef));
}

export function readThreadArtifacts(threadRef: ScopedThreadRef) {
  return appAtomRegistry.get(atomOf(threadRef));
}
