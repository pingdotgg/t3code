import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  MinusIcon,
  PlusIcon,
  RotateCcwIcon,
} from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { observeResize } from "~/lib/observeResize";
import { focusFullscreenVideo } from "~/lib/videoFullscreenFocus";
import { externalUrl } from "./office/links";
import { useTheme } from "~/hooks/useTheme";
import { FileSurfaceAction, FileSurfaceLoading } from "./fileSurfaceChrome";
import type { EpubLocation, EpubPage, OfficeWorkerResult } from "./officePreviewProtocol";
import { epubSource, prepareEpubDocument } from "./epubSource";
import { EpubNarration } from "./EpubNarration";
import { EpubMediaDialog } from "./EpubMediaDialog";
import { Button } from "~/components/ui/button";
import { hasRightToLeftLetter, textDirection } from "~/textDirection";
import { previewFailureText } from "./previewFailureMessages";

type Book = Extract<OfficeWorkerResult, { type: "epub" }>;
type PageResponse = Extract<OfficeWorkerResult, { type: "epub-page" }>;

function goToAnchor(doc: Document, anchor: string | undefined, fixedContainer: HTMLElement | null) {
  const target = anchor && (doc.getElementById(anchor) ?? doc.getElementsByName(anchor)[0]);
  if (target) target.scrollIntoView();
  else if (!anchor || anchor.toLowerCase() === "top") {
    doc.defaultView?.scrollTo(0, 0);
    fixedContainer?.scrollTo(0, 0);
  }
}

function ReadingFrame(props: {
  readonly page: EpubPage;
  readonly name: string;
  readonly location: EpubLocation;
  readonly zoom: number;
  readonly navigate: (location: EpubLocation) => void;
}) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const container = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const fixed = props.page.fixed;
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [media, setMedia] = useState<readonly HTMLMediaElement[]>([]);
  const [openMedia, setOpenMedia] = useState<HTMLMediaElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fit the authored viewport to its container as the preview resizes.
  useEffect(() => {
    const element = container.current;
    if (!element || !fixed) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    return observeResize(element, measure);
  }, [fixed]);
  const scale = fixed
    ? Math.min(size.width / fixed.width, size.height / fixed.height) * props.zoom
    : 1;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Change the sandboxed document's reading size without reloading or losing position.
  useEffect(() => {
    if (!fixed)
      frame.current?.contentDocument?.documentElement?.style.setProperty(
        "zoom",
        String(props.zoom),
        "important",
      );
  }, [fixed, props.zoom]);
  const anchor = props.location.anchor;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A table-of-contents entry can change the anchor within the current document.
  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (doc?.body) goToAnchor(doc, anchor, fixed ? container.current : null);
  }, [anchor, fixed]);
  const darkPage = resolvedTheme === "dark" && !props.page.styles?.length && !fixed;
  const srcDoc = epubSource(props.page, darkPage);
  return (
    <>
      {props.page.narration?.length && !openMedia ? (
        <EpubNarration cues={props.page.narration} frame={frame} />
      ) : null}
      {media.length > 0 ? (
        <div className="flex shrink-0 gap-2 overflow-x-auto border-b border-border/60 px-3 py-1">
          {media.map((item, index) => (
            <Button
              // oxlint-disable-next-line react/no-array-index-key -- The authored media order is fixed within a chapter.
              key={`${item.localName}:${index}`}
              variant="outline"
              size="sm-touch"
              onClick={() => {
                for (const element of media) element.pause();
                setOpenMedia(item);
              }}
            >
              {item.title.trim() ||
                item.getAttribute("aria-label")?.trim() ||
                (item.localName === "video" ? gt`Video preview` : gt`Audio preview`)}
            </Button>
          ))}
        </div>
      ) : null}
      {openMedia ? <EpubMediaDialog media={openMedia} onClose={() => setOpenMedia(null)} /> : null}
      <div ref={container} className="min-h-0 flex-1 overflow-auto scrollbar-gutter-both">
        <div
          className={fixed ? "mx-auto" : "size-full"}
          style={
            fixed
              ? { width: fixed.width * scale, height: fixed.height * scale, overflow: "hidden" }
              : undefined
          }
        >
          <iframe
            ref={frame}
            title={props.name}
            srcDoc={srcDoc}
            sandbox="allow-same-origin"
            className={`block border-0 ${fixed ? "origin-top-left" : "size-full"} ${darkPage ? "" : "bg-white"}`}
            style={
              fixed
                ? { width: fixed.width, height: fixed.height, transform: `scale(${scale})` }
                : undefined
            }
            onLoad={(event) => {
              const doc = event.currentTarget.contentDocument;
              if (!doc?.body) return;
              prepareEpubDocument(doc);
              for (const video of doc.querySelectorAll("video"))
                video.onfullscreenchange = () => focusFullscreenVideo(video);
              // WKWebView can only start media from controls in the parent of this sandbox.
              if ("ReactNativeWebView" in window && "webkit" in window) {
                setMedia(
                  Array.from(
                    doc.querySelectorAll<HTMLMediaElement>(
                      "audio[src],video[src],audio:has(source[src]),video:has(source[src])",
                    ),
                  ),
                );
              }
              if (!fixed)
                doc.documentElement.style.setProperty("zoom", String(props.zoom), "important");
              const fixedContainer = fixed ? container.current : null;
              goToAnchor(doc, props.location.anchor, fixedContainer);
              doc.onclick = (click) => {
                const target = click.target;
                if (!(target instanceof doc.defaultView!.Element)) return;
                const link = target.closest("a[href]");
                if (!link) return;
                click.preventDefault();
                const href = link.getAttribute("data-epub-external");
                if (href !== null) {
                  const url = externalUrl(href);
                  if (url && click.isTrusted) window.open(url, "_blank", "noopener,noreferrer");
                  return;
                }
                const linkIndex = link.getAttribute("data-epub-index");
                if (linkIndex === null) return;
                const index = Number(linkIndex);
                const anchor = link.getAttribute("data-epub-anchor") ?? undefined;
                if (index === props.location.index) goToAnchor(doc, anchor, fixedContainer);
                props.navigate({ index, ...(anchor ? { anchor } : {}) });
              };
            }}
          />
        </div>
      </div>
    </>
  );
}

export default function EpubViewer(props: {
  readonly name: string;
  readonly book: Book;
  readonly response: PageResponse | null;
  readonly sizeBytes: number | undefined;
  readonly loadPage: (index: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const [location, setLocation] = useState<EpubLocation>({ index: props.book.first });
  const [zoom, setZoom] = useState(1);
  const { index, anchor } = location;
  const loadPage = props.loadPage;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Request the selected section from the EPUB worker.
  useEffect(() => loadPage(index), [index, loadPage]);
  const result = props.response?.index === index ? props.response.result : undefined;
  const page = result && "html" in result ? result : undefined;
  const chapterLabel = (i: number) =>
    props.book.chapters[i]?.title ??
    (i === index ? page?.title : undefined) ??
    gt`Chapter ${{ number: String(i + 1) }}`;
  const named = new Set(props.book.contents.map((item) => item.index));
  const options: (EpubLocation & { title: string })[] = [
    ...props.book.contents,
    ...props.book.chapters.flatMap((_, i) =>
      named.has(i) ? [] : [{ index: i, title: chapterLabel(i) }],
    ),
  ].sort((a, b) => a.index - b.index);
  const exact = options.findIndex((option) => option.index === index && option.anchor === anchor);
  const selected = exact < 0 ? options.findIndex((option) => option.index === index) : exact;
  const title = options[selected]?.title;
  const previous = props.book.chapters.findLastIndex((chapter, i) => i < index && chapter.linear);
  const next = props.book.chapters.findIndex((chapter, i) => i > index && chapter.linear);
  const reader = useRef<HTMLDivElement>(null);
  // A button that disables itself when pressed would drop keyboard focus out of the reader.
  const keepFocusIf = (disables: boolean) => {
    if (disables) reader.current?.focus({ preventScroll: true });
  };
  const stepChapter = (target: number) => {
    const forward = target > index;
    keepFocusIf(
      !props.book.chapters.some(
        (chapter, i) => chapter.linear && (forward ? i > target : i < target),
      ),
    );
    setLocation({ index: target });
  };
  const changeZoom = (value: number, limit: number) => {
    keepFocusIf(value === limit);
    setZoom(value);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {props.book.chapters.length > 1 || props.book.contents.length > 1 ? (
        <div
          className="flex min-h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-xs max-sm:py-1 max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11"
          dir={props.book.rtl ? "rtl" : "ltr"}
        >
          <FileSurfaceAction
            label={gt`Previous chapter`}
            disabled={previous < 0}
            onPress={() => stepChapter(previous)}
          >
            {props.book.rtl ? (
              <ChevronRightIcon className="size-3.5" />
            ) : (
              <ChevronLeftIcon className="size-3.5" />
            )}
          </FileSurfaceAction>
          <div className="min-w-0 flex-1">
            <Select
              value={selected < 0 ? null : selected}
              onValueChange={(value) => {
                if (value !== null && options[value]) setLocation(options[value]);
              }}
            >
              <SelectTrigger
                aria-label={gt({ context: "noun, book chapter picker" })`Chapter`}
                size="xs"
              >
                <SelectValue
                  dir={title && hasRightToLeftLetter(title) ? textDirection(title) : undefined}
                >
                  {title ?? chapterLabel(index)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {options.map((option, i) => (
                  <SelectItem
                    key={`${option.index}:${option.anchor ?? ""}`}
                    value={i}
                    label={option.title}
                  >
                    <span
                      dir={
                        hasRightToLeftLetter(option.title) ? textDirection(option.title) : undefined
                      }
                    >
                      {option.title}
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <FileSurfaceAction
            label={gt`Next chapter`}
            disabled={next < 0}
            onPress={() => stepChapter(next)}
          >
            {props.book.rtl ? (
              <ChevronLeftIcon className="size-3.5" />
            ) : (
              <ChevronRightIcon className="size-3.5" />
            )}
          </FileSurfaceAction>
        </div>
      ) : null}
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-b border-border/60 px-3 py-1 text-xs text-muted-foreground max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11">
        <span className="min-w-0 flex-1 tabular-nums" role="status">
          {gt`Chapter ${{ page: String(index + 1) }} of ${{ count: String(props.book.chapters.length) }}`}
          {props.sizeBytes ? ` · ${formatAttachmentSize(props.sizeBytes, messages, locale)}` : ""}
        </span>
        <FileSurfaceAction
          label={gt`Decrease reading size`}
          disabled={zoom <= 0.5}
          onPress={() => changeZoom(zoom - 0.25, 0.5)}
        >
          <MinusIcon className="size-3.5" />
        </FileSurfaceAction>
        <span className="min-w-10 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
        <FileSurfaceAction
          label={gt`Increase reading size`}
          disabled={zoom >= 2}
          onPress={() => changeZoom(zoom + 0.25, 2)}
        >
          <PlusIcon className="size-3.5" />
        </FileSurfaceAction>
        <FileSurfaceAction
          label={gt`Reset reading size`}
          disabled={zoom === 1}
          onPress={() => changeZoom(1, 1)}
        >
          <RotateCcwIcon className="size-3.5" />
        </FileSurfaceAction>
      </div>
      <div
        ref={reader}
        role="region"
        aria-label={props.name}
        tabIndex={-1}
        className="flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {page ? (
          <ReadingFrame
            key={index}
            page={page}
            name={`${props.name}: ${chapterLabel(index)}`}
            location={location}
            zoom={zoom}
            navigate={setLocation}
          />
        ) : result && "message" in result ? (
          <div
            role="alert"
            className="flex flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
          >
            <p className="text-sm font-medium">
              <T>No preview for this file</T>
            </p>
            <p className="max-w-sm text-xs text-muted-foreground">
              {previewFailureText(result, messages)}
            </p>
          </div>
        ) : (
          <FileSurfaceLoading />
        )}
      </div>
    </div>
  );
}
