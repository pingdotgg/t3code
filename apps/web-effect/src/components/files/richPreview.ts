import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { isWorkspaceFontPreviewPath } from "@t3tools/shared/filePreview";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// apps/web's table, notebook and font previews, for the file kinds their shared parsers cover.

/** A file shown rendered by default, with a source toggle, as apps/web's preview modes. */
export type RenderedKind = "markdown" | "table" | "notebook";

export const renderedKindOf = (path: string, markdown: boolean): RenderedKind | null =>
  markdown
    ? "markdown"
    : filePreviewDelimiter({ name: path }) !== null
      ? "table"
      : /\.ipynb$/i.test(path)
        ? "notebook"
        : null;

export const isFontPath = (path: string) => isWorkspaceFontPreviewPath(path.toLowerCase());

/** apps/web's preview-mode toggle labels. */
export const renderedToggleLabel = (m: Messages, kind: RenderedKind, rendered: boolean) =>
  kind === "table"
    ? rendered
      ? m(msg("Show source"))
      : m(msg("Show table"))
    : kind === "notebook"
      ? rendered
        ? m(msg("Show source"))
        : m(msg("Show notebook"))
      : rendered
        ? m(msg("Show markdown source"))
        : m(msg("Show rendered markdown"));

const TABLE_LIMITS = { maxRows: 1000, maxColumns: 50, maxCellLength: 2000 };

let lastTable: {
  readonly key: string;
  readonly result: ReturnType<typeof parseDelimitedPreview>;
} | null = null;
const parseTable = (path: string, text: string) => {
  const key = `${path}\0${text}`;
  if (lastTable?.key === key) return lastTable.result;
  const delimiter = filePreviewDelimiter({ name: path }) ?? ",";
  const result = parseDelimitedPreview(text, delimiter, TABLE_LIMITS);
  lastTable = { key, result };
  return result;
};

/** A CSV or TSV file as a table: its first row as the header, as apps/web's table preview. */
export function DelimitedTable<M>(h: Html.H<M>, m: Messages, path: string, text: string) {
  const { rows, truncated } = parseTable(path, text);
  const [head = [], ...body] = rows;
  const columns = Math.max(head.length, ...body.map((row) => row.length));
  const cells = (row: ReadonlyArray<string>) =>
    Array.from({ length: columns }, (_, index) => row[index] ?? "");
  return h.div
    .attr("aria-label", m(msg("Table preview")))
    .class("min-h-0 flex-1 overflow-auto bg-background")
    .children(
      h.table.class("min-w-full border-collapse text-xs").children(
        h.thead
          .class("sticky top-0 z-10 bg-muted")
          .children(
            h.tr.children(
              cells(head).map((cell, index) =>
                h.th
                  .key(`h${index}`)
                  .attr("scope", "col")
                  .class(
                    "max-w-80 truncate border-b border-r border-border px-2 py-1.5 text-left font-medium text-foreground",
                  )
                  .children(cell),
              ),
            ),
          ),
        h.tbody.children(
          body.map((row, rowIndex) =>
            h.tr.key(`r${rowIndex}`).children(
              cells(row).map((cell, index) =>
                h.td
                  .key(`c${index}`)
                  .class(
                    "max-w-80 truncate border-b border-r border-border/60 px-2 py-1 font-mono text-foreground",
                  )
                  .attr("title", cell.length > 40 ? cell : undefined)
                  .children(cell),
              ),
            ),
          ),
        ),
      ),
      truncated
        ? h.p
            .class("px-3 py-2 text-xs text-muted-foreground")
            .children(
              m(
                msg`Showing the first ${{ rows: TABLE_LIMITS.maxRows }} rows and ${{ columns: TABLE_LIMITS.maxColumns }} columns.`,
              ),
            )
        : null,
    );
}

type NotebookOutput =
  | { readonly kind: "text"; readonly text: string; readonly error: boolean }
  | { readonly kind: "image"; readonly src: string };

interface NotebookCell {
  readonly type: "markdown" | "code" | "raw";
  readonly source: string;
  readonly outputs: ReadonlyArray<NotebookOutput>;
}

const textOf = (value: unknown): string =>
  typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.filter((part): part is string => typeof part === "string").join("")
      : "";

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif"] as const;

function notebookOutput(raw: unknown): NotebookOutput | null {
  const output = record(raw);
  if (output.output_type === "stream") {
    return { kind: "text", text: textOf(output.text), error: output.name === "stderr" };
  }
  if (output.output_type === "error") {
    const trace = textOf(output.traceback).replace(/\u001b\[[0-9;]*m/g, "");
    return {
      kind: "text",
      text: trace || `${textOf(output.ename)}: ${textOf(output.evalue)}`,
      error: true,
    };
  }
  const data = record(output.data);
  for (const type of IMAGE_TYPES) {
    const image = textOf(data[type]).replace(/\s/g, "");
    if (image !== "") return { kind: "image", src: `data:${type};base64,${image}` };
  }
  const plain = textOf(data["text/plain"]);
  return plain === "" ? null : { kind: "text", text: plain, error: false };
}

let lastNotebook: {
  readonly text: string;
  readonly cells: ReadonlyArray<NotebookCell> | null;
} | null = null;

/** A Jupyter notebook's cells, or null when the file is not one; the last parse is reused. */
export function parseNotebook(text: string): ReadonlyArray<NotebookCell> | null {
  if (lastNotebook?.text === text) return lastNotebook.cells;
  const cells = readNotebook(text);
  lastNotebook = { text, cells };
  return cells;
}

function readNotebook(text: string): ReadonlyArray<NotebookCell> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const cells = record(parsed).cells;
  if (!Array.isArray(cells)) return null;
  return cells.map((raw) => {
    const cell = record(raw);
    const type =
      cell.cell_type === "markdown" || cell.cell_type === "raw" ? cell.cell_type : "code";
    return {
      type,
      source: textOf(cell.source),
      outputs: Array.isArray(cell.outputs)
        ? cell.outputs.flatMap((output) => notebookOutput(output) ?? [])
        : [],
    };
  });
}

/**
 * A notebook's cells in order: Markdown and code as their source, then each code cell's text
 * and image outputs. A saved notebook never loads URLs or runs its HTML outputs here.
 */
export function NotebookView<M>(h: Html.H<M>, m: Messages, cells: ReadonlyArray<NotebookCell>) {
  return h.div
    .attr("aria-label", m(msg("Notebook preview")))
    .class(
      "scrollbar-gutter-both flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto bg-background p-4",
    )
    .children(
      cells.length === 0
        ? h.p.class("text-xs text-muted-foreground").children(m(msg("This notebook is empty.")))
        : cells.map((cell, index) =>
            h.div
              .key(`cell${index}`)
              .class("flex flex-col gap-1.5")
              .children(
                h.pre
                  .class(
                    cell.type === "markdown"
                      ? "whitespace-pre-wrap text-sm leading-relaxed text-foreground"
                      : "overflow-x-auto rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-[12px] leading-[18px] text-foreground",
                  )
                  .children(cell.source),
                cell.outputs.map((output, outputIndex) =>
                  output.kind === "image"
                    ? h.img
                        .key(`out${outputIndex}`)
                        .attr("src", output.src)
                        .attr("alt", m(msg`Cell ${{ number: String(index + 1) }} output`))
                        .class("max-w-full self-start rounded-sm bg-white")
                    : h.pre
                        .key(`out${outputIndex}`)
                        .class(
                          "max-h-80 overflow-auto px-3 font-mono text-[12px] leading-[18px] whitespace-pre-wrap",
                          output.error ? "text-error" : "text-muted-foreground",
                        )
                        .children(output.text),
                ),
              ),
          ),
    );
}

const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 !?&@#%(){}[]";

const fontFamilyFor = (url: string) => {
  let hash = 0;
  for (let index = 0; index < url.length; index += 1) {
    hash = (Math.imul(hash, 31) + url.charCodeAt(index)) | 0;
  }
  return `t3-file-preview-${(hash >>> 0).toString(36)}`;
};

// The face is registered with the document while the specimen shows, so the page's own CSS
// needs no rule for it.
const MountFontFace = Mount.make(
  "FontFace",
  { args: { url: Schema.String, family: Schema.String } },
  (_node: HTMLDivElement, initial) =>
    Effect.sync(() => {
      const face = new FontFace(initial.family, `url("${initial.url.replace(/["\\]/g, "\\$&")}")`);
      document.fonts.add(face);
      void face.load().catch(() => undefined);
      return face;
    }).pipe(
      Effect.flatMap((face) =>
        Effect.never.pipe(Effect.ensuring(Effect.sync(() => document.fonts.delete(face)))),
      ),
    ),
);

/** apps/web's font specimen: the alphabet and a sample line at several sizes. */
export function FontSpecimen<M>(h: Html.H<M>, m: Messages, url: string) {
  const family = fontFamilyFor(url);
  const sample = m(msg("The quick brown fox jumps over the lazy dog."));
  return h.div
    .attr("aria-label", m(msg("Font preview")))
    .class(
      "min-h-0 flex-1 overflow-auto bg-background p-8 text-foreground [overflow-wrap:anywhere]",
    )
    .children(
      h.div
        .key(`font:${url}`)
        .attr("style", `font-family:"${family}"`)
        .onMount(MountFontFace({ url, family }))
        .children(
          h.h1.class("text-[40px] font-normal").children(m(msg("Font preview"))),
          h.p.class("text-2xl leading-snug").children(GLYPHS),
          [12, 16, 24, 40, 64].map((size) =>
            h.p
              .key(`s${size}`)
              .class("mt-4 leading-snug")
              .attr("style", `font-size:${size}px`)
              .children(
                h.small
                  .class("mb-2 block font-mono text-xs text-muted-foreground")
                  .attr("style", "font-family:ui-monospace,monospace")
                  .children(`${size} px`),
                sample,
              ),
          ),
        ),
    );
}
