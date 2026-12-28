import type { PreviewDownload } from "./previewDownload";
import { FilePasswordPrompt } from "./FilePasswordPrompt";
import { useStableCallback } from "~/hooks/useStableCallback";
import { lazyPanel } from "~/lib/lazyPanel";
import type { OfficePreviewKind } from "@t3tools/shared/filePreview";
import { useMessages, msg, T, useGT } from "gt-react";
import { useEffectEvent, useEffect, useRef, useState } from "react";

import {
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNotice,
  FILE_SURFACE_SUBHEADER_CLASS,
} from "./fileSurfaceChrome";
import {
  officePreviewDownloadLimit,
  type OfficeFileSource,
  type OfficeWorkerResult,
} from "./officePreviewProtocol";
import { readBoundedDocument } from "./readBoundedDocument";
import { previewDownloadFailure, type PreviewFailure } from "./previewFailure";
import { previewErrorText, previewFailureText } from "./previewFailureMessages";

const WordDocument = lazyPanel(() => import("./office/WordDocument"), <FileSurfaceLoading />);
const Spreadsheet = lazyPanel(() => import("./office/Spreadsheet"), <FileSurfaceLoading />);
const Presentation = lazyPanel(() => import("./office/Presentation"), <FileSurfaceLoading />);

export default function OfficeViewer(
  props: OfficeFileSource & {
    readonly kind: Extract<OfficePreviewKind, "docx" | "xlsx" | "pptx">;
  },
) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const handleLoad = useEffectEvent(() => props.onLoad?.());
  const gt = useGT();
  const [incorrectPassword, setIncorrectPassword] = useState<boolean | null>(null);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<PreviewDownload | null>(null);
  const [downloadTooLarge, setDownloadTooLarge] = useState<PreviewFailure | null>(null);
  const [prepared, setPrepared] = useState<Extract<OfficeWorkerResult, { bytes: ArrayBuffer }>>();
  const submitPassword = useRef<((password: string) => void) | null>(null);
  const [details, setDetails] = useState("");
  const fail = useStableCallback((cause: unknown) =>
    setError(previewErrorText(cause, m(msg("Could not render this Office document.")), m)),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the Open XML fetch, preparation worker, and timeout for this source and release them on cleanup.
  useEffect(() => {
    const controller = new AbortController();
    const worker = new Worker(new URL("./officePreview.worker.ts", import.meta.url), {
      type: "module",
    });
    const failure = (cause: unknown) => {
      if (!controller.signal.aborted) fail(cause);
      controller.abort();
      worker.terminate();
    };
    const startTimeout = () =>
      setTimeout(
        () =>
          failure(
            new Error(
              readMessages()(
                msg("This document took too long to preview. Open it in another app."),
              ),
            ),
          ),
        30_000,
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    submitPassword.current = (password) => {
      timer = startTimeout();
      worker.postMessage({ type: "unlock", password }, []);
    };
    worker.addEventListener("error", () =>
      failure(new Error(readMessages()(msg("Could not load the Office viewer.")))),
    );
    worker.addEventListener("messageerror", () =>
      failure(new Error(readMessages()(msg("Could not read the Office viewer response.")))),
    );
    worker.addEventListener("message", (event: MessageEvent<OfficeWorkerResult>) => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      if (event.data.type !== "error") handleLoad();
      if (event.data.type === "password") setIncorrectPassword(event.data.incorrect);
      else if (event.data.type === "error")
        failure(new Error(previewFailureText(event.data, readMessages())));
      else if ("bytes" in event.data) {
        setPrepared(event.data);
        worker.terminate();
      }
    });
    void readBoundedDocument(
      props.src,
      controller.signal,
      props.allowLargeFile ? Infinity : officePreviewDownloadLimit(props.kind),
      { sizeBytes: props.sizeBytes, onProgress: setProgress },
    )
      .then((bytes) => {
        if (!controller.signal.aborted) {
          timer = startTimeout();
          worker.postMessage({ type: "open", kind: props.kind, bytes }, [bytes]);
        }
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setDownloadFailed(true);
        setDownloadTooLarge(previewDownloadFailure(cause));
        failure(cause);
      });
    return () => {
      submitPassword.current = null;
      controller.abort();
      worker.terminate();
      clearTimeout(timer);
    };
  }, [props.src, props.kind, props.sizeBytes, props.allowLargeFile, fail]);
  if (error && downloadTooLarge)
    return (
      <FileSurfaceFailure
        message={error}
        downloadSize={{ src: props.src, sizeBytes: downloadTooLarge?.sizeBytes }}
        onLoadAnyway={props.allowLargeFile ? undefined : props.onLoadAnyway}
      />
    );
  if (error && downloadFailed)
    return <FileSurfaceFailure message={error} onRetry={props.onRetry} />;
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
  if (!prepared) return <FileSurfaceLoading progress={progress} />;
  const Viewer = props.kind === "docx" ? WordDocument : Presentation;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {details ? (
        <div className={FILE_SURFACE_SUBHEADER_CLASS}>
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {details}
            {props.kind !== "xlsx" ? ` · ${gt`Fit to width`}` : ""}
          </span>
        </div>
      ) : null}
      {prepared.truncated ? (
        <FileSurfaceNotice>
          <T>Preview limited. Save it or open it in another app to read the full document.</T>
        </FileSurfaceNotice>
      ) : null}
      {prepared.view ? (
        <Spreadsheet
          bytes={prepared.bytes}
          view={prepared.view}
          onDetails={setDetails}
          onError={fail}
        />
      ) : (
        <Viewer bytes={prepared.bytes} onDetails={setDetails} onError={fail} />
      )}
    </div>
  );
}
