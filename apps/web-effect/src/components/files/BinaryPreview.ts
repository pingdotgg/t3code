import type * as Renderer from "effect/ui/Renderer";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { ARCHIVE_MAX_BYTES } from "@t3tools/client-runtime/zip/bounded-zip";
import {
  decodeFilePreviewText,
  filePreviewKind,
  hostPreviewMimeTypeFromExtension,
} from "@t3tools/shared/filePreview";
import * as Base64 from "effect/encoding/Base64";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronLeft, ChevronRight, File, Folder } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import { Button, LucideIcon, type LucideIconNode, NativeSelect } from "../../ui/index.ts";
import {
  isDownloadTooLarge,
  PasswordPrompt,
  PreviewFailure,
  previewFailureText,
  SurfaceFailure,
  SurfaceLoading,
  SurfaceNotice,
} from "./previewShared.ts";
import {
  makePreviewWorkerHost,
  PreviewError,
  type PreviewWorkerHost,
  readPreviewBytes,
} from "./previewWorker.ts";

// apps/web's archive and SQLite preview (BinaryViewer). The worker is apps/web's own.

const SQLITE_PAGE_SIZE = 50;
const TIMEOUT_CODE = "binary-timeout";
const VIEWER_CODE = "binary-viewer";

const ArchiveEntry = Schema.Struct({
  path: Schema.String,
  size: Schema.Number,
  modified: Schema.NullOr(Schema.String),
  directory: Schema.Boolean,
  /** Where a symbolic link points, when the format records it. */
  link: Schema.optional(Schema.String),
});
type ArchiveEntry = typeof ArchiveEntry.Type;

const Table = Schema.Struct({ name: Schema.String, count: Schema.Number });

const Rows = Schema.Struct({
  table: Schema.String,
  page: Schema.Number,
  columns: Schema.Array(Schema.String),
  /** A blob cell carries its length, so the view words it in the app language. */
  rows: Schema.Array(
    Schema.Array(Schema.Union([Schema.String, Schema.Struct({ blob: Schema.Number })])),
  ),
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

/** What the worker is sent: entry reads carry an id, so one the user left can be cancelled. */
type PostedRequest =
  | Exclude<WorkerRequest, { readonly type: "entry" }>
  | { readonly type: "entry"; readonly id: number; readonly path: string }
  | { readonly type: "cancel-entry"; readonly id: number };

type WorkerResult =
  | { readonly type: "password"; readonly incorrect: boolean }
  | ({ readonly type: "error"; readonly id?: number } & PreviewFailure)
  | {
      readonly type: "archive";
      readonly entries: ReadonlyArray<ArchiveEntry>;
      readonly volume?: string;
      readonly sizeBytes?: number;
    }
  | {
      readonly type: "entry";
      readonly id: number;
      readonly path: string;
      readonly bytes: Uint8Array<ArrayBuffer>;
    }
  | { readonly type: "sqlite"; readonly tables: ReadonlyArray<typeof Table.Type> }
  | ({ readonly type: "rows" } & typeof Rows.Type);

export const BinaryPreviewProps = Schema.Struct({
  url: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["archive", "sqlite"]),
  theme: Schema.Literals(["dark", "light"]),
  /** The app and environment share a machine: no download limit, as apps/web's isLocalFile. */
  isLocalFile: Schema.optional(Schema.Boolean),
});
type BinaryPreviewProps = typeof BinaryPreviewProps.Type;

const BinaryPreviewModel = Schema.Struct({
  sizeBytes: Schema.NullOr(Schema.Number),
  archive: Schema.NullOr(Schema.Array(ArchiveEntry)),
  /** A disk image's volume name, which labels its root folder. */
  volume: Schema.NullOr(Schema.String),
  tables: Schema.NullOr(Schema.Array(Table)),
  rows: Schema.NullOr(Rows),
  entry: Schema.NullOr(Schema.Struct({ path: Schema.String, view: EntryView })),
  folder: Schema.String,
  selectedPath: Schema.NullOr(Schema.String),
  /** Where the archive list was when a file opened: the list unmounts while one is open. */
  archiveScrollTop: Schema.Number,
  selectedTable: Schema.String,
  page: Schema.Number,
  busy: Schema.Boolean,
  incorrectPassword: Schema.NullOr(Schema.Boolean),
  error: Schema.NullOr(PreviewFailure),
  /** Load anyway was pressed for a file past the preview's download limit. */
  loadAnyway: Schema.Boolean,
});
type BinaryPreviewModel = typeof BinaryPreviewModel.Type;

const ArchiveBackRef = Html.ref("BinaryPreview.archiveBack", "button");
const ArchiveListRef = Html.ref("BinaryPreview.archiveList", "div");
// Navigating swaps the pressed row out or disables Back, so focus moves to what stays.
const focusArchive = <N extends HTMLElement>(ref: Renderer.Ref<N>) =>
  HtmlCommand.focus(ref, () => Component.noop, { preventScroll: true });

export const BinaryPreviewMessage = UiSchema.TaggedEnum({
  LoadedFile: { sizeBytes: Schema.Number },
  RequestedPassword: { incorrect: Schema.Boolean },
  FailedPreview: { failure: PreviewFailure },
  ReceivedArchive: { entries: Schema.Array(ArchiveEntry), volume: Schema.optional(Schema.String) },
  ReceivedDatabase: { tables: Schema.Array(Table) },
  ReceivedRows: { rows: Rows },
  ReceivedEntry: { path: Schema.String, view: EntryView },
  SubmittedPassword: { password: Schema.String },
  PressedBack: {},
  OpenedFolder: { path: Schema.String },
  OpenedEntry: { path: Schema.String, entryPath: Schema.String },
  ScrolledArchiveList: { top: Schema.Number, folder: Schema.String },
  PickedTable: { name: Schema.String },
  PressedPreviousRows: {},
  PressedNextRows: {},
  PressedRetry: {},
  PressedLoadAnyway: {},
});
type BinaryPreviewMessage = typeof BinaryPreviewMessage.Type;

// Puts a remounted archive list back where a file was opened from, reporting the position on
// each row press since the list is gone by the time the file shows. Each folder mounts its own
// list, which starts at `top`; a report from a folder already left is dropped.
export const RestoreArchiveScroll = Mount.makeStream(
  "RestoreArchiveScroll",
  { args: { top: Schema.Number, folder: Schema.String } },
  (node: HTMLDivElement, initial) =>
    Stream.callback<number>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          node.scrollTop = initial.top;
          const controller = new AbortController();
          node.addEventListener("click", () => Queue.offerUnsafe(queue, node.scrollTop), {
            capture: true,
            signal: controller.signal,
          });
          return controller;
        }),
        (controller) => Effect.sync(() => controller.abort()),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

const initialModel: BinaryPreviewModel = {
  sizeBytes: null,
  archive: null,
  volume: null,
  tables: null,
  rows: null,
  entry: null,
  folder: "",
  selectedPath: null,
  archiveScrollTop: 0,
  selectedTable: "",
  page: 0,
  busy: true,
  incorrectPassword: null,
  error: null,
  loadAnyway: false,
};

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
  if (!["text", "markdown", "html", "mermaid", "ipynb", "rtf", "unsupported"].includes(kind))
    return none;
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

/**
 * apps/web's BinaryViewer worker, for one preview instance: it opens the file, answers each
 * request, and holds the image URL of the entry shown, revoked when it closes.
 */
export class BinaryWorker extends Context.Service<
  BinaryWorker,
  {
    readonly host: PreviewWorkerHost<PostedRequest | OpenRequest, WorkerResult>;
    /** The entry's view; an image entry's URL replaces the last one. */
    readonly showEntry: (path: string, bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<EntryView>;
    readonly closeEntry: Effect.Effect<void>;
  }
>()("@t3tools/web-effect/components/files/BinaryPreview/BinaryWorker") {
  static readonly layer = Layer.effect(
    BinaryWorker,
    Effect.gen(function* () {
      const host = yield* makePreviewWorkerHost<PostedRequest | OpenRequest, WorkerResult>({
        url: new URL(
          "../../../../web/src/components/files/binaryPreview.worker.ts",
          import.meta.url,
        ),
        viewerCode: VIEWER_CODE,
        timeoutCode: TIMEOUT_CODE,
      });
      let revokeImage = () => {};
      const closeEntry = Effect.sync(() => {
        revokeImage();
        revokeImage = () => {};
      });
      yield* Effect.addFinalizer(() => closeEntry);
      return {
        host,
        closeEntry,
        showEntry: Effect.fn("BinaryWorker.showEntry")(function* (path, bytes) {
          yield* closeEntry;
          const opened = entryView(path, bytes);
          revokeImage = opened.revoke;
          return opened.view;
        }),
      };
    }),
  );
}

type OpenRequest =
  | {
      readonly type: "open";
      readonly name: string;
      readonly kind: "archive" | "sqlite";
      readonly bytes: ArrayBuffer;
    }
  // Disk images run to gigabytes, so the worker reads only the ranges it needs.
  | {
      readonly type: "open";
      readonly name: string;
      readonly kind: "archive";
      readonly src: string;
      /** apps/web's: how much of the image the worker may download whole. */
      readonly fullDownloadLimit: number;
    };

const replyMessage = (
  worker: BinaryWorker["Service"],
  result: WorkerResult,
): Effect.Effect<BinaryPreviewMessage> => {
  switch (result.type) {
    case "password":
      return Effect.succeed(
        BinaryPreviewMessage.RequestedPassword({ incorrect: result.incorrect }),
      );
    case "error": {
      const { type: _type, id: _id, ...failure } = result;
      return Effect.succeed(BinaryPreviewMessage.FailedPreview({ failure }));
    }
    case "archive":
      return Effect.succeed(
        BinaryPreviewMessage.ReceivedArchive({
          entries: result.entries,
          ...(result.volume === undefined ? {} : { volume: result.volume }),
        }),
      );
    case "sqlite":
      return Effect.succeed(BinaryPreviewMessage.ReceivedDatabase({ tables: result.tables }));
    case "rows": {
      const { type: _type, ...rows } = result;
      return Effect.succeed(BinaryPreviewMessage.ReceivedRows({ rows }));
    }
    case "entry":
      return Effect.map(worker.showEntry(result.path, result.bytes), (view) =>
        BinaryPreviewMessage.ReceivedEntry({ path: result.path, view }),
      );
  }
};

const failedPreview = (error: PreviewError) =>
  BinaryPreviewMessage.FailedPreview({
    failure:
      error.code === undefined
        ? { message: error.message }
        : {
            code: error.code,
            message: error.message,
            ...(error.sizeBytes === undefined ? {} : { sizeBytes: error.sizeBytes }),
          },
  });

/** The answer to opening the file or unlocking it: its contents, a password ask, or an error. */
const opens = (result: WorkerResult) =>
  result.type === "password" ||
  result.type === "error" ||
  result.type === "archive" ||
  result.type === "sqlite";

/** Downloads the file into a fresh worker and reports what it holds; a retry opens it again. */
export class OpenBinary extends Command.Service<OpenBinary>()("t3/files/OpenBinary", {
  args: {
    url: Schema.String,
    name: Schema.String,
    kind: Schema.Literals(["archive", "sqlite"]),
    allowLargeFile: Schema.Boolean,
  },
  success: BinaryPreviewMessage,
  stream: true,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const worker = yield* BinaryWorker;
      const http = yield* HttpClient.HttpClient;
      return ({ url, name, kind, allowLargeFile }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* worker.host.start;
            const limit = allowLargeFile ? Infinity : ARCHIVE_MAX_BYTES;
            if (kind === "archive" && /\.dmg$/i.test(name)) {
              const result = yield* worker.host.ask(
                { type: "open", name, kind, src: url, fullDownloadLimit: limit },
                { answers: opens, timeout: "30 seconds" },
              );
              const listed = yield* replyMessage(worker, result);
              return Stream.fromIterable(
                result.type === "archive" && result.sizeBytes !== undefined
                  ? [BinaryPreviewMessage.LoadedFile({ sizeBytes: result.sizeBytes }), listed]
                  : [listed],
              );
            }
            const bytes = yield* readPreviewBytes(url, limit).pipe(
              Effect.provideService(HttpClient.HttpClient, http),
            );
            const opened = worker.host
              .ask(
                { type: "open", name, kind, bytes },
                { answers: opens, timeout: "30 seconds", transfer: [bytes] },
              )
              .pipe(Effect.flatMap((result) => replyMessage(worker, result)));
            return Stream.concat(
              Stream.succeed(BinaryPreviewMessage.LoadedFile({ sizeBytes: bytes.byteLength })),
              Stream.fromEffect(opened),
            );
          }),
        ).pipe(Stream.catch((error) => Stream.succeed(failedPreview(error))));
    }),
  );
}

/** A request of the open file: an unlock, an entry or a page of rows, answered in turn. */
export class AskBinary extends Command.Service<AskBinary>()("t3/files/AskBinary", {
  args: { request: WorkerRequest },
  success: BinaryPreviewMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const worker = yield* BinaryWorker;
      let nextEntryId = 0;
      return ({ request }) => {
        if (request.type === "entry") {
          // apps/web: an entry the user leaves cancels its read, so a disk image stops downloading.
          const id = ++nextEntryId;
          return worker.host
            .ask(
              { type: "entry", id, path: request.path },
              {
                answers: (result) =>
                  (result.type === "error" && (result.id === undefined || result.id === id)) ||
                  (result.type === "entry" && result.id === id),
                timeout: "15 seconds",
              },
            )
            .pipe(
              Effect.onInterrupt(() => worker.host.post({ type: "cancel-entry", id })),
              Effect.flatMap((result) => replyMessage(worker, result)),
              Effect.catch((error) => Effect.succeed(failedPreview(error))),
            );
        }
        const answers = (result: WorkerResult) =>
          result.type === "error" ||
          (request.type === "unlock"
            ? opens(result)
            : result.type === "rows" &&
              result.table === request.table &&
              result.page === request.page);
        return worker.host.ask(request, { answers, timeout: "15 seconds" }).pipe(
          Effect.flatMap((result) => replyMessage(worker, result)),
          Effect.catch((error) => Effect.succeed(failedPreview(error))),
        );
      };
    }),
  );
}

/** Closes the entry shown, revoking its image URL. */
export class CloseBinaryEntry extends Command.Service<CloseBinaryEntry>()(
  "t3/files/CloseBinaryEntry",
  {
    args: {},
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const worker = yield* BinaryWorker;
      return () => worker.closeEntry;
    }),
  );
}

const openFile = (props: BinaryPreviewProps, loadAnyway = false) =>
  OpenBinary.make({
    url: props.url,
    name: props.name,
    kind: props.kind,
    allowLargeFile: loadAnyway || props.isLocalFile === true,
  });

const send = (request: WorkerRequest) => ({
  model: { busy: true, error: null },
  command: AskBinary.make({ request }),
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
  link?: string | undefined;
}

const folderRowCaches = new WeakMap<
  ReadonlyArray<ArchiveEntry>,
  {
    readonly names: ReadonlyArray<string>;
    readonly byFolder: Map<string, ReadonlyArray<FolderRow>>;
  }
>();

/**
 * The current folder's rows, with directories summing their contents' sizes, as apps/web. The
 * view asks on every render, so each archive keeps its normalized names and each folder's rows.
 */
function folderRows(entries: ReadonlyArray<ArchiveEntry>, folder: string) {
  let cache = folderRowCaches.get(entries);
  if (cache === undefined) {
    cache = {
      names: entries.map((item) =>
        (item.directory ? `${item.path}/` : item.path)
          .split("/")
          .filter(
            (segment, index, segments) =>
              segment && (segment !== "." || index === segments.length - 1),
          )
          .join("/"),
      ),
      byFolder: new Map(),
    };
    folderRowCaches.set(entries, cache);
  }
  const cached = cache.byFolder.get(folder);
  if (cached !== undefined) return cached;
  const children = new Map<string, FolderRow>();
  for (let index = 0; index < entries.length; index++) {
    const item = entries[index]!;
    const name = cache.names[index]!;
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
        modified: slash < 0 ? item.modified : null,
        link: directory ? undefined : item.link,
      });
    }
  }
  const rows = [...children.values()].sort(compareRows);
  cache.byFolder.set(folder, rows);
  return rows;
}

export const BinaryPreviewNoDeps = Html.component({
  name: "BinaryPreview",
  props: BinaryPreviewProps,
  model: BinaryPreviewModel,
  message: BinaryPreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) => $.set(initialModel).run(openFile($.props)),
  update: {
    LoadedFile: ($, { sizeBytes }) => $.evolve({ sizeBytes }),
    RequestedPassword: ($, { incorrect }) =>
      $.evolve({ busy: false, incorrectPassword: incorrect }),
    FailedPreview: ($, { failure }) => $.evolve({ busy: false, error: failure }),
    ReceivedArchive: ($, { entries, volume }) =>
      $.evolve({ busy: false, archive: entries, volume: volume ?? null }),
    ReceivedDatabase: ($, { tables }) => {
      const first = tables[0];
      if (first === undefined) return $.evolve({ busy: false, tables });
      const rows = send({ type: "rows", table: first.name, page: 0 });
      return $.evolve({ tables, selectedTable: first.name, ...rows.model }).run(rows.command);
    },
    ReceivedRows: ($, { rows }) => $.evolve({ busy: false, rows }),
    ReceivedEntry: ($, { path, view }) => $.evolve({ busy: false, entry: { path, view } }),
    SubmittedPassword: ($, { password }) => {
      const unlock = send({ type: "unlock", password });
      return $.evolve({ incorrectPassword: null, ...unlock.model }).run(unlock.command);
    },
    PressedBack: ($) => {
      const folder =
        $.model.selectedPath !== null
          ? $.model.folder
          : $.model.folder.replace(/(?:[^/]+)?\/$/, "");
      const reachesRoot = folder === "" ? [focusArchive(ArchiveListRef)] : [];
      return $.model.selectedPath !== null
        ? $.evolve({ error: null, entry: null, selectedPath: null, busy: false }).run(
            // An entry still being read is left: its reply is dropped.
            ...($.model.busy ? [Command.interrupt(AskBinary)] : []),
            CloseBinaryEntry.make(),
            ...reachesRoot,
          )
        : $.evolve({ error: null, entry: null, folder, archiveScrollTop: 0 }).run(...reachesRoot);
    },
    ScrolledArchiveList: ($, { top, folder }) =>
      folder === $.model.folder ? $.evolve({ archiveScrollTop: top }) : $,
    OpenedFolder: ($, { path }) =>
      $.evolve({ folder: `${path}/`, archiveScrollTop: 0 }).run(focusArchive(ArchiveBackRef)),
    OpenedEntry: ($, { path, entryPath }) => {
      const entry = send({ type: "entry", path: entryPath });
      return $.evolve({ selectedPath: path, entry: null, ...entry.model }).run(
        entry.command,
        focusArchive(ArchiveBackRef),
      );
    },
    PickedTable: ($, { name }) => {
      if ($.model.busy) return $;
      const rows = send({ type: "rows", table: name, page: 0 });
      return $.evolve({ selectedTable: name, page: 0, rows: null, ...rows.model }).run(
        rows.command,
      );
    },
    PressedPreviousRows: ($) => {
      const page = $.model.page - 1;
      if ($.model.busy || page < 0) return $;
      const rows = send({ type: "rows", table: $.model.selectedTable, page });
      return $.evolve({ page, rows: null, ...rows.model }).run(rows.command);
    },
    PressedNextRows: ($) => {
      const page = $.model.page + 1;
      if ($.model.busy) return $;
      const rows = send({ type: "rows", table: $.model.selectedTable, page });
      return $.evolve({ page, rows: null, ...rows.model }).run(rows.command);
    },
    PressedRetry: ($) =>
      $.set(initialModel).run(
        Command.interrupt(AskBinary),
        CloseBinaryEntry.make(),
        openFile($.props),
      ),
    PressedLoadAnyway: ($) =>
      $.set({ ...initialModel, loadAnyway: true }).run(
        Command.interrupt(AskBinary),
        CloseBinaryEntry.make(),
        openFile($.props, true),
      ),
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
    const blobLabel = (count: number) =>
      m(
        msg`${plural({ count }, { one: part`[blob: ${{ count }} byte]`, other: part`[blob: ${{ count }} bytes]` })}`,
      );
    const sizeDetails =
      model.sizeBytes !== null ? ` · ${formatAttachmentSize(model.sizeBytes, m, locale)}` : "";
    const navButton = (
      label: string,
      disabled: boolean,
      onPress: BinaryPreviewMessage,
      node: LucideIconNode,
      // Keeps a button that disables itself while the next page loads from dropping keyboard focus.
      focusableWhenDisabled = false,
    ) =>
      Button(h, { variant: "ghost", size: "icon-xs", disabled, focusableWhenDisabled, onPress })
        .attr("aria-label", label)
        .attr("title", label)
        .children(icon(node));

    const archive = model.archive;
    const rows = archive === null ? [] : folderRows(archive, model.folder);
    const heading =
      model.selectedPath ?? (model.folder || model.volume || m(msg("Archive contents")));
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
              ).ref(ArchiveBackRef),
              h.span
                .class("min-w-0 flex-1 truncate")
                .attr("dir", textDirection(heading))
                .children(heading),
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
                  true,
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
                  true,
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
                .attr("aria-keyshortcuts", "Space Shift+Space")
                .class("t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background outline-none")
                .onMount(
                  RenderPierreFile({
                    fileName: path,
                    contents: view.text,
                    theme: props.theme,
                    wrap: false,
                  }),
                ),
            ];

    const archiveTable = (entries: ReadonlyArray<FolderRow>) =>
      h.div
        .key(`list:${model.folder}`)
        .ref(ArchiveListRef)
        .onMount(
          RestoreArchiveScroll({ top: model.archiveScrollTop, folder: model.folder }).pipe(
            Mount.map((top: number) =>
              BinaryPreviewMessage.ScrolledArchiveList({ top, folder: model.folder }),
            ),
          ),
        )
        .attr("tabindex", "-1")
        .attr("aria-keyshortcuts", "Space Shift+Space")
        .class("scrollbar-gutter-both min-h-0 flex-1 scroll-pt-8 overflow-auto outline-none")
        .children(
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
                            h.span
                              .class("truncate")
                              .attr("dir", textDirection(item.path.slice(model.folder.length)))
                              .children(item.path.slice(model.folder.length)),
                            item.link
                              ? h.span
                                  .attr("dir", "ltr")
                                  .class("min-w-0 shrink-[4] truncate text-muted-foreground")
                                  .children(`→ ${item.link}`)
                              : null,
                          ),
                      ),
                      h.td
                        .class(
                          "w-20 border-b border-border/60 px-3 py-2 text-right whitespace-nowrap text-muted-foreground tabular-nums",
                        )
                        .children(formatAttachmentSize(item.size, m, locale)),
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
            ? h.p
                .class("p-6 text-xs text-muted-foreground")
                .children(m(msg("This folder is empty.")))
            : null,
        );

    const rowsTable = (data: typeof Rows.Type) =>
      h.div
        .attr("tabindex", "0")
        .attr("aria-keyshortcuts", "Space Shift+Space")
        .class("scrollbar-gutter-both min-h-0 flex-1 overflow-auto")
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
                          .children(typeof cell === "string" ? cell : blobLabel(cell.blob)),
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
          ? isDownloadTooLarge(model.error)
            ? SurfaceFailure(
                h,
                m,
                errorText(m, model.error),
                undefined,
                model.loadAnyway || props.isLocalFile === true
                  ? undefined
                  : {
                      onPress: BinaryPreviewMessage.PressedLoadAnyway(),
                      sizeBytes: model.error.sizeBytes,
                      src: props.url,
                    },
              )
            : SurfaceFailure(h, m, errorText(m, model.error), BinaryPreviewMessage.PressedRetry())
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

    return h.div
      .class("flex min-h-0 flex-1 flex-col overflow-hidden")
      .children(archiveBar, tableBar, body);
  },
});

export const BinaryPreview = BinaryPreviewNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(OpenBinary.layer, AskBinary.layer, CloseBinaryEntry.layer).pipe(
      Layer.provideMerge(BinaryWorker.layer),
      Layer.provide(FetchHttpClient.layer),
    ),
    { local: true },
  ),
);
