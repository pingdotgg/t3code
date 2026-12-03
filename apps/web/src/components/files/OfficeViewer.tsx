import { FilePasswordPrompt } from "./FilePasswordPrompt";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
/* oxlint-disable react/no-array-index-key -- Spreadsheet rows and columns retain their source positions. */
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import type { OfficePreviewKind } from "@t3tools/shared/filePreview";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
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
  const [sheetCopy, setSheetCopy] = useState<Extract<
    OfficeWorkerResult,
    { type: "sheet-copy" }
  > | null>(null);
  const [workbook, setWorkbook] = useState<Workbook | null>(null);
  const [count, setCount] = useState(0);
  const [fileSize, setFileSize] = useState(props.sizeBytes);
  const [page, setPage] = useState(0);
  const filePositionKey = useContext(PreviewPositionKey);
  const workerRef = useRef<Worker | null>(null);
  const copyWaiters = useRef(
    new Set<{
      readonly sheet: number;
      readonly resolve: (text: string) => void;
      readonly reject: (error: Error) => void;
    }>(),
  );
  const selectedSheet = useRef(0);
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
    const rejectCopies = (message: string) => {
      for (const waiter of copyWaiters.current) waiter.reject(new Error(message));
      copyWaiters.current.clear();
    };
    const fail = (message: string) => {
      rejectCopies(message);
      if (!controller.signal.aborted) setError(message);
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
        worker.postMessage({ type: "sheet-copy", sheet: selectedSheet.current });
      } else if (result.type === "sheet-copy") {
        setSheetCopy(result);
        for (const waiter of copyWaiters.current) {
          if (waiter.sheet !== result.sheet) continue;
          waiter.resolve(result.text);
          copyWaiters.current.delete(waiter);
        }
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
      rejectCopies(m(msg("Preview closed.")));
      submitPassword.current = null;
      controller.abort();
      worker.terminate();
      workerRef.current = null;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [props.src, props.kind, props.sizeBytes]);
  const selectPage = (index: number) => {
    if (workbook && index !== selectedSheet.current) {
      selectedSheet.current = index;
      workerRef.current?.postMessage({ type: "sheet-copy", sheet: index });
    }
    setPage(index);
  };
  const copySheet = async (clipboard: DataTransfer, sheet: number, text: string | undefined) => {
    if (text !== undefined) {
      clipboard.setData("text/plain", text);
      return;
    }
    const pending = new Promise<string>((resolve, reject) =>
      copyWaiters.current.add({ sheet, resolve, reject }),
    );
    void pending.catch(() => undefined);
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        try {
          // Start the write within the copy gesture while the worker prepares the sheet text.
          const data = pending.then((value) => new Blob([value], { type: "text/plain" }));
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
          return;
        } catch {
          // A fresh native copy gesture can write the text once it is ready.
        }
      }
      await pending;
      toastManager.add({ type: "info", title: gt`File ready to copy. Press Copy again.` });
    } catch {
      // The preview failed or closed, which it already shows.
    }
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
          {gt`${{ error }} Save it or open it in another app.`}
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
  const copyText = sheetCopy?.sheet === page ? sheetCopy.text : undefined;
  const documentPage = previewDocument?.pages[page];
  const navigation = workbook ? "sheet" : (previewDocument?.navigation ?? "slide");
  const documentCount = previewDocument?.pages.length ?? 0;
  const sheetName = (index: number) =>
    workbook?.sheets[index]?.name ?? gt`Sheet ${{ number: String(index + 1) }}`;
  const pageTitle = (index: number) =>
    previewDocument?.pages[index]?.title ?? gt`Page ${{ number: String(index + 1) }}`;
  const documentDetails =
    navigation === "slide"
      ? gt`${plural(
          { count: documentCount },
          {
            one: part`${{ count: documentCount }} slide`,
            other: part`${{ count: documentCount }} slides`,
          },
        )}`
      : gt`${plural(
          { count: documentCount },
          {
            one: part`${{ count: documentCount }} page`,
            other: part`${{ count: documentCount }} pages`,
          },
        )}`;
  const previousLabel = {
    sheet: gt`Previous sheet`,
    page: gt`Previous page`,
    slide: gt`Previous slide`,
  }[navigation];
  const nextLabel = {
    sheet: gt`Next sheet`,
    page: gt`Next page`,
    slide: gt`Next slide`,
  }[navigation];
  const sizeDetails =
    fileSize !== undefined
      ? ` · ${fileSize === 0 ? gt`0 bytes` : formatAttachmentSize(fileSize, messages)}`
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
                  aria-label={gt({ context: "noun, spreadsheet sheet picker" })`Sheet`}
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
                ? gt`Slide ${{ page: String(page + 1) }} of ${{ count: String(count) }}`
                : gt`Page ${{ page: String(page + 1) }} of ${{ count: String(count) }}`}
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
          {gt`Sheet ${{ page: String(page + 1) }} of ${{ count: String(count) }}`} ·{" "}
          {gt`${plural(
            { count: sheet.rowCount },
            {
              one: part`${{ formatted: sheet.rowCount.toLocaleString() }} row`,
              other: part`${{ formatted: sheet.rowCount.toLocaleString() }} rows`,
            },
          )}`}{" "}
          ·{" "}
          {gt`${plural(
            { count: sheet.columns },
            {
              one: part`${{ formatted: sheet.columns.toLocaleString() }} column`,
              other: part`${{ formatted: sheet.columns.toLocaleString() }} columns`,
            },
          )}`}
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
                ? gt`Cell values only. Charts, images, and formatting are not shown. Limited to 500 rows and 50 columns.`
                : gt`Cell values only. Charts, images, and formatting are not shown. Preview limited to 250,000 rows, 1,024 columns, and bounded cell text.`
              : gt`Cell values only. Charts, images, and formatting are not shown.`}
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
                onCopyAll={(clipboard) => void copySheet(clipboard, page, copyText)}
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
