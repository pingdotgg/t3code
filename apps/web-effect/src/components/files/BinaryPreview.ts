import { Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { ARCHIVE_MAX_BYTES } from "@t3tools/client-runtime/zip/bounded-zip";
import {
  decodeFilePreviewText,
  filePreviewKind,
  hostPreviewMimeTypeFromExtension,
} from "@t3tools/shared/filePreview";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronLeft, ChevronRight, File, Folder } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import { Button, LucideIcon, type LucideIconNode, NativeSelect } from "../../ui/index.ts";
import {
  PasswordPrompt,
  PreviewFailure,
  previewFailureText,
  SurfaceFailure,
  SurfaceLoading,
  SurfaceNotice,
} from "./previewShared.ts";

// apps/web's archive and SQLite preview (BinaryViewer). The worker is apps/web's own.

const SQLITE_PAGE_SIZE = 50;
const TIMEOUT_CODE = "binary-timeout";
const VIEWER_CODE = "binary-viewer";

const ArchiveEntry = Schema.Struct({
  path: Schema.String,
  size: Schema.Number,
  modified: Schema.NullOr(Schema.String),
  directory: Schema.Boolean,
});
type ArchiveEntry = typeof ArchiveEntry.Type;

const Table = Schema.Struct({ name: Schema.String, count: Schema.Number });

const Rows = Schema.Struct({
  table: Schema.String,
  page: Schema.Number,
  columns: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Array(Schema.String)),
});

const EntryView = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("image"), url: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String, truncated: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("unsupported") }),
]);
type EntryView = typeof EntryView.Type;

const WorkerRequest = Schema.Union([
  Schema.Struct({ type: Schema.Literal("unlock"), password: Schema.String }),
  Schema.Struct({ type: Schema.Literal("entry"), path: Schema.String }),
  Schema.Struct({ type: Schema.Literal("rows"), table: Schema.String, page: Schema.Number }),
]);
type WorkerRequest = typeof WorkerRequest.Type;

type WorkerResult =
  | { readonly type: "password"; readonly incorrect: boolean }
  | ({ readonly type: "error" } & PreviewFailure)
  | { readonly type: "archive"; readonly entries: ReadonlyArray<ArchiveEntry> }
  | { readonly type: "entry"; readonly path: string; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly type: "sqlite"; readonly tables: ReadonlyArray<typeof Table.Type> }
  | ({ readonly type: "rows" } & typeof Rows.Type);

export const BinaryPreviewProps = Schema.Struct({
  url: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["archive", "sqlite"]),
  theme: Schema.Literals(["dark", "light"]),
});

/** What the view asks of the worker: post a request, or drop the entry it is reading. */
const WorkerAsk = UiSchema.TaggedEnum({
  Post: { request: WorkerRequest },
  DismissEntry: {},
});

const BinaryPreviewModel = Schema.Struct({
  sizeBytes: Schema.NullOr(Schema.Number),
  archive: Schema.NullOr(Schema.Array(ArchiveEntry)),
  tables: Schema.NullOr(Schema.Array(Table)),
  rows: Schema.NullOr(Rows),
  entry: Schema.NullOr(Schema.Struct({ path: Schema.String, view: EntryView })),
  folder: Schema.String,
  selectedPath: Schema.NullOr(Schema.String),
  selectedTable: Schema.String,
  page: Schema.Number,
  busy: Schema.Boolean,
  incorrectPassword: Schema.NullOr(Schema.Boolean),
  error: Schema.NullOr(PreviewFailure),
  /** An ask of the worker, until its mount reports it handled. */
  workerAsk: Schema.NullOr(Schema.Struct({ seq: Schema.Number, ask: WorkerAsk })),
  /** The last `seq` given to an ask. */
  workerSeq: Schema.Number,
  attempt: Schema.Number,
});
type BinaryPreviewModel = typeof BinaryPreviewModel.Type;

const BinaryPreviewMessage = UiSchema.TaggedEnum({
  HandledWorkerAsk: { seq: Schema.Number },
  LoadedFile: { sizeBytes: Schema.Number },
  RequestedPassword: { incorrect: Schema.Boolean },
  FailedPreview: { failure: PreviewFailure },
  ReceivedArchive: { entries: Schema.Array(ArchiveEntry) },
  ReceivedDatabase: { tables: Schema.Array(Table) },
  ReceivedRows: { rows: Rows },
  ReceivedEntry: { path: Schema.String, view: EntryView },
  SubmittedPassword: { password: Schema.String },
  PressedBack: {},
  OpenedFolder: { path: Schema.String },
  OpenedEntry: { path: Schema.String, entryPath: Schema.String },
  PickedTable: { name: Schema.String },
  PressedPreviousRows: {},
  PressedNextRows: {},
  PressedRetry: {},
});
type BinaryPreviewMessage = typeof BinaryPreviewMessage.Type;

const initialModel = (attempt: number): BinaryPreviewModel => ({
  sizeBytes: null,
  archive: null,
  tables: null,
  rows: null,
  entry: null,
  folder: "",
  selectedPath: null,
  selectedTable: "",
  page: 0,
  busy: true,
  incorrectPassword: null,
  error: null,
  workerAsk: null,
  workerSeq: 0,
  attempt,
});

class PreviewReadError extends Schema.TaggedError<PreviewReadError>()("PreviewReadError", {
  code: Schema.String,
}) {}

async function readBinaryBytes(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new PreviewReadError({ code: "file-load-failed" });
  if (Number(response.headers.get("content-length")) > ARCHIVE_MAX_BYTES)
    throw new PreviewReadError({ code: "file-too-large" });
  const reader = response.body?.getReader();
  if (!reader) throw new PreviewReadError({ code: "file-unavailable" });
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > ARCHIVE_MAX_BYTES) throw new PreviewReadError({ code: "file-too-large" });
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return new Blob(chunks).arrayBuffer();
}

/** apps/web's `archiveImageUrl`: SVG as a data: URL (opaque origin), others as a blob: URL. */
function archiveImageUrl(path: string, bytes: Uint8Array<ArrayBuffer>) {
  const mimeType =
    hostPreviewMimeTypeFromExtension(path.slice(path.lastIndexOf("."))) ??
    "application/octet-stream";
  if (mimeType === "image/svg+xml") {
    return { url: `data:${mimeType};base64,${Base64.encode(bytes)}`, revoke: () => undefined };
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  return { url, revoke: () => URL.revokeObjectURL(url) };
}

/** The entry as apps/web's ArchiveFile shows it: an image, UTF-8 text, or nothing. */
function entryView(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
): {
  readonly view: EntryView;
  readonly revoke: () => void;
} {
  const kind = filePreviewKind({ name: path });
  if (kind === "image") {
    const image = archiveImageUrl(path, bytes);
    return { view: { kind: "image", url: image.url }, revoke: image.revoke };
  }
  const none = { view: { kind: "unsupported" } as const, revoke: () => undefined };
  if (!["text", "markdown", "html", "mermaid", "unsupported"].includes(kind)) return none;
  try {
    const text = decodeFilePreviewText(bytes);
    return {
      view: { kind: "text", text: text.text, truncated: text.truncated },
      revoke: () => undefined,
    };
  } catch {
    return none;
  }
}

const isPreviewReadError = Schema.is(PreviewReadError);

const failureOf = (cause: unknown): PreviewFailure =>
  isPreviewReadError(cause)
    ? { code: cause.code, message: cause.code }
    : cause instanceof Error && cause.message.length > 0
      ? { message: cause.message }
      : { code: "read-failed", message: "read-failed" };

interface WorkerArgs {
  readonly url: string;
  readonly name: string;
  readonly kind: "archive" | "sqlite";
}

/** Downloads the file into apps/web's preview worker and maps its replies to messages. */
function openBinaryWorker(args: WorkerArgs, emit: (message: BinaryPreviewMessage) => void) {
  const controller = new AbortController();
  let worker: Worker | null = new Worker(
    new URL("../../../../web/src/components/files/binaryPreview.worker.ts", import.meta.url),
    { type: "module" },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revokeImage = () => {};
  // The worker answers entry requests in order; replies to members the user left are dropped.
  const entryReplies = { pending: 0, dismissed: 0 };
  const stop = () => {
    controller.abort();
    worker?.terminate();
    worker = null;
    clearTimeout(timer);
  };
  const fail = (failure: PreviewFailure) => {
    if (controller.signal.aborted) return;
    stop();
    emit(BinaryPreviewMessage.FailedPreview({ failure }));
  };
  const startTimer = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => fail({ code: TIMEOUT_CODE, message: TIMEOUT_CODE }), ms);
  };
  startTimer(30_000);
  worker.addEventListener("error", () => fail({ code: VIEWER_CODE, message: VIEWER_CODE }));
  worker.addEventListener("message", (event: MessageEvent<WorkerResult>) => {
    if (controller.signal.aborted) return;
    const result = event.data;
    if (entryReplies.pending > 0 && (result.type === "entry" || result.type === "error")) {
      entryReplies.pending -= 1;
      if (entryReplies.dismissed > 0) {
        entryReplies.dismissed -= 1;
        return;
      }
    }
    clearTimeout(timer);
    if (result.type === "password") {
      emit(BinaryPreviewMessage.RequestedPassword({ incorrect: result.incorrect }));
    } else if (result.type === "error") {
      const { type: _type, ...failure } = result;
      emit(BinaryPreviewMessage.FailedPreview({ failure }));
    } else if (result.type === "archive") {
      emit(BinaryPreviewMessage.ReceivedArchive({ entries: result.entries }));
    } else if (result.type === "sqlite") {
      emit(BinaryPreviewMessage.ReceivedDatabase({ tables: result.tables }));
    } else if (result.type === "rows") {
      const { type: _type, ...rows } = result;
      emit(BinaryPreviewMessage.ReceivedRows({ rows }));
    } else {
      revokeImage();
      const opened = entryView(result.path, result.bytes);
      revokeImage = opened.revoke;
      emit(BinaryPreviewMessage.ReceivedEntry({ path: result.path, view: opened.view }));
    }
  });
  void readBinaryBytes(args.url, controller.signal)
    .then((bytes) => {
      if (controller.signal.aborted || worker === null) return;
      emit(BinaryPreviewMessage.LoadedFile({ sizeBytes: bytes.byteLength }));
      worker.postMessage({ type: "open", name: args.name, kind: args.kind, bytes }, [bytes]);
    })
    .catch((cause: unknown) => fail(failureOf(cause)));
  return {
    post: (request: WorkerRequest) => {
      if (worker === null) return;
      startTimer(15_000);
      if (request.type === "entry") entryReplies.pending += 1;
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Worker takes no target origin.
      worker.postMessage(request);
    },
    dismissEntry: () => {
      if (entryReplies.pending <= entryReplies.dismissed) return;
      entryReplies.dismissed += 1;
      clearTimeout(timer);
    },
    closeEntry: () => {
      revokeImage();
      revokeImage = () => {};
    },
    close: () => {
      stop();
      revokeImage();
    },
  };
}

/** apps/web's BinaryViewer worker lifecycle: posts each new request; terminates on unmount. */
const MountBinaryWorker = Mount.makeStream(
  "BinaryWorker",
  {
    args: {
      url: Schema.String,
      name: Schema.String,
      kind: Schema.Literals(["archive", "sqlite"]),
      /** Acted on once per `seq`; one pending when the worker opens belonged to an earlier one. */
      ask: Schema.NullOr(Schema.Struct({ seq: Schema.Number, ask: WorkerAsk })),
      entryOpen: Schema.Boolean,
    },
  },
  (_node: HTMLDivElement, initial, changes) =>
    Stream.callback<BinaryPreviewMessage>((queue) =>
      Effect.gen(function* () {
        const worker = yield* Effect.acquireRelease(
          Effect.sync(() =>
            openBinaryWorker(initial, (message) => Queue.offerUnsafe(queue, message)),
          ),
          (opened) => Effect.sync(opened.close),
        );
        let handledSeq = initial.ask?.seq ?? 0;
        if (initial.ask !== null) {
          Queue.offerUnsafe(queue, BinaryPreviewMessage.HandledWorkerAsk({ seq: handledSeq }));
        }
        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            if (!args.entryOpen) worker.closeEntry();
            if (args.ask === null || args.ask.seq === handledSeq) return;
            handledSeq = args.ask.seq;
            WorkerAsk.match(args.ask.ask, {
              Post: ({ request }) => worker.post(request),
              DismissEntry: () => worker.dismissEntry(),
            });
            Queue.offerUnsafe(queue, BinaryPreviewMessage.HandledWorkerAsk({ seq: handledSeq }));
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

const askWorker = (model: BinaryPreviewModel, ask: typeof WorkerAsk.Type) => ({
  workerAsk: { seq: model.workerSeq + 1, ask },
  workerSeq: model.workerSeq + 1,
});

const send = (model: BinaryPreviewModel, request: WorkerRequest) => ({
  busy: true,
  error: null,
  ...askWorker(model, WorkerAsk.Post({ request })),
});

const errorText = (m: M, failure: PreviewFailure) =>
  failure.code === TIMEOUT_CODE
    ? m(msg("This file took too long to preview. Close it and try again."))
    : failure.code === VIEWER_CODE
      ? m(msg("Could not load the file viewer. Close it and try again."))
      : previewFailureText(m, failure);

/** apps/web's archive dates: zone-less ZIP times format in UTC to keep their calendar date. */
const formatModified = (modified: string | null, locale: string) => {
  if (!modified) return "-";
  const wallClock = !modified.endsWith("Z");
  const date = new Date(wallClock ? `${modified}Z` : modified);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleDateString(locale, wallClock ? { timeZone: "UTC" } : undefined);
};

let collator: Intl.Collator | undefined;
const compareRows = (
  a: { readonly path: string; readonly directory: boolean },
  b: { readonly path: string; readonly directory: boolean },
) => {
  if (a.directory !== b.directory) return a.directory ? -1 : 1;
  collator ??= new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return collator.compare(a.path, b.path);
};

interface FolderRow {
  path: string;
  entryPath: string;
  directory: boolean;
  size: number;
  modified: string | null;
}

/** The current folder's rows, with directories summing their contents' sizes, as apps/web. */
function folderRows(entries: ReadonlyArray<ArchiveEntry>, folder: string) {
  const children = new Map<string, FolderRow>();
  for (const item of entries) {
    const memberPath = item.directory ? `${item.path}/` : item.path;
    const name = memberPath
      .split("/")
      .filter(
        (segment, index, segments) => segment && (segment !== "." || index === segments.length - 1),
      )
      .join("/");
    if (!name.startsWith(folder)) continue;
    const rest = name.slice(folder.length);
    if (!rest) continue;
    const slash = rest.indexOf("/");
    const path = slash < 0 ? name : `${folder}${rest.slice(0, slash)}`;
    const directory = slash >= 0 || item.directory;
    // Files stay keyed by their raw name so `/a.txt` and `a.txt` remain two openable rows.
    const key = directory ? `d:${path}` : `f:${item.path}`;
    const previous = children.get(key);
    if (previous && directory) {
      previous.size += item.size;
      if (slash < 0 && item.directory) previous.modified = item.modified;
    } else {
      children.set(key, {
        path,
        entryPath: item.path,
        directory,
        size: item.size,
        modified: item.modified,
      });
    }
  }
  return [...children.values()].sort(compareRows);
}

export const BinaryPreview = Html.component({
  name: "BinaryPreview",
  props: BinaryPreviewProps,
  model: BinaryPreviewModel,
  message: BinaryPreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) => $.set(initialModel(0)),
  update: {
    HandledWorkerAsk: ($, { seq }) =>
      $.model.workerAsk?.seq === seq ? $.evolve({ workerAsk: null }) : $,
    LoadedFile: ($, { sizeBytes }) => $.evolve({ sizeBytes }),
    RequestedPassword: ($, { incorrect }) =>
      $.evolve({ busy: false, incorrectPassword: incorrect }),
    FailedPreview: ($, { failure }) => $.evolve({ busy: false, error: failure }),
    ReceivedArchive: ($, { entries }) => $.evolve({ busy: false, archive: entries }),
    ReceivedDatabase: ($, { tables }) => {
      const first = tables[0];
      return first === undefined
        ? $.evolve({ busy: false, tables })
        : $.evolve({
            tables,
            selectedTable: first.name,
            ...send($.model, { type: "rows", table: first.name, page: 0 }),
          });
    },
    ReceivedRows: ($, { rows }) => $.evolve({ busy: false, rows }),
    ReceivedEntry: ($, { path, view }) => $.evolve({ busy: false, entry: { path, view } }),
    SubmittedPassword: ($, { password }) =>
      $.evolve({ incorrectPassword: null, ...send($.model, { type: "unlock", password }) }),
    PressedBack: ($) =>
      $.model.selectedPath !== null
        ? $.evolve({
            error: null,
            entry: null,
            selectedPath: null,
            ...($.model.busy
              ? { busy: false, ...askWorker($.model, WorkerAsk.DismissEntry()) }
              : {}),
          })
        : $.evolve({
            error: null,
            entry: null,
            folder: $.model.folder.replace(/(?:[^/]+)?\/$/, ""),
          }),
    OpenedFolder: ($, { path }) => $.evolve({ folder: `${path}/` }),
    OpenedEntry: ($, { path, entryPath }) =>
      $.evolve({
        selectedPath: path,
        entry: null,
        ...send($.model, { type: "entry", path: entryPath }),
      }),
    PickedTable: ($, { name }) =>
      $.model.busy
        ? $
        : $.evolve({
            selectedTable: name,
            page: 0,
            rows: null,
            ...send($.model, { type: "rows", table: name, page: 0 }),
          }),
    PressedPreviousRows: ($) => {
      const page = $.model.page - 1;
      return $.model.busy || page < 0
        ? $
        : $.evolve({
            page,
            rows: null,
            ...send($.model, { type: "rows", table: $.model.selectedTable, page }),
          });
    },
    PressedNextRows: ($) => {
      const page = $.model.page + 1;
      return $.model.busy
        ? $
        : $.evolve({
            page,
            rows: null,
            ...send($.model, { type: "rows", table: $.model.selectedTable, page }),
          });
    },
    PressedRetry: ($) => $.set(initialModel($.model.attempt + 1)),
  },
  view: (h, model) => {
    const props = h.props;
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    const numbers = new Intl.NumberFormat(locale);
    const icon = (node: LucideIconNode, className = "size-3.5") =>
      LucideIcon(h, node, { size: 14 }).attr("class", `pointer-events-none ${className}`);
    const rowsLabel = (value: number) =>
      m(
        msg`${plural({ count: value }, { one: part`${{ formatted: numbers.format(value) }} row`, other: part`${{ formatted: numbers.format(value) }} rows` })}`,
      );
    const sizeDetails =
      model.sizeBytes !== null ? ` · ${formatAttachmentSize(model.sizeBytes, m)}` : "";
    const navButton = (
      label: string,
      disabled: boolean,
      onPress: BinaryPreviewMessage,
      node: LucideIconNode,
    ) =>
      Button(h, { variant: "ghost", size: "icon-xs", disabled, onPress })
        .attr("aria-label", label)
        .attr("title", label)
        .children(icon(node));

    const archive = model.archive;
    const rows = archive === null ? [] : folderRows(archive, model.folder);
    const archiveBar =
      archive === null
        ? null
        : h.div
            .class("flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-xs")
            .children(
              navButton(
                model.selectedPath !== null ? m(msg("Back to archive")) : m(msg("Parent folder")),
                model.selectedPath === null && model.folder === "",
                BinaryPreviewMessage.PressedBack(),
                ChevronLeft,
              ),
              h.span
                .class("min-w-0 flex-1 truncate")
                .children(model.selectedPath ?? (model.folder || m(msg("Archive contents")))),
              h.span
                .class("shrink-0 text-muted-foreground")
                .children(
                  `${m(
                    msg`${plural({ count: archive.length }, { one: part`${{ formatted: numbers.format(archive.length) }} entry`, other: part`${{ formatted: numbers.format(archive.length) }} entries` })}`,
                  )}${sizeDetails}`,
                ),
            );

    const table = model.tables?.find((item) => item.name === model.selectedTable);
    const tableBar =
      model.tables === null || table === undefined
        ? null
        : [
            h.div
              .key("table-bar")
              .class(
                "flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-3 py-1 text-xs",
              )
              .children(
                h.div.class("min-w-32 flex-1").children(
                  NativeSelect(h, {
                    label: m(msg({ context: "noun, database table picker" })`Table`),
                    value: model.selectedTable,
                    size: "compact",
                    disabled: model.busy,
                    options: model.tables.map((item) => ({
                      value: item.name,
                      label: `${item.name} (${rowsLabel(item.count)})`,
                    })),
                    onChange: (name) => BinaryPreviewMessage.PickedTable({ name }),
                  }).attr("aria-busy", model.busy ? "true" : undefined),
                ),
                navButton(
                  m(msg("Previous rows")),
                  model.busy || model.page === 0,
                  BinaryPreviewMessage.PressedPreviousRows(),
                  ChevronLeft,
                ),
                h.span
                  .class("shrink-0 tabular-nums")
                  .attr("aria-live", "polite")
                  .children(
                    table.count === 0
                      ? m(msg("0 rows"))
                      : m(
                          msg`${{ start: numbers.format(model.page * SQLITE_PAGE_SIZE + 1) }}–${{
                            end: numbers.format(
                              Math.min(table.count, (model.page + 1) * SQLITE_PAGE_SIZE),
                            ),
                          }} of ${{ total: numbers.format(table.count) }}`,
                        ),
                  ),
                navButton(
                  m(msg("Next rows")),
                  model.busy || (model.page + 1) * SQLITE_PAGE_SIZE >= table.count,
                  BinaryPreviewMessage.PressedNextRows(),
                  ChevronRight,
                ),
              ),
            h.div
              .key("table-status")
              .attr("role", "status")
              .class(
                "border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums",
              )
              .children(
                `${rowsLabel(table.count)} · ${
                  model.rows
                    ? m(
                        msg`${plural({ count: model.rows.columns.length }, { one: part`${{ formatted: numbers.format(model.rows.columns.length) }} column`, other: part`${{ formatted: numbers.format(model.rows.columns.length) }} columns` })}`,
                      )
                    : m(msg("… columns"))
                }${sizeDetails}`,
              ),
            SurfaceNotice(
              h,
              m(
                msg(
                  "Read-only. Up to 50 columns and 1,024 characters per cell. Blob contents are omitted.",
                ),
              ),
            ).key("table-notice"),
          ];

    const entry = model.entry;
    const entryBody = (path: string, view: EntryView) =>
      view.kind === "image"
        ? h.div
            .key(`image:${view.url}`)
            .class(
              "flex min-h-0 flex-1 items-center justify-center overflow-auto bg-background p-4 bg-checkerboard",
            )
            .children(
              h.img
                .attr("src", view.url)
                .attr("alt", path)
                .class("max-h-full max-w-full object-contain"),
            )
        : view.kind === "unsupported"
          ? SurfaceFailure(
              h,
              m,
              m(msg("Only UTF-8 text and images can be opened inside an archive.")),
            )
          : [
              view.truncated
                ? SurfaceNotice(h, m(msg("Preview limited to the first 1 MB."))).key("truncated")
                : null,
              h.div
                .key(`text:${path}`)
                .attr("aria-label", m(msg("File contents")))
                .class("t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background")
                .children(
                  h.div.onMount(
                    RenderPierreFile({
                      fileName: path,
                      contents: view.text,
                      theme: props.theme,
                      wrap: false,
                      query: "",
                      activeMatch: 0,
                      revealLine: 0,
                      commentable: false,
                    }).pipe(Mount.map(() => Component.noop)),
                  ),
                ),
            ];

    const archiveTable = (entries: ReadonlyArray<FolderRow>) =>
      h.div.class("min-h-0 flex-1 overflow-auto outline-none").children(
        h.table
          .attr("aria-label", m(msg("Archive entries")))
          .class("w-full border-separate border-spacing-0 text-xs")
          .children(
            h.thead.class("sticky top-0 bg-background text-muted-foreground").children(
              h.tr.children(
                h.th
                  .attr("scope", "col")
                  .class("px-3 py-2 text-left font-normal")
                  .children(m(msg({ context: "column header, file name" })`Name`)),
                h.th
                  .attr("scope", "col")
                  .class("px-3 py-2 text-right font-normal")
                  .children(m(msg({ context: "column header, file size" })`Size`)),
                h.th
                  .attr("scope", "col")
                  .class("px-3 py-2 text-right font-normal")
                  .children(m(msg({ context: "column header, last modified date" })`Modified`)),
              ),
            ),
            h.tbody.children(
              entries.map((item) =>
                h.tr
                  .key(item.directory ? `d:${item.path}` : `f:${item.entryPath}`)
                  .class("hover:bg-muted/40")
                  .children(
                    h.td.class("max-w-0 border-b border-border/60").children(
                      h.button
                        .attr("type", "button")
                        .class(
                          "flex w-full items-center gap-2 px-3 py-2 text-left hover:text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        )
                        .on("click", () =>
                          item.directory
                            ? BinaryPreviewMessage.OpenedFolder({ path: item.path })
                            : BinaryPreviewMessage.OpenedEntry({
                                path: item.path,
                                entryPath: item.entryPath,
                              }),
                        )
                        .children(
                          icon(
                            item.directory ? Folder : File,
                            "size-4 shrink-0 text-muted-foreground",
                          ),
                          h.span.class("truncate").children(item.path.slice(model.folder.length)),
                        ),
                    ),
                    h.td
                      .class(
                        "w-20 border-b border-border/60 px-3 py-2 text-right whitespace-nowrap text-muted-foreground tabular-nums",
                      )
                      .children(formatAttachmentSize(item.size, m)),
                    h.td
                      .class(
                        "w-28 border-b border-border/60 px-3 py-2 text-right whitespace-nowrap text-muted-foreground",
                      )
                      .children(formatModified(item.modified, locale)),
                  ),
              ),
            ),
          ),
        entries.length === 0
          ? h.p.class("p-6 text-xs text-muted-foreground").children(m(msg("This folder is empty.")))
          : null,
      );

    const rowsTable = (data: typeof Rows.Type) =>
      h.div
        .attr("tabindex", "0")
        .class("min-h-0 flex-1 overflow-auto")
        .children(
          h.table
            .attr("aria-label", `${props.name}: ${data.table}`)
            .class("min-w-full border-separate border-spacing-0 text-xs")
            .children(
              h.thead
                .class("sticky top-0 bg-background")
                .children(
                  h.tr.children(
                    data.columns.map((name, index) =>
                      h.th
                        .key(`c${index}`)
                        .attr("scope", "col")
                        .class(
                          "border-r border-b border-border/60 px-3 py-2 text-left font-medium whitespace-nowrap",
                        )
                        .children(name),
                    ),
                  ),
                ),
              h.tbody.children(
                data.rows.map((row, index) =>
                  h.tr
                    .key(`r${index}`)
                    .class("even:bg-muted/30")
                    .children(
                      row.map((cell, column) =>
                        h.td
                          .key(`c${column}`)
                          .class(
                            "max-w-80 min-w-32 border-r border-b border-border/60 px-3 py-1.5 align-top whitespace-pre-wrap break-words tabular-nums",
                          )
                          .children(cell),
                      ),
                    ),
                ),
              ),
            ),
          data.rows.length === 0
            ? h.p
                .class("p-6 text-xs text-muted-foreground")
                .children(m(msg("This table is empty.")))
            : null,
        );

    const body =
      model.incorrectPassword !== null
        ? PasswordPrompt(h, {
            key: "password",
            props: { incorrect: model.incorrectPassword },
            onEmit: (event) => BinaryPreviewMessage.SubmittedPassword({ password: event.password }),
          })
        : model.error !== null
          ? SurfaceFailure(h, m, errorText(m, model.error), BinaryPreviewMessage.PressedRetry())
          : model.busy
            ? SurfaceLoading(h, m)
            : model.selectedPath !== null
              ? entry === null
                ? null
                : entryBody(entry.path, entry.view)
              : archive !== null
                ? archiveTable(rows)
                : model.rows !== null
                  ? rowsTable(model.rows)
                  : h.p
                      .class("p-6 text-xs text-muted-foreground")
                      .children(m(msg("This database has no readable tables.")));

    return h.div.class("flex min-h-0 flex-1 flex-col overflow-hidden").children(
      h.div
        .key(`worker:${props.url}:${model.attempt}`)
        .class("hidden")
        .onMount(
          MountBinaryWorker({
            url: props.url,
            name: props.name,
            kind: props.kind,
            ask: model.workerAsk,
            entryOpen: model.selectedPath !== null,
          }),
        ),
      archiveBar,
      tableBar,
      body,
    );
  },
});
