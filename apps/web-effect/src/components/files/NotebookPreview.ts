import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EXTENSION_TO_FILE_FORMAT } from "@pierre/diffs";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  joinNotebookText as notebookText,
  notebookAttachedImages,
  notebookImage,
  notebookJsonText,
} from "@t3tools/client-runtime/notebook-images";
import { notebookOutputGroups } from "@t3tools/shared/notebookOutput";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import { tryParseXmlFast } from "@t3tools/client-runtime/xml-document";
import { msg, part, plural } from "gt-i18n";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import { ChatMarkdown } from "../../lib/wordsMarkdown.ts";
import { Button } from "../../ui/index.ts";
import { MountNotebookOutputFrame } from "./officePreviewFrames.ts";
import { previewFailureText, SurfaceFailure, SurfaceNotice } from "./previewShared.ts";

// apps/web's NotebookPreview over its worker's `openNotebook`: saved cells and outputs only.

const MAX_CELLS = 500;
const MAX_OUTPUTS = 100;
const MAX_SVG_BYTES = 4 * 1024 * 1024;
const MAX_FALLBACK_TEXT = 256_000;
const PAGE = 20;

type NotebookOutput = {
  readonly kind: "text" | "image" | "html";
  readonly text: string;
  /** The output's text, shown when its image cannot be drawn. */
  readonly fallback?: string;
};

interface NotebookCell {
  readonly kind: "markdown" | "code" | "raw";
  readonly source: string;
  /** Data URLs of the pictures pasted into a Markdown cell, by attachment name. */
  readonly images?: Readonly<Record<string, string>>;
  readonly outputs: ReadonlyArray<NotebookOutput>;
}

interface Notebook {
  readonly language: string;
  readonly cells: ReadonlyArray<NotebookCell>;
}

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};

// The browser decides whether a picture draws; damaged base64 is left out before it gets there.
const base64Fits = (base64: string) =>
  /^[a-z\d+/]*={0,2}$/i.test(base64) &&
  base64.length % 4 !== 1 &&
  (!base64.endsWith("=") || base64.length % 4 === 0);

const tracebackLines = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((line): line is string => typeof line === "string").join("\n")
    : undefined;

function notebookOutput(value: unknown): NotebookOutput {
  const output = record(value);
  const data = record(output.data);
  const image = notebookImage({ ...data }, base64Fits);
  if (image !== undefined) {
    // As apps/web: an oversized text is dropped rather than failing the preview.
    const raw = notebookText(data["text/plain"]);
    return {
      kind: "image",
      text: image,
      fallback: raw.length > MAX_FALLBACK_TEXT ? "" : terminalOutputPlainText(raw),
    };
  }
  const html = notebookText(data["text/html"]);
  if (html.trim()) return { kind: "html", text: html };
  // An <img> runs no scripts and loads no URLs, so a saved diagram can be drawn as it is.
  const svg = notebookText(data["image/svg+xml"])
    .trim()
    .replaceAll(/\p{Cs}/gu, "\ufffd");
  const text = notebookOutputText(output, data);
  return svgFits(svg)
    ? {
        kind: "image",
        text: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
        fallback: text,
      }
    : { kind: "text", text };
}

// As apps/web's parseXml: an SVG declaring entities or a DOCTYPE subset, or that is not
// well-formed, stays text. Whether it can be drawn is only known once the browser loads it.
function svgFits(svg: string) {
  if (!svg || new TextEncoder().encode(svg).length > MAX_SVG_BYTES) return false;
  let declares = false;
  const markup = svg.replaceAll(
    /<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[[\s\S]*?(?:]]>|$)|<!--[\s\S]*?(?:-->|$)|(<!DOCTYPE\s+[^<>[\]]*(?:\[\s*\]\s*)?>)|(<!\s*(?:DOCTYPE|ENTITY))/gi,
    (_markup, _doctype?: string, declaration?: string) => {
      if (declaration) declares = true;
      return " ";
    },
  );
  return !declares && tryParseXmlFast(markup) !== null;
}

function notebookOutputText(
  output: Readonly<Record<string, unknown>>,
  data: Readonly<Record<string, unknown>>,
) {
  // Jupyter writes an empty or control-only text/plain beside the Markdown it renders.
  const plain = terminalOutputPlainText(notebookText(data["text/plain"]));
  const plainIsBlank = !plain.trim();
  if (!plainIsBlank && output.text == null && output.output_type !== "stream") {
    // fastai clears a finished progress bar by saving empty HTML, so there is nothing to show.
    if (
      plain.trim() === "<IPython.core.display.HTML object>" &&
      Object.keys(data).length === 2 &&
      data["text/html"] != null &&
      !notebookText(data["text/html"]).trim()
    )
      return "";
    if (plain.trim() === "<IPython.display.GeoJSON object>") {
      return notebookJsonText(data["application/geo+json"], MAX_FALLBACK_TEXT) || plain;
    }
    // IPython's display objects save a label as their text and their source beside it.
    const label = /^<IPython\.core\.display\.(JSON|Markdown|Math|Latex) object>$/.exec(
      plain.trim(),
    );
    if (label?.[1] === "JSON") {
      return notebookJsonText(data["application/json"], MAX_FALLBACK_TEXT) || plain;
    }
    if (label) {
      // This source is optional; when oversized, keep the label instead of failing the preview.
      const raw = notebookText(data[label[1] === "Markdown" ? "text/markdown" : "text/latex"]);
      const source = raw.length > MAX_FALLBACK_TEXT ? "" : terminalOutputPlainText(raw);
      if (source.trim()) return source;
    }
    return plain;
  }
  // Oversized LaTeX is left out instead of failing the preview.
  const latex = notebookText(data["text/latex"]);
  const raw = notebookText(
    output.text ??
      (plainIsBlank ? undefined : data["text/plain"]) ??
      data["text/markdown"] ??
      (latex.length > MAX_FALLBACK_TEXT ? undefined : data["text/latex"]) ??
      tracebackLines(output.traceback),
  );
  const text = terminalOutputPlainText(raw);
  if (text.trim()) return text;
  if (output.output_type !== "error") {
    return notebookJsonText(data["application/json"], MAX_FALLBACK_TEXT);
  }
  return [output.ename, output.evalue]
    .filter((value): value is string => typeof value === "string")
    .map(terminalOutputPlainText)
    .filter((value) => value.trim().length > 0)
    .join(": ");
}

/** A version 4 notebook's cells, or the failure code apps/web's worker reports. */
export function readNotebook(text: string): Notebook | { readonly code: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { code: "parse-failed" };
  }
  const notebook = record(parsed);
  if (
    notebook.nbformat !== 4 ||
    !Array.isArray(notebook.cells) ||
    notebook.cells.length > MAX_CELLS
  )
    return { code: "notebook-unsupported" };
  const metadata = record(notebook.metadata);
  const kernelspec = record(metadata.kernelspec);
  const explicit = [record(metadata.language_info).name, kernelspec.language].find(
    (value): value is string => typeof value === "string" && value !== "",
  );
  const kernelName = typeof kernelspec.name === "string" ? kernelspec.name.toLowerCase() : "";
  // ipykernel names its kernel "python3"; IJulia writes "julia-<spec>-<debug>-<major>.<minor>".
  const language =
    (
      explicit ??
      (kernelName === "python3" ? "python" : /^julia(?:-|$)/.test(kernelName) ? "julia" : "")
    )
      .replaceAll(/[^a-z\d+#-]/gi, "")
      .slice(0, 40) || "text";
  const cells: Array<NotebookCell> = [];
  for (const value of notebook.cells) {
    const cell = record(value);
    const groups = Array.from(
      notebookOutputGroups(Array.isArray(cell.outputs) ? cell.outputs : [], notebookText),
    );
    if (groups.length > MAX_OUTPUTS) return { code: "notebook-too-many-outputs" };
    const images =
      cell.cell_type === "markdown"
        ? notebookAttachedImages(cell.attachments, base64Fits)
        : undefined;
    cells.push({
      kind: cell.cell_type === "markdown" ? "markdown" : cell.cell_type === "code" ? "code" : "raw",
      source: notebookText(cell.source),
      ...(images === undefined ? {} : { images: Object.fromEntries(images) }),
      outputs: groups
        .map((group) =>
          group.kind === "stream"
            ? { kind: "text" as const, text: terminalOutputPlainText(group.text) }
            : notebookOutput(group.output),
        )
        .filter((output) => output.text.trim().length > 0),
    });
  }
  return { language, cells };
}

let lastNotebook: {
  readonly text: string;
  readonly result: ReturnType<typeof readNotebook>;
} | null = null;
const parseNotebook = (text: string) => {
  if (lastNotebook?.text !== text) lastNotebook = { text, result: readNotebook(text) };
  return lastNotebook.result;
};

const FORMAT_TO_EXTENSION = new Map<string, string>();
for (const [extension, format] of Object.entries(EXTENSION_TO_FILE_FORMAT)) {
  if (format && !FORMAT_TO_EXTENSION.has(format)) FORMAT_TO_EXTENSION.set(format, extension);
}

const cellFileName = (kind: "code" | "raw", language: string) => {
  if (kind !== "code") return "cell.txt";
  const normalized = language.toLowerCase();
  if (/^c\+\+\d*$/.test(normalized)) return "cell.cpp";
  if (normalized === "c#") return "cell.cs";
  if (normalized === "f#") return "cell.fs";
  return `cell.${FORMAT_TO_EXTENSION.get(normalized) ?? normalized}`;
};

const NotebookPreviewMessage = UiSchema.TaggedEnum({
  PressedShowMoreCells: {},
  FailedOutputImage: { src: Schema.String },
});

export const NotebookPreview = Html.component({
  name: "NotebookPreview",
  props: Schema.Struct({
    text: Schema.String,
    sizeBytes: Schema.Number,
    theme: Schema.Literals(["dark", "light"]),
  }),
  // Images the browser could not draw; their outputs show their text instead.
  model: Schema.Struct({ visible: Schema.Number, failedImages: Schema.Array(Schema.String) }),
  message: NotebookPreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ visible: PAGE, failedImages: [] }),
  update: {
    PressedShowMoreCells: ($) => $.evolve({ visible: (visible) => visible + PAGE }),
    FailedOutputImage: ($, { src }) =>
      $.evolve({
        failedImages: (failed) => (failed.includes(src) ? failed : [...failed, src]),
      }),
  },
  view: (h, model) => {
    const props = h.props;
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    const notebook = parseNotebook(props.text);
    if ("code" in notebook) {
      return SurfaceFailure(h, m, previewFailureText(m, { message: "", code: notebook.code }));
    }
    const count = notebook.cells.length;
    const remaining = count - model.visible;
    const format = new Intl.NumberFormat(locale);
    const cellLabel = (index: number) => m(msg`Cell ${{ number: String(index + 1) }}`);
    return h.div.class("flex min-h-0 flex-1 flex-col").children(
      h.div
        .attr("role", "status")
        .class("border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums")
        .children(
          `${m(
            msg`${plural({ count }, { one: part`${{ formatted: format.format(count) }} cell`, other: part`${{ formatted: format.format(count) }} cells` })}`,
          )} · ${notebook.language} · ${props.sizeBytes === 0 ? m(msg("0 bytes")) : formatAttachmentSize(props.sizeBytes, m, locale)}`,
        ),
      SurfaceNotice(h, m(msg("Saved outputs only. Code is never executed."))),
      h.div.class("min-h-0 flex-1 overflow-auto").children(
        h.div
          .attr("tabindex", "-1")
          .attr("aria-keyshortcuts", "Space Shift+Space")
          .class("min-h-full outline-none")
          .children(
            h.div.class("mx-auto max-w-4xl space-y-5 px-5 py-6").children(
              notebook.cells.slice(0, model.visible).map((cell, index) =>
                h.section
                  .key(`cell${index}`)
                  .attr("aria-label", cellLabel(index))
                  .class("min-w-0 overflow-clip rounded-md border border-border/60")
                  .children(
                    h.div
                      .class(
                        "border-b border-border/60 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground",
                      )
                      .children(
                        `${cell.kind === "code" ? notebook.language : cell.kind} · ${index + 1}`,
                      ),
                    cell.kind === "markdown"
                      ? ChatMarkdown(h, {
                          key: "markdown",
                          props: {
                            markdown: cell.source,
                            theme: props.theme,
                            className: "t3-words-markdown t3-chat-markdown px-4 py-3",
                            findText: false,
                            // apps/web draws a notebook cell with no thread, so no mention chips.
                            mentionKinds: "none",
                            // Saved notebooks must not load URLs or turn authored links into app actions.
                            inert: true,
                            ...(cell.images === undefined ? {} : { attachedImages: cell.images }),
                          },
                        })
                      : cell.source.trim()
                        ? h.div
                            .class(
                              "t3-pierre-diff flex min-h-0 flex-col overflow-auto outline-none",
                            )
                            .onMount(
                              RenderPierreFile({
                                fileName: cellFileName(cell.kind, notebook.language),
                                contents: cell.source,
                                theme: props.theme,
                                wrap: false,
                                maxHeight: 360,
                              }),
                            )
                        : null,
                    cell.outputs.map((output, outputIndex) =>
                      h.div
                        .key(`out${outputIndex}`)
                        .class("box-content border-t border-border/60")
                        .children(
                          output.kind === "html"
                            ? h.iframe.class("block h-20 w-full border-0").onMount(
                                MountNotebookOutputFrame({
                                  html: output.text,
                                  title: m(msg`Cell ${{ number: String(index + 1) }} HTML output`),
                                  theme: props.theme,
                                }),
                              )
                            : output.kind === "image" &&
                                !(
                                  model.failedImages.includes(output.text) &&
                                  output.fallback?.trim()
                                )
                              ? h.img
                                  .attr("src", output.text)
                                  .attr("alt", m(msg`Cell ${{ number: String(index + 1) }} output`))
                                  .attr("loading", "lazy")
                                  .class("max-h-96 max-w-full p-4 object-contain")
                                  .on(
                                    "error",
                                    NotebookPreviewMessage.FailedOutputImage({ src: output.text }),
                                  )
                              : h.pre
                                  .class(
                                    "overflow-x-auto p-4 text-xs whitespace-pre-wrap break-words",
                                  )
                                  .children(
                                    output.kind === "image" ? (output.fallback ?? "") : output.text,
                                  ),
                        ),
                    ),
                  ),
              ),
              count === 0
                ? h.p
                    .class("text-sm text-muted-foreground")
                    .children(m(msg("This notebook is empty.")))
                : null,
              remaining > 0
                ? h.div.class("select-none").children(
                    Button(h, {
                      variant: "outline",
                      size: "sm",
                      onPress: NotebookPreviewMessage.PressedShowMoreCells(),
                    }).children(
                      m(
                        msg`${plural({ count: remaining }, { one: part`Show more cells (${{ count: remaining }} remaining)`, other: part`Show more cells (${{ count: remaining }} remaining)` })}`,
                      ),
                    ),
                  )
                : null,
            ),
          ),
      ),
    );
  },
});
