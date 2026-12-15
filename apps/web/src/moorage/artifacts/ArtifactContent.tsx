/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId } from "@t3tools/contracts";
import { HTML_RENDER_FULLSCREEN_PARAM } from "@t3tools/shared/htmlRender";
import { Code2Icon, DownloadIcon, ExternalLinkIcon, EyeIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { ExpandedImageDialog } from "~/components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { AttachmentFilePreview } from "~/components/files/AttachmentFilePreview";
import { HtmlRenderDocument } from "~/components/files/BrowserDocumentFrame";
import {
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "~/components/files/fileSurfaceChrome";
import { AttachmentImage } from "~/components/media/AttachmentImage";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { readFile, resourceOf } from "./files";
import { isDrawnPage, type Artifact } from "./kinds";
import { picturesAround } from "./picturesAround";
import { SiteFrame } from "./SiteFrame";
import { usePictureUrl } from "./usePictureUrl";

const TALL = "h-[min(70dvh,52rem)]";

const Unreadable = () => (
  <FileSurfaceFailure message="This file could not be opened. Reload the page to try again." />
);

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

interface ContentProps {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly file: NonNullable<Artifact["file"]>;
}

/** Drawn over a picture or a page, the size of it: the comments' pins. */
type Spots = { readonly spots?: ReactNode };

/** Saves the bytes as they are now, whichever address was used to show them. */
function SaveButton({ environmentId, artifact, file }: ContentProps) {
  const save = async () => {
    const bytes = await readFile({ environmentId, artifact });
    if (bytes === null) {
      toastManager.add({ type: "error", title: `${file.name} could not be saved` });
      return;
    }
    const url = URL.createObjectURL(bytes);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };
  return (
    <FileSurfaceAction label="Save file" onPress={() => void save()}>
      <DownloadIcon className="size-3.5" />
    </FileSurfaceAction>
  );
}

/** T3 Code's viewer for the file. It asks for its addresses itself, for showing and for saving. */
function Viewer({
  environmentId,
  artifact: { number, revision },
  file,
  ...how
}: ContentProps &
  Pick<React.ComponentProps<typeof AttachmentFilePreview>, "sourceOnly" | "actionsTarget">) {
  return (
    <AttachmentFilePreview
      name={file.name}
      mimeType={file.mimeType}
      sizeBytes={file.sizeBytes}
      asset={{ environmentId, resource: resourceOf({ number, revision }) }}
      {...how}
    />
  );
}

/** A picture fits its space; a click opens T3 Code's viewer, which zooms and steps with the arrows. */
function PictureContent({
  environmentId,
  artifact,
  file,
  list,
  spots,
}: ContentProps & Spots & { readonly list: ReadonlyArray<Artifact> }) {
  const { state, onError } = usePictureUrl(environmentId, artifact);
  const [preview, setPreview] = useState<ExpandedImagePreview | null>(null);

  const open = async () => {
    const shown = await picturesAround({ environmentId, artifact }, list);
    if (shown) setPreview(shown);
    else toastManager.add({ type: "error", title: "Could not open this picture" });
  };
  return (
    <FileBox
      name={file.name}
      actions={<SaveButton environmentId={environmentId} artifact={artifact} file={file} />}
    >
      {state._tag === "Success" ? (
        <button
          type="button"
          aria-label={`Open ${artifact.title} large`}
          onClick={() => void open()}
          className="flex cursor-zoom-in justify-center bg-muted/40 p-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="relative inline-flex max-w-full">
            <AttachmentImage
              name={file.name}
              mimeType={file.mimeType}
              src={state.url}
              alt={artifact.title}
              onError={onError}
              className="max-h-[min(64dvh,48rem)] max-w-full rounded-sm"
            />
            {spots}
          </span>
        </button>
      ) : (
        <div className="flex h-64">
          {state._tag === "Loading" ? <FileSurfaceLoading /> : <Unreadable />}
        </div>
      )}
      {preview ? <ExpandedImageDialog preview={preview} onClose={() => setPreview(null)} /> : null}
    </FileBox>
  );
}

/**
 * A page an agent drew, in T3 Code's sandboxed frame. It runs from its signed address, in an origin
 * of its own, so nothing in it reaches the app.
 */
function DrawnPage({
  environmentId,
  artifact,
  file,
  onEscape,
  spots,
}: ContentProps & Spots & { readonly onEscape: () => void }) {
  // The frame keeps the first address it loads, so later ones do not start the page again.
  const [src, setSrc] = useState<string | null>(null);
  const state = useLongLivedAssetUrl(src === null ? environmentId : null, resourceOf(artifact));
  if (src === null && state._tag === "Success")
    // The page sends Escape on only when its address asks for it.
    setSrc(`${state.url}?${HTML_RENDER_FULLSCREEN_PARAM}`);
  const [height, setHeight] = useState(480);
  const [source, setSource] = useState(false);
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
          <SaveButton environmentId={environmentId} artifact={artifact} file={file} />
        </>
      }
    >
      {source ? (
        // This box has its own buttons, so the viewer draws none.
        <Viewer
          environmentId={environmentId}
          artifact={artifact}
          file={file}
          sourceOnly
          actionsTarget={null}
        />
      ) : (
        <div className="relative flex flex-col" style={{ height }}>
          {src !== null ? (
            <HtmlRenderDocument
              src={src}
              title={artifact.title}
              className="block size-full"
              onContentHeight={(next) => setHeight(Math.min(4000, Math.max(160, next)))}
              onUnhandledEscape={onEscape}
            />
          ) : state._tag === "Failure" ? (
            <Unreadable />
          ) : (
            <FileSurfaceLoading />
          )}
          {spots}
        </div>
      )}
    </FileBox>
  );
}

/** A website runs from its own files under one signed address, which a new tab can open too. */
function SiteContent({ environmentId, artifact, file }: ContentProps) {
  // The frame keeps the first address, so a fresh one does not take the site back to its start.
  const [src, setSrc] = useState<string | null>(null);
  const state = useLongLivedAssetUrl(environmentId, resourceOf(artifact));
  const url = state._tag === "Success" ? state.url : null;
  if (src === null && url !== null) setSrc(url);
  return (
    <FileBox
      name={file.name}
      className={TALL}
      actions={
        url === null ? null : (
          <FileSurfaceAction
            label="Open in a new tab"
            onPress={() => window.open(url, "_blank", "noopener,noreferrer")}
          >
            <ExternalLinkIcon className="size-3.5" />
          </FileSurfaceAction>
        )
      }
    >
      {src !== null ? (
        <SiteFrame src={src} title={artifact.title} />
      ) : state._tag === "Failure" ? (
        <Unreadable />
      ) : (
        <FileSurfaceLoading />
      )}
    </FileBox>
  );
}

/** Everything else opens in the viewer T3 Code has for that kind of file. */
function ViewerContent(props: ContentProps) {
  const [buttons, setButtons] = useState<HTMLElement | null>(null);
  const { name, mimeType } = props.file;
  const sound = mimeType.startsWith("audio/");
  const film = mimeType.startsWith("video/");
  return (
    <FileBox
      name={name}
      className={sound ? "h-32" : film ? "aspect-[16/10] max-h-[70dvh]" : TALL}
      actions={<div ref={setButtons} className="flex items-center gap-1" />}
    >
      <Viewer {...props} actionsTarget={buttons} />
    </FileBox>
  );
}

/** The artifact itself, opened with the parts T3 Code has for it. */
export function ArtifactContent({
  environmentId,
  artifact,
  list,
  onEscape,
  spots,
}: Spots & {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly list: ReadonlyArray<Artifact>;
  /** Escape pressed inside a page that runs in a frame, which keeps its own keys. */
  readonly onEscape: () => void;
}) {
  const { kind, file } = artifact;
  if (!file)
    return (
      <div className="flex h-40 rounded-lg border">
        <Unreadable />
      </div>
    );
  const props = { environmentId, artifact, file };
  if (kind === "picture" || kind === "snap")
    return <PictureContent {...props} list={list} spots={spots} />;
  if (kind === "website") return <SiteContent {...props} />;
  if (isDrawnPage(artifact)) return <DrawnPage {...props} onEscape={onEscape} spots={spots} />;
  return <ViewerContent {...props} />;
}
