/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { HTML_RENDER_ESCAPE_SCRIPT, injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import { Code2Icon, DownloadIcon, EyeIcon, PowerOffIcon } from "lucide-react";
import { use, useEffect, useState, type ReactNode } from "react";

import { ExpandedImageDialog } from "~/components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { AttachmentFilePreview } from "~/components/files/AttachmentFilePreview";
import { HtmlRenderDocument } from "~/components/files/BrowserDocumentFrame";
import { FileSurfaceAction, FileSurfaceFailure } from "~/components/files/fileSurfaceChrome";
import { AttachmentImage } from "~/components/media/AttachmentImage";
import { cn } from "~/lib/utils";
import { loadFile, loadUrl, picturesOf } from "./files";
import tripMap from "./files/trip-map.webp?url&no-inline";
import type { Artifact, ArtifactFile } from "./sample";
import { SiteFrame } from "./SiteFrame";

const TALL = "h-[min(70dvh,52rem)]";

function Unreadable() {
  return (
    <div className="flex h-40 rounded-lg border">
      <FileSurfaceFailure message="This file could not be opened. Reload the page to try again." />
    </div>
  );
}

/** The file under its own name, with what can be done to the file beside it. */
function FileBox({
  name,
  actions,
  className,
  children,
}: {
  readonly name: string;
  readonly actions: ReactNode;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div className="overflow-hidden rounded-lg border">
      <div className="flex h-9 items-center gap-1 border-b bg-muted pr-1 pl-3">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{name}</span>
        {actions}
      </div>
      <div className={cn("flex flex-col", className)}>{children}</div>
    </div>
  );
}

function save(url: string, name: string) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
}

function SaveButton({ file }: { readonly file: ArtifactFile }) {
  return (
    <FileSurfaceAction
      label="Save file"
      onPress={() => void loadUrl(file).then((url) => url && save(url, file.name))}
    >
      <DownloadIcon className="size-3.5" />
    </FileSurfaceAction>
  );
}

/** A picture fits its space; a click opens T3 Code's viewer, which zooms and steps with the arrows. */
function PictureContent({
  artifact,
  file,
  list,
}: {
  readonly artifact: Artifact;
  readonly file: ArtifactFile;
  readonly list: ReadonlyArray<Artifact>;
}) {
  const url = use(loadUrl(file));
  const [preview, setPreview] = useState<ExpandedImagePreview | null>(null);
  if (url === null) return <Unreadable />;

  const open = async () => {
    const pictures = picturesOf(list);
    const index = pictures.findIndex((entry) => entry.artifact.number === artifact.number);
    const shown = index < 0 ? [{ artifact, file }] : pictures;
    const images = await Promise.all(
      shown.map(async (entry) => ({
        src: await loadUrl(entry.file),
        name: entry.artifact.title,
        mimeType: entry.file.mimeType,
      })),
    );
    setPreview({ images, index: Math.max(0, index) });
  };
  return (
    <FileBox name={file.name} actions={<SaveButton file={file} />}>
      <button
        type="button"
        aria-label={`Open ${artifact.title} large`}
        onClick={() => void open()}
        className="flex cursor-zoom-in justify-center bg-muted/40 p-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <AttachmentImage
          name={file.name}
          mimeType={file.mimeType}
          src={url}
          alt={artifact.title}
          className="max-h-[min(64dvh,48rem)] max-w-full rounded-sm"
        />
      </button>
      {preview ? <ExpandedImageDialog preview={preview} onClose={() => setPreview(null)} /> : null}
    </FileBox>
  );
}

function PageFrame({
  html,
  title,
  onEscape,
}: {
  readonly html: string;
  readonly title: string;
  readonly onEscape: () => void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [height, setHeight] = useState(480);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the page's address must be released when the page goes away
  useEffect(() => {
    const url = URL.createObjectURL(
      new Blob([injectHtmlRenderBootstrap(html), HTML_RENDER_ESCAPE_SCRIPT], {
        type: "text/html;charset=utf-8",
      }),
    );
    // oxlint-disable-next-line react/set-state-in-effect -- the address exists only once it is made here
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [html]);
  return (
    <div style={{ height }}>
      {src === null ? null : (
        <HtmlRenderDocument
          key={src}
          src={src}
          title={title}
          className="block size-full"
          onContentHeight={(next) => setHeight(Math.min(4000, Math.max(160, next)))}
          onUnhandledEscape={onEscape}
        />
      )}
    </div>
  );
}

/** A page an agent drew. It runs in T3 Code's sandboxed frame, in the app's own colours. */
function PageContent({
  artifact,
  file,
  onEscape,
}: {
  readonly artifact: Artifact;
  readonly file: ArtifactFile;
  readonly onEscape: () => void;
}) {
  const bytes = use(loadFile(file));
  const html = use(htmlOf(file));
  const [source, setSource] = useState(false);
  if (bytes === null || html === null) return <Unreadable />;
  return (
    <FileBox
      name={file.name}
      className={source ? TALL : undefined}
      actions={
        <>
          <FileSurfaceAction
            label={source ? "Show the page" : "Show how it is written"}
            onPress={() => setSource(!source)}
          >
            {source ? <EyeIcon className="size-3.5" /> : <Code2Icon className="size-3.5" />}
          </FileSurfaceAction>
          <SaveButton file={file} />
        </>
      }
    >
      {source ? (
        <AttachmentFilePreview
          {...previewOf(file)}
          file={bytes}
          sourceOnly
          // This box has its own buttons, so the viewer draws none.
          actionsTarget={null}
        />
      ) : (
        <PageFrame html={html} title={artifact.title} onEscape={onEscape} />
      )}
    </FileBox>
  );
}

const pages = new WeakMap<Promise<File | null>, Promise<string | null>>();

function htmlOf(file: ArtifactFile) {
  const loading = loadFile(file);
  const known = pages.get(loading);
  if (known) return known;
  const html = loading.then((bytes) => bytes?.text() ?? null);
  pages.set(loading, html);
  return html;
}

const previewOf = ({ name, mimeType, bytes }: ArtifactFile) => ({
  name,
  mimeType,
  sizeBytes: bytes,
});

/** Everything else opens in the viewer T3 Code has for that kind of file. */
function ViewerContent({ file }: { readonly file: ArtifactFile }) {
  const bytes = use(loadFile(file));
  const [buttons, setButtons] = useState<HTMLElement | null>(null);
  if (bytes === null) return <Unreadable />;
  const sound = file.mimeType.startsWith("audio/");
  const film = file.mimeType.startsWith("video/");
  return (
    <FileBox
      name={file.name}
      className={sound ? "h-32" : film ? "aspect-[16/10] max-h-[70dvh]" : TALL}
      actions={<div ref={setButtons} className="flex items-center gap-1" />}
    >
      <AttachmentFilePreview {...previewOf(file)} file={bytes} actionsTarget={buttons} />
    </FileBox>
  );
}

/** A website that needs a program: starting one is the part this prototype can't do. */
function ProgramSite({ running }: { readonly running: boolean }) {
  return (
    <figure>
      <div className="overflow-hidden rounded-lg border">
        {running ? (
          <img src={tripMap} alt="The trip map, with five days on it" className="block w-full" />
        ) : (
          <div className="flex h-56 flex-col items-center justify-center gap-2 bg-muted/40 text-sm text-muted-foreground">
            <PowerOffIcon aria-hidden className="size-5" />
            Nothing to see while it is stopped
          </div>
        )}
      </div>
      <figcaption className="mt-2 text-xs text-muted-foreground">
        Prototype: no program really starts or stops
        {running ? ", and this is only a picture of the website" : ""}.
      </figcaption>
    </figure>
  );
}

/** The artifact itself, opened with the parts T3 Code has for it. */
export function ArtifactContent({
  artifact,
  list,
  onEscape,
}: {
  readonly artifact: Artifact;
  readonly list: ReadonlyArray<Artifact>;
  /** Escape pressed inside a page that runs in a frame, which keeps its own keys. */
  readonly onEscape: () => void;
}) {
  const { kind, file, running } = artifact;
  if (running !== undefined) return <ProgramSite running={running} />;
  if (kind === "website") return <SiteFrame title={artifact.title} onEscape={onEscape} />;
  if (!file) return <Unreadable />;
  if (kind === "picture" || kind === "snap")
    return <PictureContent artifact={artifact} file={file} list={list} />;
  if (kind === "page") return <PageContent artifact={artifact} file={file} onEscape={onEscape} />;
  return <ViewerContent key={file.key ?? file.name} file={file} />;
}
