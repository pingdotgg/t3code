import type { DownloadProgress } from "@t3tools/client-runtime/download-progress";
import { FilePasswordPrompt } from "../features/files/FilePasswordPrompt";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";
import Pdf from "react-native-pdf-jsi";

import {
  FileDownloadStatus,
  FilePreviewLoading,
  FilePreviewNotice,
} from "../features/files/FilePreviewFeedback";
import { isFileResponseMismatch } from "../lib/attachmentDownload";
import { pdfInitialPage, pdfLinkUrl, preparePdfPreview } from "../lib/pdfPreview";
import { tryOpenExternalUrl } from "../lib/openExternalUrl";
import { ControlPill } from "./ui/ControlPill";
import type { PdfPreviewProps } from "./PdfPreview";

const pdfProgress = Atom.family((_uri: string) => Atom.make<DownloadProgress | null>(null));

const preparedPdfAtom = Atom.family((uri: string) =>
  Atom.make((get) =>
    // The downloaded copy lives as long as a viewer reads it; Retry refreshes the atom,
    // which closes the scope and discards the copy before downloading again. Acquisition
    // stays interruptible so closing the viewer aborts the download.
    Effect.acquireRelease(
      Effect.tryPromise({
        try: (signal) => {
          const progress = pdfProgress(uri);
          const prepared = preparePdfPreview(uri, signal, (value) =>
            get.set(progress, value),
          ).finally(() => {
            if (!signal.aborted) get.set(progress, null);
          });
          // An interrupt can land after the copy exists but before acquireRelease owns it.
          signal.addEventListener("abort", () => {
            void prepared.then(
              (file) => file?.dispose(),
              () => undefined,
            );
          });
          return prepared;
        },
        catch: (cause) => ({ _tag: "PdfPreparationFailed" as const, cause }),
      }).pipe(
        Effect.filterOrElse(
          (file) => file !== null,
          () => Effect.interrupt,
        ),
        Effect.interruptible,
      ),
      (file) => Effect.sync(file.dispose),
    ),
  ).pipe(Atom.withLabel(`android-pdf-preview:${uri}`)),
);

export function PdfPreview(props: PdfPreviewProps) {
  // A retry can mint a URL on the connection's current address; a new opening URI replaces it.
  const [retried, setRetried] = useState<{ readonly from: string; readonly uri: string } | null>(
    null,
  );
  const uri = retried?.from === props.uri ? retried.uri : props.uri;
  return (
    <PdfPreviewSession
      key={uri}
      uri={uri}
      refreshUri={props.refreshUri}
      onNotPdf={props.onNotPdf}
      onRefreshedUri={(next) => setRetried({ from: props.uri, uri: next })}
    />
  );
}

function PdfPreviewSession(props: {
  readonly uri: string;
  readonly refreshUri: PdfPreviewProps["refreshUri"];
  readonly onNotPdf: PdfPreviewProps["onNotPdf"];
  readonly onRefreshedUri: (uri: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const atom = preparedPdfAtom(props.uri);
  const prepared = useAtomValue(atom);
  const progress = useAtomValue(pdfProgress(props.uri));
  const refresh = useAtomRefresh(atom);
  const [retrying, setRetrying] = useState(false);
  const closed = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a retry that settles after the viewer closes must not start another download
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  const retry = async () => {
    setRetrying(true);
    const next = await props.refreshUri?.().catch(() => null);
    if (closed.current) return;
    setRetrying(false);
    if (next && next !== props.uri) props.onRefreshedUri(next);
    else refresh();
  };
  // A render failure belongs to the downloaded copy that failed; Retry replaces it.
  const [unrenderable, setUnrenderable] = useState<unknown>(null);
  const file = prepared._tag === "Success" && !prepared.waiting ? prepared.value : null;
  const [challenge, setChallenge] = useState<{ file: typeof file; incorrect: boolean } | null>(
    null,
  );
  const [attempt, setAttempt] = useState<{ file: typeof file; password: string } | null>(null);
  const failed = prepared._tag === "Failure" && !prepared.waiting;
  const failure = failed ? Option.getOrNull(AsyncResult.error(prepared))?.cause : undefined;
  const notPdf = props.onNotPdf !== undefined && isFileResponseMismatch(failure);
  const onNotPdf = useEffectEvent(() => props.onNotPdf?.(failure));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands a link that served a web page to the browser once
  useEffect(() => {
    if (notPdf) onNotPdf();
  }, [notPdf]);
  const error =
    file !== null && unrenderable === file
      ? gt`The PDF could not be rendered. It may be damaged.`
      : failed && !notPdf
        ? (errorDisplayMessage(failure, m) ?? m(msg("The PDF could not be loaded.")))
        : null;
  const localUri = file?.uri ?? null;

  if (error && !retrying) {
    return (
      <View className="flex-1 gap-4 bg-card">
        <FilePreviewNotice title={gt`Could not load PDF`}>{error}</FilePreviewNotice>
        <View className="items-center">
          <ControlPill label={gt`Try again`} variant="pill" onPress={() => void retry()} />
        </View>
      </View>
    );
  }
  if (localUri === null && progress && !retrying)
    return (
      <View className="flex-1 justify-center bg-card px-6">
        <FileDownloadStatus progress={progress} />
      </View>
    );
  if (localUri === null || retrying)
    return <FilePreviewLoading message={gt`Loading PDF...`} background="card" />;

  return (
    <View className="flex-1 bg-card">
      {challenge !== null && challenge.file === file ? (
        <FilePasswordPrompt
          incorrect={challenge.incorrect}
          onSubmit={(password) => {
            setAttempt({ file, password });
            setChallenge(null);
          }}
        />
      ) : (
        <Pdf
          password={attempt?.file === file ? attempt?.password : undefined}
          onPasswordRequired={({ incorrect }) => {
            setAttempt(null);
            setChallenge({ file, incorrect });
          }}
          source={{ uri: localUri }}
          initialPage={pdfInitialPage(props.uri) - 1}
          enableAnnotationRendering
          enableDoubleTapZoom
          onLinkPress={({ url: href }) => {
            const url = pdfLinkUrl(href, props.uri);
            if (url !== null) void tryOpenExternalUrl(url, "file-preview");
          }}
          onError={() => {
            setUnrenderable(file);
          }}
          style={{ flex: 1, width: "100%" }}
        />
      )}
    </View>
  );
}
