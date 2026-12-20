import { FilePasswordPrompt } from "./FilePasswordPrompt";
/* oxlint-disable react/no-array-index-key -- Read-only cells retain their database row and column positions. */
import { decodeFilePreviewText, filePreviewKind } from "@t3tools/shared/filePreview";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { ChevronLeftIcon, ChevronRightIcon, FileIcon, FolderIcon } from "lucide-react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { textDirection } from "~/textDirection";

import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "~/components/ui/select";

import {
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNotice,
  selectRenderedContentOnSelectAll,
} from "./fileSurfaceChrome";
import {
  BINARY_PREVIEW_MAX_BYTES,
  compareArchiveRows,
  createArchiveModifiedDateFormatter,
  SQLITE_PAGE_SIZE,
  type BinaryWorkerRequest,
  type BinaryWorkerResult,
} from "./binaryPreviewProtocol";
import { archiveImageUrl } from "./archiveImageUrl";
import { PreviewImage } from "./PreviewImage";
import { readBoundedDocument } from "./readBoundedDocument";
import { previewDownloadFailure, type PreviewFailure } from "./previewFailure";
import { previewErrorText, previewFailureText } from "./previewFailureMessages";

const SourcePreview = lazy(() => import("./ReadOnlySourcePreview"));
type Archive = Extract<BinaryWorkerResult, { type: "archive" }>;
type Database = Extract<BinaryWorkerResult, { type: "sqlite" }>;
type Rows = Extract<BinaryWorkerResult, { type: "rows" }>;

const rowsLabel = (count: number, gt: ReturnType<typeof useGT>, format: Intl.NumberFormat) =>
  gt`${plural(
    { count },
    {
      one: part`${{ formatted: format.format(count) }} row`,
      other: part`${{ formatted: format.format(count) }} rows`,
    },
  )}`;
const columnsLabel = (count: number, gt: ReturnType<typeof useGT>, format: Intl.NumberFormat) =>
  gt`${plural(
    { count },
    {
      one: part`${{ formatted: format.format(count) }} column`,
      other: part`${{ formatted: format.format(count) }} columns`,
    },
  )}`;
const entriesLabel = (count: number, gt: ReturnType<typeof useGT>, format: Intl.NumberFormat) =>
  gt`${plural(
    { count },
    {
      one: part`${{ formatted: format.format(count) }} entry`,
      other: part`${{ formatted: format.format(count) }} entries`,
    },
  )}`;

function ArchiveFile(props: { readonly path: string; readonly bytes: Uint8Array<ArrayBuffer> }) {
  const gt = useGT();
  const [url, setUrl] = useState<string | null>(null);
  const kind = filePreviewKind({ name: props.path });
  const text = (() => {
    if (!["text", "markdown", "html", "mermaid", "ipynb", "rtf", "unsupported"].includes(kind))
      return null;
    try {
      return decodeFilePreviewText(props.bytes);
    } catch {
      return null;
    }
  })();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Create an object URL for the extracted image and revoke it when the entry changes or unmounts.
  useEffect(() => {
    if (kind !== "image") return;
    const image = archiveImageUrl(props.path, props.bytes);
    // oxlint-disable-next-line react/set-state-in-effect -- Publish a Blob URL only after registering its cleanup.
    setUrl(image.url);
    return image.revoke;
  }, [props.bytes, props.path, kind]);
  if (kind === "image")
    return url ? <PreviewImage key={url} src={url} name={props.path} /> : <FileSurfaceLoading />;
  if (!text)
    return (
      <FileSurfaceFailure
        message={gt`Only UTF-8 text and images can be opened inside an archive.`}
      />
    );
  return (
    <>
      {text.truncated ? (
        <FileSurfaceNotice>
          <T>Preview limited to the first 1 MB.</T>
        </FileSurfaceNotice>
      ) : null}
      <Suspense fallback={<FileSurfaceLoading />}>
        <SourcePreview name={props.path} text={text.text} />
      </Suspense>
    </>
  );
}

export default function BinaryViewer(props: {
  readonly src: string;
  readonly name: string;
  readonly kind: "archive" | "sqlite";
  readonly onRetry?: () => void;
  readonly allowLargeFile?: boolean;
  readonly onLoadAnyway?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const resolve = useStableCallback(messages);
  const locale = useFormattingLocale();
  const [sizeBytes, setSizeBytes] = useState<number | null>(null);
  const [archive, setArchive] = useState<Archive | null>(null);
  const [database, setDatabase] = useState<Database | null>(null);
  const [rows, setRows] = useState<Rows | null>(null);
  const [entry, setEntry] = useState<Extract<BinaryWorkerResult, { type: "entry" }> | null>(null);
  const [folder, setFolder] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedTable, setSelectedTable] = useState("");
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(true);
  const [incorrectPassword, setIncorrectPassword] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloadTooLarge, setDownloadTooLarge] = useState<PreviewFailure | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextEntryIdRef = useRef(0);
  const activeEntryIdRef = useRef<number | null>(null);
  const archiveHeaderRef = useRef<HTMLDivElement | null>(null);
  const archiveListRef = useRef<HTMLDivElement | null>(null);
  const archiveMemberScrollTopRef = useRef(0);
  const send = (request: BinaryWorkerRequest) => {
    setBusy(true);
    setError(null);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      activeEntryIdRef.current = null;
      setError(resolve(msg("This file took too long to preview. Close it and try again.")));
      setBusy(false);
      workerRef.current?.terminate();
      workerRef.current = null;
    }, 15_000);
    workerRef.current?.postMessage(request);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the binary fetch, archive or database worker, message subscription, and request timeout for this file.
  useEffect(() => {
    const controller = new AbortController();
    const worker = new Worker(new URL("./binaryPreview.worker.ts", import.meta.url), {
      type: "module",
    });
    workerRef.current = worker;
    const fail = (message: string) => {
      if (controller.signal.aborted) return;
      activeEntryIdRef.current = null;
      setError(message);
      setBusy(false);
      controller.abort();
      worker.terminate();
      workerRef.current = null;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
    const startTimeout = () =>
      setTimeout(
        () => fail(resolve(msg("This file took too long to preview. Close it and try again."))),
        30_000,
      );
    const diskImage = props.kind === "archive" && /\.dmg$/i.test(props.name);
    if (!props.allowLargeFile || diskImage) timerRef.current = startTimeout();
    worker.addEventListener("error", () =>
      fail(resolve(msg("Could not load the file viewer. Close it and try again."))),
    );
    worker.addEventListener("message", (event: MessageEvent<BinaryWorkerResult>) => {
      if (controller.signal.aborted) return;
      const result = event.data;
      if (result.type === "entry" || (result.type === "error" && result.id !== undefined)) {
        if (result.id !== activeEntryIdRef.current) return;
        activeEntryIdRef.current = null;
      }
      if (timerRef.current) clearTimeout(timerRef.current);
      setBusy(false);
      if (result.type === "password") setIncorrectPassword(result.incorrect);
      else if (result.type === "error") {
        setDownloadTooLarge(result.code === "document-too-large" ? result : null);
        setError(previewFailureText(result, resolve));
      } else if (result.type === "archive") {
        setArchive(result);
        if (result.sizeBytes !== undefined) setSizeBytes(result.sizeBytes);
      } else if (result.type === "entry") setEntry(result);
      else if (result.type === "rows") setRows(result);
      else {
        setDatabase(result);
        const table = result.tables[0];
        if (table) {
          setSelectedTable(table.name);
          send({ type: "rows", table: table.name, page: 0 });
        }
      }
    });
    const limit = props.allowLargeFile ? Infinity : BINARY_PREVIEW_MAX_BYTES;
    if (diskImage) {
      worker.postMessage(
        {
          type: "open",
          name: props.name,
          kind: "archive",
          src: props.src,
          fullDownloadLimit: limit,
        },
        [],
      );
    } else
      void readBoundedDocument(props.src, controller.signal, limit)
        .then((bytes) => {
          if (!controller.signal.aborted) {
            if (props.allowLargeFile) timerRef.current = startTimeout();
            setSizeBytes(bytes.byteLength);
            worker.postMessage({ type: "open", name: props.name, kind: props.kind, bytes }, [
              bytes,
            ]);
          }
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return;
          setDownloadTooLarge(previewDownloadFailure(cause));
          fail(previewErrorText(cause, resolve(msg("Could not read this file.")), resolve));
        });
    return () => {
      controller.abort();
      worker.terminate();
      workerRef.current = null;
      activeEntryIdRef.current = null;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- One worker owns this keyed file and its message stream.
  }, [props.src, props.kind, props.name, props.allowLargeFile]);
  const numberFormat = new Intl.NumberFormat(locale);
  const table = database?.tables.find((item) => item.name === selectedTable);
  const selectPage = (next: number, name = selectedTable) => {
    setSelectedTable(name);
    setPage(next);
    setRows(null);
    send({ type: "rows", table: name, page: next });
  };
  const formatArchiveModifiedDate = createArchiveModifiedDateFormatter(locale);
  const children = new Map<
    string,
    {
      path: string;
      entryPath: string;
      directory: boolean;
      size: number;
      modified: string | null;
      link?: string | undefined;
    }
  >();
  for (const item of archive?.entries ?? []) {
    // Give directories a trailing slash so the root marker "." normalizes like "./".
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
    } else
      children.set(key, {
        path,
        entryPath: item.path,
        directory,
        size: item.size,
        modified: slash < 0 ? item.modified : null,
        link: directory ? undefined : item.link,
      });
  }
  const heading = selectedPath ?? (folder || archive?.volume || gt`Archive contents`);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {archive ? (
        <div
          ref={archiveHeaderRef}
          className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-xs"
        >
          <FileSurfaceAction
            label={selectedPath ? gt`Back to archive` : gt`Parent folder`}
            disabled={!selectedPath && !folder}
            onPress={() => {
              const nextFolder = selectedPath ? folder : folder.replace(/(?:[^/]+)?\/$/, "");
              const reachesRoot = !nextFolder;
              const cancelledId = selectedPath ? activeEntryIdRef.current : null;
              if (cancelledId !== null) {
                activeEntryIdRef.current = null;
                if (timerRef.current) clearTimeout(timerRef.current);
                workerRef.current?.postMessage({ type: "cancel-entry", id: cancelledId });
              }
              flushSync(() => {
                setError(null);
                setEntry(null);
                if (cancelledId !== null) setBusy(false);
                if (selectedPath) setSelectedPath(null);
                else setFolder(nextFolder);
              });
              // The list unmounts while a member is open, so restore where the user left it;
              // a parent folder is a new listing and starts at the top.
              const list = archiveListRef.current;
              if (list) list.scrollTop = selectedPath ? archiveMemberScrollTopRef.current : 0;
              if (reachesRoot) list?.focus({ preventScroll: true });
            }}
          >
            <ChevronLeftIcon className="size-3.5" />
          </FileSurfaceAction>
          <span className="min-w-0 flex-1 truncate" dir={textDirection(heading)}>
            {heading}
          </span>
          <span className="shrink-0 text-muted-foreground">
            {entriesLabel(archive.entries.length, gt, numberFormat)}
            {sizeBytes !== null ? ` · ${formatAttachmentSize(sizeBytes, messages, locale)}` : ""}
          </span>
        </div>
      ) : null}
      {database && table ? (
        <>
          <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-3 py-1 text-xs">
            <div className="min-w-32 flex-1">
              <Select
                value={selectedTable}
                onValueChange={(value) => {
                  if (!busy && value !== null) selectPage(0, value);
                }}
              >
                <SelectTrigger
                  aria-label={gt({ context: "noun, database table picker" })`Table`}
                  aria-disabled={busy}
                  aria-busy={busy}
                  size="xs"
                >
                  <SelectValue>
                    {table.name} ({rowsLabel(table.count, gt, numberFormat)})
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {database.tables.map((item) => (
                    <SelectItem key={item.name} value={item.name}>
                      {item.name} ({rowsLabel(item.count, gt, numberFormat)})
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <FileSurfaceAction
              label={gt`Previous rows`}
              disabled={busy || page === 0}
              focusableWhenDisabled
              onPress={() => selectPage(page - 1)}
            >
              <ChevronLeftIcon className="size-3.5" />
            </FileSurfaceAction>
            <span className="shrink-0 tabular-nums" aria-live="polite">
              {table.count === 0
                ? gt`0 rows`
                : gt`${{ start: numberFormat.format(page * SQLITE_PAGE_SIZE + 1) }}–${{ end: numberFormat.format(Math.min(table.count, (page + 1) * SQLITE_PAGE_SIZE)) }} of ${{ total: numberFormat.format(table.count) }}`}
            </span>
            <FileSurfaceAction
              label={gt`Next rows`}
              disabled={busy || (page + 1) * SQLITE_PAGE_SIZE >= table.count}
              focusableWhenDisabled
              onPress={() => selectPage(page + 1)}
            >
              <ChevronRightIcon className="size-3.5" />
            </FileSurfaceAction>
          </div>
          <div
            className="border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums"
            role="status"
          >
            {rowsLabel(table.count, gt, numberFormat)} ·{" "}
            {rows ? columnsLabel(rows.columns.length, gt, numberFormat) : gt`… columns`}
            {sizeBytes !== null ? ` · ${formatAttachmentSize(sizeBytes, messages, locale)}` : ""}
          </div>
          <FileSurfaceNotice>
            <T>
              Read-only. Up to 50 columns and 1,024 characters per cell. Blob contents are omitted.
            </T>
          </FileSurfaceNotice>
        </>
      ) : null}
      {incorrectPassword !== null ? (
        <FilePasswordPrompt
          incorrect={incorrectPassword}
          onSubmit={(password) => {
            setIncorrectPassword(null);
            send({ type: "unlock", password });
          }}
        />
      ) : error ? (
        <FileSurfaceFailure
          message={error}
          onRetry={downloadTooLarge ? undefined : props.onRetry}
          downloadSize={{ src: props.src, sizeBytes: downloadTooLarge?.sizeBytes }}
          onLoadAnyway={downloadTooLarge && !props.allowLargeFile ? props.onLoadAnyway : undefined}
        />
      ) : busy ? (
        <FileSurfaceLoading />
      ) : selectedPath ? (
        entry ? (
          <ArchiveFile key={entry.path} path={entry.path} bytes={entry.bytes} />
        ) : null
      ) : archive ? (
        <div
          ref={archiveListRef}
          tabIndex={-1}
          aria-keyshortcuts="Space Shift+Space"
          onKeyDown={selectRenderedContentOnSelectAll}
          className="scrollbar-gutter-both min-h-0 flex-1 overflow-auto outline-none"
        >
          <table
            aria-label={gt`Archive entries`}
            className="w-full border-separate border-spacing-0 text-xs"
          >
            <thead className="sticky top-0 bg-background text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 text-left font-normal">
                  <T context="column header, file name">Name</T>
                </th>
                <th scope="col" className="px-3 py-2 text-right font-normal">
                  <T context="column header, file size">Size</T>
                </th>
                <th scope="col" className="px-3 py-2 text-right font-normal">
                  <T context="column header, last modified date">Modified</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {[...children.values()].sort(compareArchiveRows).map((item) => (
                <tr
                  key={item.directory ? `d:${item.path}` : `f:${item.entryPath}`}
                  className="hover:bg-muted/40"
                >
                  <td className="max-w-0 border-b border-border/60">
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 px-3 py-2 text-left hover:text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      onClick={() => {
                        flushSync(() => {
                          if (item.directory) setFolder(`${item.path}/`);
                          else {
                            archiveMemberScrollTopRef.current =
                              archiveListRef.current?.scrollTop ?? 0;
                            const id = ++nextEntryIdRef.current;
                            activeEntryIdRef.current = id;
                            setSelectedPath(item.path);
                            setEntry(null);
                            send({ type: "entry", id, path: item.entryPath });
                          }
                        });
                        if (item.directory && archiveListRef.current) {
                          archiveListRef.current.scrollTop = 0;
                        }
                        archiveHeaderRef.current
                          ?.querySelector<HTMLElement>("button:not(:disabled)")
                          ?.focus({ preventScroll: true });
                      }}
                    >
                      {item.directory ? (
                        <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span
                        className="truncate"
                        dir={textDirection(item.path.slice(folder.length))}
                      >
                        {item.path.slice(folder.length)}
                      </span>
                      {item.link ? (
                        <span className="min-w-0 shrink-[4] truncate text-muted-foreground">
                          → {item.link}
                        </span>
                      ) : null}
                    </button>
                  </td>
                  <td className="w-20 border-b border-border/60 px-3 py-2 text-right whitespace-nowrap text-muted-foreground tabular-nums">
                    {formatAttachmentSize(item.size, messages, locale)}
                  </td>
                  <td className="w-28 border-b border-border/60 px-3 py-2 text-right whitespace-nowrap text-muted-foreground">
                    {formatArchiveModifiedDate(item.modified)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {children.size === 0 ? (
            <p className="p-6 text-xs text-muted-foreground">
              <T>This folder is empty.</T>
            </p>
          ) : null}
        </div>
      ) : rows ? (
        <div
          tabIndex={0}
          aria-keyshortcuts="Space Shift+Space"
          onKeyDown={selectRenderedContentOnSelectAll}
          className="scrollbar-gutter-both min-h-0 flex-1 overflow-auto"
        >
          <table
            aria-label={`${props.name}: ${rows.table}`}
            className="min-w-full border-separate border-spacing-0 text-xs"
          >
            <thead className="sticky top-0 bg-background">
              <tr>
                {rows.columns.map((name) => (
                  <th
                    key={name}
                    scope="col"
                    className="border-r border-b border-border/60 px-3 py-2 text-left font-medium whitespace-nowrap"
                  >
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.rows.map((row, index) => (
                <tr key={index} className="even:bg-muted/30">
                  {row.map((cell, column) => (
                    <td
                      key={column}
                      className="max-w-80 min-w-32 border-r border-b border-border/60 px-3 py-1.5 align-top whitespace-pre-wrap break-words tabular-nums"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {rows.rows.length === 0 ? (
            <p className="p-6 text-xs text-muted-foreground">
              <T>This table is empty.</T>
            </p>
          ) : null}
        </div>
      ) : (
        <p className="p-6 text-xs text-muted-foreground">
          <T>This database has no readable tables.</T>
        </p>
      )}
    </div>
  );
}
