import type { SharedArtifact } from "@t3tools/contracts/sharedArtifact";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { filePreviewKind, officePreviewKind } from "@t3tools/shared/filePreview";
import { T } from "gt-react";
import { type ComponentType, lazy, type ReactNode, Suspense, useEffect, useState } from "react";

import { AudienceView } from "./audienceView";
import { sharedPageSource } from "./sharedPageSource";

/** The app's own viewers, loaded only for a file that needs one. They read the app's theme. */
const viewer = <Props,>(load: () => Promise<{ readonly default: ComponentType<Props> }>) =>
  lazy(async () => {
    const [{ refreshTheme }, module] = await Promise.all([import("~/hooks/useTheme"), load()]);
    refreshTheme();
    return module;
  });

const OfficeViewer = viewer(async () => ({
  default: (await import("~/components/files/OfficeFilePreview")).OfficeFilePreview,
}));
const TableViewer = viewer(async () => ({
  default: (await import("~/components/files/DelimitedTablePreview")).DelimitedTablePreview,
}));
const DiagramViewer = viewer(async () => ({
  default: (await import("~/components/files/MermaidFilePreview")).MermaidFilePreview,
}));
const PdfViewer = viewer(() => import("~/components/files/PdfViewer"));
const MarkdownViewer = viewer(() => import("./SharedMarkdown"));

// Phones and tablets show one page of a framed PDF, or none.
const showsPdfFrames = () =>
  navigator.pdfViewerEnabled && !window.matchMedia("(pointer: coarse)").matches;

/** More plain text than this makes a browser stall. The download has all of it. */
const MAX_TEXT_CHARS = 1_000_000;

const MEDIA = "flex min-h-0 flex-1 items-center justify-center overflow-auto";

/** The file itself, as far as a browser can show it. */
export function SharedFile({
  shared,
  file,
}: {
  readonly shared: SharedArtifact;
  readonly file: File;
}) {
  const named = { name: shared.fileName, mimeType: shared.mimeType };
  const office = officePreviewKind(named);
  if (office !== null) {
    return (
      <FileUrl file={file}>
        {(url) => (
          <AudienceView value>
            <OfficeViewer
              src={url}
              name={shared.fileName}
              kind={office}
              sizeBytes={shared.sizeBytes}
              isLocalFile
            />
          </AudienceView>
        )}
      </FileUrl>
    );
  }
  switch (filePreviewKind(named)) {
    case "html":
      return (
        <FileText file={file}>
          {(text) => (
            <iframe
              title={shared.title}
              srcDoc={sharedPageSource(text)}
              // No allow-same-origin: the page runs apart from T4 and from the visitor's sign-ins.
              sandbox="allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox"
              referrerPolicy="no-referrer"
              className="min-h-0 w-full flex-1 border-0 bg-white"
            />
          )}
        </FileText>
      );
    case "markdown":
      return (
        <FileText file={file}>
          {(text) => (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <MarkdownViewer text={text} />
            </div>
          )}
        </FileText>
      );
    case "mermaid":
      return <FileText file={file}>{(text) => <DiagramViewer text={text} />}</FileText>;
    case "text":
      return <FileText file={file}>{(text) => <PlainText shared={shared} text={text} />}</FileText>;
    case "pdf":
      return (
        <FileUrl file={file} as="application/pdf">
          {(url) =>
            showsPdfFrames() ? (
              // oxlint-disable-next-line react/iframe-missing-sandbox -- Chromium's PDF viewer refuses a sandboxed frame. The URL's type is fixed to PDF, so nothing else can run in it.
              <iframe title={shared.title} src={url} className="min-h-0 w-full flex-1 border-0" />
            ) : (
              <PdfViewer src={url} title={shared.title} isLocalFile />
            )
          }
        </FileUrl>
      );
    case "image":
      return (
        <FileUrl file={file}>
          {(url) => (
            <div className={`${MEDIA} p-4`}>
              <img src={url} alt={shared.title} className="max-h-full max-w-full object-contain" />
            </div>
          )}
        </FileUrl>
      );
    case "video":
      return (
        <FileUrl file={file}>
          {(url) => (
            <div className={`${MEDIA} bg-black`}>
              <video
                controls
                playsInline
                src={url}
                aria-label={shared.title}
                className="max-h-full max-w-full"
              />
            </div>
          )}
        </FileUrl>
      );
    case "audio":
      return (
        <FileUrl file={file}>
          {(url) => (
            <div className={`${MEDIA} p-6`}>
              <audio controls src={url} aria-label={shared.title} className="w-full max-w-md" />
            </div>
          )}
        </FileUrl>
      );
    default:
      return (
        <p className="m-auto max-w-sm px-6 text-center text-sm text-muted-foreground">
          <T>A browser cannot show this kind of file. Download it to open it.</T>
        </p>
      );
  }
}

function PlainText({ shared, text }: { readonly shared: SharedArtifact; readonly text: string }) {
  const delimiter = filePreviewDelimiter({ name: shared.fileName, mimeType: shared.mimeType });
  const truncated = text.length > MAX_TEXT_CHARS;
  const start = truncated ? text.slice(0, MAX_TEXT_CHARS) : text;
  if (delimiter) {
    return (
      <TableViewer
        name={shared.fileName}
        text={start}
        truncated={truncated}
        delimiter={delimiter}
      />
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <pre className="px-5 py-4 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
        {start}
      </pre>
      {truncated ? (
        <p className="border-t px-5 py-3 text-xs text-muted-foreground">
          <T>This is only the first part. Download the file to see all of it.</T>
        </p>
      ) : null}
    </div>
  );
}

/** An address for the file inside this tab, dropped with the view. */
function FileUrl(props: {
  readonly file: File;
  /** The type the browser must read it as, whatever the file says it is. */
  readonly as?: string;
  readonly children: (url: string) => ReactNode;
}) {
  const { file, as } = props;
  const [url, setUrl] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates a URL for the file's bytes and revokes it on cleanup
  useEffect(() => {
    const next = URL.createObjectURL(as === undefined ? file : file.slice(0, file.size, as));
    // oxlint-disable-next-line react/set-state-in-effect -- The URL exists only once the browser made it.
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [as, file]);
  return url === null ? null : <Suspense fallback={null}>{props.children(url)}</Suspense>;
}

function FileText(props: { readonly file: File; readonly children: (text: string) => ReactNode }) {
  const { file } = props;
  const [text, setText] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the file's bytes as text and ignores the result after cleanup
  useEffect(() => {
    let disposed = false;
    void file.text().then((read) => {
      if (!disposed) setText(read);
    });
    return () => {
      disposed = true;
    };
  }, [file]);
  return text === null ? null : <Suspense fallback={null}>{props.children(text)}</Suspense>;
}
