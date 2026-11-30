import { FilePasswordPrompt } from "./FilePasswordPrompt";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
/* oxlint-disable react/no-array-index-key -- Spreadsheet rows and columns retain their source positions. */
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import type { OfficePreviewKind } from "@t3tools/shared/filePreview";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { lazy, Suspense, useContext, useEffect, useRef, useState } from "react";
import { m } from "~/i18n/messages";
import { useStableCallback } from "~/hooks/useStableCallback";
import { toastManager } from "~/components/ui/toast";

import VirtualTablePreview from "./VirtualTablePreview";
import { PreviewPositionKey } from "./previewPosition";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";

import { FileSurfaceAction, FileSurfaceLoading, FileSurfaceNotice } from "./fileSurfaceChrome";
import { OFFICE_PREVIEW_MAX_BYTES, type OfficeWorkerResult } from "./officePreviewProtocol";
import { previewFailureText } from "./previewFailureMessages";

const EpubViewer = lazy(() => import("./EpubViewer"));
const DocumentPages = lazy(() => import("./DocumentPages"));
const NotebookPreview = lazy(() => import("./NotebookPreview"));

type Workbook = Extract<OfficeWorkerResult, { type: "ods" }>;

interface SheetClipboardSession {
  sheet: number;
  pending?: ReturnType<typeof Promise.withResolvers<string>>;
  staged?: string;
}

const OpenXmlOfficeViewer = lazy(() => import("./OpenXmlOfficeViewer"));

async function readOfficeFile(src: string, signal: AbortSignal) {
  const response = await fetch(src, { signal });
  if (!response.ok)
    throw new Error(m(msg("The file could not be loaded. Close it and try again.")));
  if (Number(response.headers.get("content-length")) > OFFICE_PREVIEW_MAX_BYTES)
    throw new Error(m(msg("Preview limited to files under 50 MB.")));
  const reader = response.body?.getReader();
  if (!reader) throw new Error(m(msg("The file is unavailable.")));
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > OFFICE_PREVIEW_MAX_BYTES)
        throw new Error(m(msg("Preview limited to files under 50 MB.")));
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return new Blob(chunks).arrayBuffer();
}

export default function OfficeViewer(props: {
  readonly src: string;
  readonly name: string;
  readonly kind: OfficePreviewKind;
  readonly sizeBytes?: number;
}) {
  if (props.kind === "docx" || props.kind === "xlsx" || props.kind === "pptx")
    return (
      <Suspense fallback={<FileSurfaceLoading />}>
        <OpenXmlOfficeViewer {...props} kind={props.kind} />
      </Suspense>
    );
  return <ExtendedOfficeViewer {...props} />;
}

function ExtendedOfficeViewer(props: {
  readonly src: string;
  readonly name: string;
  readonly kind: OfficePreviewKind;
  readonly sizeBytes?: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [epub, setEpub] = useState<Extract<OfficeWorkerResult, { type: "epub" }> | null>(null);
  const [epubPage, setEpubPage] = useState<Extract<
    OfficeWorkerResult,
    { type: "epub-page" }
  > | null>(null);
  const [incorrectPassword, setIncorrectPassword] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheetPages, setSheetPages] = useState(new Map<string, string[][]>());
  const pendingPages = useRef(new Set<string>());
  const [previewDocument, setDocument] = useState<Extract<
    OfficeWorkerResult,
    { type: "document" }
  > | null>(null);
  const [notebook, setNotebook] = useState<Extract<
    OfficeWorkerResult,
    { type: "notebook" }
  > | null>(null);
  const [workbook, setWorkbook] = useState<Workbook | null>(null);
  const [count, setCount] = useState(0);
  const [fileSize, setFileSize] = useState(props.sizeBytes);
  const [page, setPage] = useState(0);
  const filePositionKey = useContext(PreviewPositionKey);
  const workerRef = useRef<Worker | null>(null);
  const clipboardSession = useRef<SheetClipboardSession>({ sheet: 0 });
  const submitPassword = useRef<((password: string) => void) | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the Office fetch, preparation worker, and timeout for this source and release them on cleanup.
  useEffect(() => {
    const controller = new AbortController();
    if ((props.sizeBytes ?? 0) > OFFICE_PREVIEW_MAX_BYTES) {
      // oxlint-disable-next-line react/set-state-in-effect -- The file metadata can reject the preview before loading bytes or engines.
      setError(m(msg("Preview limited to files under 50 MB.")));
      return;
    }
    const worker = new Worker(new URL("./officePreview.worker.ts", import.meta.url), {
      type: "module",
    });
    workerRef.current = worker;
    const fail = (message: string) => {
      if (!controller.signal.aborted) setError(message);
      clipboardSession.current.pending?.reject(new Error(message));
      controller.abort();
      worker.terminate();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
    const startTimeout = () =>
      setTimeout(
        () => fail(m(msg("This document took too long to preview. Open it in another app."))),
        30_000,
      );
    timerRef.current = startTimeout();
    submitPassword.current = (password) => {
      timerRef.current = startTimeout();
      worker.postMessage({ type: "unlock", password }, []);
    };
    worker.addEventListener("error", () =>
      fail(m(msg("Could not load the Office viewer. Close the file and try again."))),
    );
    worker.addEventListener("message", (event: MessageEvent<OfficeWorkerResult>) => {
      if (controller.signal.aborted) return;
      const result = event.data;
      if (result.type === "password") {
        if (timerRef.current) clearTimeout(timerRef.current);
        setIncorrectPassword(result.incorrect);
      } else if (result.type === "error") fail(previewFailureText(result));
      else if (result.type === "epub") {
        if (timerRef.current) clearTimeout(timerRef.current);
        setEpub(result);
      } else if (result.type === "epub-page") {
        setEpubPage(result);
      } else if (result.type === "document") {
        if (timerRef.current) clearTimeout(timerRef.current);
        setDocument(result);
        setCount(result.pages.length > 1 ? result.pages.length : 0);
      } else if (result.type === "notebook") {
        if (timerRef.current) clearTimeout(timerRef.current);
        setNotebook(result);
      } else if (result.type === "ods") {
        if (timerRef.current) clearTimeout(timerRef.current);
        setWorkbook(result);
        setCount(result.sheets.length);
      } else if (result.type === "sheet-copy") {
        clipboardSession.current.pending?.resolve(result.text);
      } else if (result.type === "sheet-page") {
        const key = `${result.sheet}:${result.index}`;
        pendingPages.current.delete(key);
        setSheetPages((old) => {
          const next = new Map(old);
          next.set(key, result.rows);
          if (next.size > 12) next.delete(next.keys().next().value!);
          return next;
        });
      }
    });
    void readOfficeFile(props.src, controller.signal)
      .then((bytes) => {
        if (!controller.signal.aborted) {
          setFileSize(bytes.byteLength);
          worker.postMessage({ type: "open", kind: props.kind, bytes }, [bytes]);
        }
      })
      .catch((cause: unknown) =>
        fail(thrownErrorMessage(cause, m) ?? m(msg("Could not read this file."))),
      );
    return () => {
      submitPassword.current = null;
      const session = clipboardSession.current;
      clipboardSession.current = { sheet: session.sheet };
      session.pending?.reject(new Error("Office preview closed"));
      controller.abort();
      worker.terminate();
      workerRef.current = null;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [props.src, props.kind, props.sizeBytes]);
  const selectPage = (index: number) => {
    const session = clipboardSession.current;
    if (session.sheet !== index) {
      session.sheet = index;
      delete session.staged;
    }
    setPage(index);
  };
  const copySheet = async (clipboard: DataTransfer) => {
    const session = clipboardSession.current;
    if (session.staged !== undefined && session.sheet === page) {
      clipboard.setData("text/plain", session.staged);
      delete session.staged;
      return;
    }
    if (session.pending) {
      toastManager.add({ type: "info", title: m(msg("Another copy is in progress.")) });
      return;
    }
    const worker = workerRef.current;
    if (!worker) return;
    const pending = Promise.withResolvers<string>();
    session.pending = pending;
    try {
      worker.postMessage({ type: "sheet-copy", sheet: page });
      if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        // Start the clipboard write during the gesture while the worker serializes the sheet.
        const data = pending.promise.then((text) => new Blob([text], { type: "text/plain" }));
        void data.catch(() => undefined);
        try {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
          delete session.pending;
          return;
        } catch {
          // A second native copy can write the staged text when async clipboard access is denied.
        }
      }
      const text = await pending.promise;
      if (clipboardSession.current === session && session.sheet === page) {
        session.staged = text;
        toastManager.add({ type: "info", title: gt("File ready to copy. Press Copy again.") });
      }
    } catch (cause) {
      if (clipboardSession.current === session) {
        toastManager.add({
          type: "error",
          title: gt("Could not copy file"),
          description: thrownErrorMessage(cause, m) ?? gt("Try again."),
        });
      }
    }
    delete session.pending;
  };
  const loadEpubPage = useStableCallback((index: number) =>
    workerRef.current?.postMessage({ type: "epub-page", index }),
  );
  if (error)
    return (
      <div
        role="alert"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
      >
        <p className="text-sm font-medium">
          <T>No preview for this file</T>
        </p>
        <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
          {gt("{error} Save it or open it in another app.", { error })}
        </p>
      </div>
    );
  if (incorrectPassword !== null)
    return (
      <FilePasswordPrompt
        incorrect={incorrectPassword}
        onSubmit={(password) => {
          setIncorrectPassword(null);
          submitPassword.current?.(password);
        }}
      />
    );
  if (notebook)
    return (
      <Suspense fallback={<FileSurfaceLoading />}>
        <NotebookPreview notebook={notebook} sizeBytes={fileSize} />
      </Suspense>
    );
  if (epub)
    return (
      <Suspense fallback={<FileSurfaceLoading />}>
        <EpubViewer
          name={props.name}
          book={epub}
          response={epubPage}
          sizeBytes={fileSize}
          loadPage={loadEpubPage}
        />
      </Suspense>
    );
  const sheet = workbook?.sheets[page];
  const documentPage = previewDocument?.pages[page];
  const navigation = workbook ? "sheet" : (previewDocument?.navigation ?? "slide");
  const documentCount = previewDocument?.pages.length ?? 0;
  const sheetName = (index: number) =>
    workbook?.sheets[index]?.name ?? gt("Sheet {number}", { number: String(index + 1) });
  const pageTitle = (index: number) =>
    previewDocument?.pages[index]?.title ?? gt("Page {number}", { number: String(index + 1) });
  const documentDetails =
    navigation === "slide"
      ? gt("{count, plural, one {{count} slide} other {{count} slides}}", { count: documentCount })
      : gt("{count, plural, one {{count} page} other {{count} pages}}", { count: documentCount });
  const previousLabel = {
    sheet: gt("Previous sheet"),
    page: gt("Previous page"),
    slide: gt("Previous slide"),
  }[navigation];
  const nextLabel = {
    sheet: gt("Next sheet"),
    page: gt("Next page"),
    slide: gt("Next slide"),
  }[navigation];
  const sizeDetails =
    fileSize !== undefined
      ? ` · ${fileSize === 0 ? gt("0 bytes") : formatAttachmentSize(fileSize, messages)}`
      : "";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {count > 0 ? (
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-xs">
          <FileSurfaceAction
            label={previousLabel}
            disabled={page === 0}
            onPress={() => selectPage(page - 1)}
          >
            <ChevronLeftIcon className="size-3.5" />
          </FileSurfaceAction>
          {workbook ? (
            <div className="min-w-0 flex-1">
              <Select
                value={page}
                onValueChange={(value) => {
                  if (value !== null) selectPage(value);
                }}
              >
                <SelectTrigger
                  aria-label={gt("Sheet", { $context: "noun, spreadsheet sheet picker" })}
                  size="xs"
                >
                  <SelectValue>{sheet ? sheetName(page) : undefined}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {workbook.sheets.map((item, index) => (
                    <SelectItem key={index} value={index}>
                      {item.name ?? sheetName(index)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : (
            <span className="flex-1 text-center tabular-nums" aria-live="polite">
              {navigation === "slide"
                ? gt("Slide {page} of {count}", { page: String(page + 1), count: String(count) })
                : gt("Page {page} of {count}", { page: String(page + 1), count: String(count) })}
            </span>
          )}
          <FileSurfaceAction
            label={nextLabel}
            disabled={page + 1 === count}
            onPress={() => selectPage(page + 1)}
          >
            <ChevronRightIcon className="size-3.5" />
          </FileSurfaceAction>
        </div>
      ) : null}
      {props.kind === "ods" && sheet ? (
        <div
          className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-1 border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums"
          role="status"
        >
          {gt("Sheet {page} of {count}", { page: String(page + 1), count: String(count) })} ·{" "}
          {gt("{count, plural, one {{formatted} row} other {{formatted} rows}}", {
            count: sheet.rowCount,
            formatted: sheet.rowCount.toLocaleString(),
          })}{" "}
          ·{" "}
          {gt("{count, plural, one {{formatted} column} other {{formatted} columns}}", {
            count: sheet.columns,
            formatted: sheet.columns.toLocaleString(),
          })}
          {sizeDetails}
        </div>
      ) : null}
      {documentPage ? (
        <>
          <FileSurfaceNotice>
            <T>Text and images. Layout and embedded objects may differ from the original.</T>
          </FileSurfaceNotice>
          <Suspense fallback={<FileSurfaceLoading />}>
            <DocumentPages
              html={documentPage.html}
              name={`${props.name}: ${pageTitle(page)}`}
              details={`${documentDetails}${sizeDetails}`}
            />
          </Suspense>
        </>
      ) : sheet ? (
        <>
          <FileSurfaceNotice>
            {sheet.truncated
              ? props.kind === "ods"
                ? gt(
                    "Cell values only. Charts, images, and formatting are not shown. Limited to 500 rows and 50 columns.",
                  )
                : gt(
                    "Cell values only. Charts, images, and formatting are not shown. Preview limited to 250,000 rows, 1,024 columns, and bounded cell text.",
                  )
              : gt("Cell values only. Charts, images, and formatting are not shown.")}
          </FileSurfaceNotice>
          {sheet.rowCount === 0 ? (
            <p className="p-6 text-xs text-muted-foreground">
              <T>This sheet is empty.</T>
            </p>
          ) : (
            <PreviewPositionKey
              value={filePositionKey === null ? null : `${filePositionKey}:${page}`}
            >
              <VirtualTablePreview
                key={page}
                name={`${props.name}: ${sheetName(page)}`}
                count={sheet.rowCount}
                columns={sheet.columns}
                rowIndexes={sheet.rowIndexes}
                columnIndexes={sheet.columnIndexes}
                onCopyAll={copySheet}
                getRows={(index) => (index === 0 ? sheet.rows : sheetPages.get(`${page}:${index}`))}
                loadPage={(index) => {
                  const key = `${page}:${index}`;
                  if (pendingPages.current.has(key)) return;
                  pendingPages.current.add(key);
                  workerRef.current?.postMessage({ type: "sheet-page", sheet: page, index });
                }}
              />
            </PreviewPositionKey>
          )}
        </>
      ) : (
        <FileSurfaceLoading />
      )}
    </div>
  );
}
