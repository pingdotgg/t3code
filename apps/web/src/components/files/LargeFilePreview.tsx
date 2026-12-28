import { useAtomValue } from "@effect/atom-react";
import { FileTransferStatus } from "./fileSurfaceChrome";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { DEFAULT_TOKENIZE_MAX_LENGTH } from "@pierre/diffs";
import type { FileOptions } from "@pierre/diffs/react";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useImperativeHandle, type RefObject } from "react";

import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { LargeTextPreview } from "./LargeTextPreview";
import {
  fullFileProgress,
  countLineBreaks,
  useFullFileMarkdown,
  useFullFileText,
} from "./fullFileText";
import { FULL_TEXT_MAX_BYTES } from "./largeTextProtocol";
import SourceFilePreview, { type ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";

/**
 * A file past the 1 MB read, shown like any other file once its full text arrives. Tables, and
 * files too large to hold or lay out, use the worker-backed plain viewer.
 */
export default function LargeFilePreview(props: {
  readonly src: string;
  readonly isLocalFile?: boolean;
  readonly name: string;
  /** The first megabyte already read. */
  readonly preview: string;
  readonly sizeBytes: number;
  readonly delimiter: "," | "\t" | null;
  /** Renders the file as Markdown resolving links against this workspace; null shows source. */
  readonly markdownCwd: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly copyContents: RefObject<(() => Promise<string>) | null>;
  readonly onRetry: () => void;
  readonly onLoad: () => void;
  readonly onPostRender?:
    | ((complete: boolean) => FileOptions<unknown, undefined>["onPostRender"])
    | undefined;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  readonly wordWrap: boolean;
  readonly onQuoteSelection?: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const plain = props.delimiter !== null || props.sizeBytes > FULL_TEXT_MAX_BYTES;
  return plain ? <PlainViewer {...props} /> : <FullTextPreview {...props} />;
}

// Pierre keeps every token of a highlighted file in memory: a 320k-line log took about 280 MB.
const HIGHLIGHT_MAX_LINES = DEFAULT_TOKENIZE_MAX_LENGTH;

/** Estimates the whole file's lines from the preview, so highlighting is decided once. */
function estimatedLines(preview: string, sizeBytes: number): number {
  const lines = 1 + countLineBreaks(preview);
  return (lines / Math.max(1, new TextEncoder().encode(preview).length)) * sizeBytes;
}

function FullTextProgress(props: { readonly src: string; readonly sizeBytes: number }) {
  const progress = useAtomValue(fullFileProgress(props.src));
  if (!progress) return null;
  const totalBytes =
    progress.totalBytes ??
    (props.sizeBytes > 0 && props.sizeBytes >= progress.receivedBytes
      ? props.sizeBytes
      : undefined);
  return (
    <div className="shrink-0 border-b border-border/60 px-3 py-2">
      <FileTransferStatus progress={{ ...progress, totalBytes }} />
    </div>
  );
}

function FullTextPreview(props: Parameters<typeof LargeFilePreview>[0]) {
  const file = useFullFileText(props.src, props.preview);
  const isDone = typeof file === "object" && file.done;
  const handleLoad = useEffectEvent(props.onLoad);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports a download that finished in an atom, which has no event for it
  useEffect(() => {
    if (isDone) handleLoad();
  }, [isDone]);
  // Deciding from the full text would highlight the preview, then drop it once the file arrives.
  const highlight = estimatedLines(props.preview, props.sizeBytes) <= HIGHLIGHT_MAX_LINES;
  if (file === "too-large" || file === "failed") return <PlainViewer {...props} />;
  return (
    <>
      {!file.done && <FullTextProgress src={props.src} sizeBytes={props.sizeBytes} />}
      <CopyText copyContents={props.copyContents} text={file.done ? file.text : null} />
      {props.markdownCwd !== null ? (
        <MarkdownText {...props} markdownCwd={props.markdownCwd} file={file} />
      ) : (
        <SourceFilePreview
          name={props.name}
          text={file.text}
          onPostRender={props.onPostRender?.(file.done)}
          wordWrap={props.wordWrap}
          tokenizeMaxLength={highlight ? Number.POSITIVE_INFINITY : 0}
          {...(props.onQuoteSelection ? { onQuoteSelection: props.onQuoteSelection } : {})}
        />
      )}
    </>
  );
}

function MarkdownText(
  props: Parameters<typeof LargeFilePreview>[0] & {
    readonly markdownCwd: string;
    readonly file: { readonly text: string; readonly done: boolean };
  },
) {
  return (
    <ChunkedMarkdown
      text={props.file.text}
      pieces={useFullFileMarkdown(props.src, props.file.text)}
      loading={!props.file.done}
      cwd={props.markdownCwd}
      relativePath={props.name}
      threadRef={props.threadRef}
      workspaceMutationId={props.workspaceMutationId}
    />
  );
}

function CopyText(props: {
  readonly copyContents: RefObject<(() => Promise<string>) | null>;
  readonly text: string | null;
}) {
  const gt = useGT();
  const { text } = props;
  useImperativeHandle(
    props.copyContents,
    () => () =>
      text === null
        ? Promise.reject(new Error(gt`The file is still loading. Try again in a moment.`))
        : Promise.resolve(text),
    [text, gt],
  );
  return null;
}

function PlainViewer(props: Parameters<typeof LargeFilePreview>[0]) {
  return (
    <LargeTextPreview
      name={props.name}
      src={props.src}
      {...(props.sizeBytes > 0 ? { sizeBytes: props.sizeBytes } : {})}
      isLocalFile={props.isLocalFile === true}
      copyContents={props.copyContents}
      onRetry={props.onRetry}
      onLoad={props.onLoad}
      delimiter={props.delimiter}
      revealLine={props.revealLine}
      revealRequestId={props.revealRequestId}
      wordWrap={props.wordWrap}
    />
  );
}
