/* oxlint-disable react/no-array-index-key -- Notebook cells and outputs retain their saved source order. */
import { EXTENSION_TO_FILE_FORMAT, getFiletypeFromFileName } from "@pierre/diffs";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import ChatMarkdown from "~/components/ChatMarkdown";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { Button } from "~/components/ui/button";
import ReadOnlySourcePreview from "./ReadOnlySourcePreview";
import DocumentPages from "./DocumentPages";
import { FileSurfaceNotice, selectRenderedContentOnSelectAll } from "./fileSurfaceChrome";
import type { OfficeWorkerResult } from "./officePreviewProtocol";
import { createPositionMemory, PreviewPositionKey } from "./previewPosition";

const savedPositions = createPositionMemory<{
  readonly visible: number;
  readonly cell: number;
  readonly offset: number;
}>();
const cellsOf = (root: HTMLElement) => root.querySelectorAll(":scope > div > div > section");

// Saved notebooks must not load URLs or turn authored links into app actions.
const NOTEBOOK_MARKDOWN: MarkdownExtensions = { inert: true };

// Our extension overrides send some listed extensions to another language, so prefer one that keeps its own.
const keepsFormat = (extension: string, format: string) =>
  getFiletypeFromFileName(`cell.${extension}`) === format;
const FORMAT_TO_EXTENSION = new Map<string, string>();
for (const [extension, format] of Object.entries(EXTENSION_TO_FILE_FORMAT)) {
  if (!format) continue;
  const current = FORMAT_TO_EXTENSION.get(format);
  if (current === undefined || (!keepsFormat(current, format) && keepsFormat(extension, format)))
    FORMAT_TO_EXTENSION.set(format, extension);
}

function notebookCellFileName(kind: "code" | "raw", language: string) {
  if (kind !== "code") return "cell.txt";
  const normalized = language.toLowerCase();
  if (/^c\+\+\d*$/.test(normalized)) return "cell.cpp";
  if (normalized === "c#") return "cell.cs";
  if (normalized === "f#") return "cell.fs";
  return `cell.${FORMAT_TO_EXTENSION.get(normalized) ?? normalized}`;
}

function NotebookSource(props: { readonly name: string; readonly text: string }) {
  const [height, setHeight] = useState(() =>
    Math.min(360, props.text.split("\n", 18).length * 20 + 16),
  );
  const measure = (node: HTMLElement) => {
    setHeight(Math.min(360, Math.ceil(node.getBoundingClientRect().height)));
  };
  return (
    <div className="flex min-h-0 flex-col" style={{ height }}>
      <ReadOnlySourcePreview {...props} onPostRender={measure} />
    </div>
  );
}

function NotebookText(props: { readonly text: string }) {
  return (
    <pre className="overflow-x-auto p-4 text-xs whitespace-pre-wrap break-words">{props.text}</pre>
  );
}

function NotebookImage(props: {
  readonly src: string;
  readonly alt: string;
  readonly fallback: string | undefined;
}) {
  const [failedSrc, setFailedSrc] = useState<string>();
  if (failedSrc === props.src && props.fallback?.trim())
    return <NotebookText text={props.fallback} />;
  return (
    <img
      src={props.src}
      alt={props.alt}
      loading="lazy"
      className="max-h-96 max-w-full p-4 object-contain"
      onError={() => setFailedSrc(props.src)}
    />
  );
}

export default function NotebookPreview(props: {
  readonly notebook: Extract<OfficeWorkerResult, { type: "notebook" }>;
  readonly sizeBytes?: number | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const positionKey = useContext(PreviewPositionKey);
  const [saved] = useState(() => savedPositions.get(positionKey));
  const [visible, setVisible] = useState(saved?.visible ?? 20);
  const scroll = useRef<HTMLDivElement>(null);
  const savePosition = (root: HTMLElement, expanded: number) => {
    const top = root.getBoundingClientRect().top;
    const cells = cellsOf(root);
    let low = 0;
    let high = cells.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (cells[mid]!.getBoundingClientRect().bottom > top) high = mid;
      else low = mid + 1;
    }
    const cell = low < cells.length ? low : 0;
    savedPositions.set(positionKey, {
      visible: expanded,
      cell,
      offset: top - (cells[cell]?.getBoundingClientRect().top ?? top),
    });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Return a reopened notebook to its saved cell once the cells have laid out.
  useLayoutEffect(() => {
    const root = scroll.current;
    const cell = saved && root ? cellsOf(root)[saved.cell] : undefined;
    if (!root || !saved || !cell) return;
    root.scrollTop +=
      cell.getBoundingClientRect().top - root.getBoundingClientRect().top + saved.offset;
  }, [saved]);
  const [outputView, setOutputView] = useState(() => ({
    mounted: new Set<string>(),
    heights: new Map<string, number>(),
  }));
  const outputCount = props.notebook.cells
    .slice(0, visible)
    .reduce(
      (count, cell) => count + cell.outputs.filter((output) => output.kind === "html").length,
      0,
    );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe output visibility and measure departing outputs to bound iframe lifetimes while preserving scroll height.
  useEffect(() => {
    const root = scroll.current;
    if (!root || !outputCount) return;
    const inView = new Set<Element>();
    const nearby = new Set<Element>();
    let active = new Set<Element>();
    const outputKey = (node: Element) => node.getAttribute("data-notebook-output")!;
    const track = (candidates: Set<Element>) => (entries: IntersectionObserverEntry[]) => {
      for (const entry of entries) {
        if (entry.isIntersecting) candidates.add(entry.target);
        else candidates.delete(entry.target);
      }
      // Mount every visible output. Only preload while the total is below 16.
      const next = new Set(inView);
      for (const node of nearby) {
        if (next.size >= 16) break;
        next.add(node);
      }
      const departing = [...active].filter((node) => !next.has(node));
      if (active.size === next.size && departing.length === 0) return;
      const measured = departing
        .map((node) => [outputKey(node), node.clientHeight] as const)
        .filter(([, height]) => height > 0);
      active = next;
      setOutputView((old) => ({
        mounted: new Set(Array.from(next, outputKey)),
        heights: new Map([...old.heights, ...measured]),
      }));
    };
    const viewportObserver = new IntersectionObserver(track(inView), { root });
    const preloadObserver = new IntersectionObserver(track(nearby), { root, rootMargin: "160px" });
    for (const node of root.querySelectorAll("[data-notebook-output]")) {
      viewportObserver.observe(node);
      preloadObserver.observe(node);
    }
    return () => {
      viewportObserver.disconnect();
      preloadObserver.disconnect();
    };
  }, [outputCount]);
  return (
    <>
      <div
        className="border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums"
        role="status"
      >
        {gt`${plural(
          { count: props.notebook.cells.length },
          {
            one: part`${{ formatted: props.notebook.cells.length.toLocaleString(locale) }} cell`,
            other: part`${{ formatted: props.notebook.cells.length.toLocaleString(locale) }} cells`,
          },
        )}`}{" "}
        · {props.notebook.language}
        {props.sizeBytes !== undefined
          ? ` · ${props.sizeBytes === 0 ? gt`0 bytes` : formatAttachmentSize(props.sizeBytes, messages, locale)}`
          : ""}
      </div>
      <FileSurfaceNotice>
        <T>Saved outputs only. Code is never executed.</T>
      </FileSurfaceNotice>
      <div
        ref={scroll}
        className="scrollbar-gutter-both min-h-0 flex-1 overflow-auto"
        onKeyDown={selectRenderedContentOnSelectAll}
        onScroll={(event) => savePosition(event.currentTarget, visible)}
      >
        <div
          tabIndex={-1}
          aria-keyshortcuts="Space Shift+Space"
          className="min-h-full outline-none"
        >
          <div className="mx-auto max-w-4xl space-y-5 px-5 py-6">
            {props.notebook.cells.slice(0, visible).map((cell, index) => (
              <section
                key={index}
                aria-label={gt`Cell ${{ number: String(index + 1) }}`}
                className="min-w-0 overflow-clip rounded-md border border-border/60"
              >
                <div className="border-b border-border/60 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
                  {cell.kind === "code" ? props.notebook.language : cell.kind} · {index + 1}
                </div>
                {cell.kind === "markdown" ? (
                  <ChatMarkdown
                    text={cell.source}
                    cwd={undefined}
                    parseRawHtml={false}
                    extensions={NOTEBOOK_MARKDOWN}
                    className="px-4 py-3"
                  />
                ) : cell.source.trim() ? (
                  <NotebookSource
                    name={notebookCellFileName(cell.kind, props.notebook.language)}
                    text={cell.source}
                  />
                ) : null}
                {cell.outputs.map((output, outputIndex) => {
                  const key = `${index}-${outputIndex}`;
                  const mounted = outputView.mounted.has(key);
                  const estimatedHeight = outputView.heights.get(key) ?? 80;
                  return (
                    <div
                      key={outputIndex}
                      data-notebook-output={output.kind === "html" ? key : undefined}
                      className="box-content border-t border-border/60"
                      style={{
                        minHeight: output.kind === "html" && !mounted ? estimatedHeight : undefined,
                      }}
                    >
                      {output.kind === "html" ? (
                        mounted ? (
                          <DocumentPages
                            html={output.text}
                            name={gt`Cell ${{ number: String(index + 1) }} HTML output`}
                            output
                            estimatedOutputHeight={estimatedHeight}
                          />
                        ) : null
                      ) : output.kind === "image" ? (
                        <NotebookImage
                          src={output.text}
                          alt={gt`Cell ${{ number: String(index + 1) }} output`}
                          fallback={output.fallback}
                        />
                      ) : (
                        <NotebookText text={output.text} />
                      )}
                    </div>
                  );
                })}
              </section>
            ))}
            {props.notebook.cells.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>This notebook is empty.</T>
              </p>
            ) : null}
            {visible < props.notebook.cells.length ? (
              <div className="select-none">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    if (scroll.current) savePosition(scroll.current, visible + 20);
                    setVisible(visible + 20);
                  }}
                >
                  {gt`${plural(
                    { count: props.notebook.cells.length - visible },
                    {
                      one: part`Show more cells (${{ count: props.notebook.cells.length - visible }} remaining)`,
                      other: part`Show more cells (${{ count: props.notebook.cells.length - visible }} remaining)`,
                    },
                  )}`}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
}
