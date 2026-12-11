import { FilePasswordPrompt } from "../features/files/FilePasswordPrompt";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AsyncResult } from "effect/reactivity";
import { msg, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { FilePreviewLoading, FilePreviewNotice } from "../features/files/FilePreviewFeedback";
import { pdfInitialPage, pdfLinkUrl, preparePdfPreview } from "../lib/pdfPreview";
import { m } from "../i18n/messages";
import { tryOpenExternalUrl } from "../lib/openExternalUrl";
import { ControlPill } from "./ui/ControlPill";
import type { PdfPreviewProps } from "./PdfPreview";

const pdfLoadErrorMessage = (cause: unknown) =>
  cause instanceof Error
    ? (errorDisplayMessage(cause, m) ?? cause.message)
    : m(msg("The PDF could not be loaded."));

const preparedPdfAtom = Atom.family((uri: string) =>
  Atom.make(
    // The downloaded copy lives as long as a viewer reads it; Retry refreshes the atom,
    // which closes the scope and discards the copy before downloading again. Acquisition
    // stays interruptible so closing the viewer aborts the download.
    Effect.acquireRelease(
      Effect.tryPromise({
        try: (signal) => {
          const prepared = preparePdfPreview(uri, signal);
          // An interrupt can land after the copy exists but before acquireRelease owns it.
          signal.addEventListener("abort", () => {
            void prepared.then(
              (file) => file?.dispose(),
              () => undefined,
            );
          });
          return prepared;
        },
        catch: pdfLoadErrorMessage,
      }).pipe(
        Effect.filterOrElse(
          (file) => file !== null,
          () => Effect.interrupt,
        ),
        Effect.interruptible,
      ),
      (file) => Effect.sync(file.dispose),
    ).pipe(
      // Defer react-native-pdf-jsi (including PDFCompressor) until a PDF is ready to render.
      Effect.flatMap((file) =>
        Effect.tryPromise({
          try: async () => {
            const { default: Pdf } = await import("react-native-pdf-jsi");
            return { file, Pdf };
          },
          catch: pdfLoadErrorMessage,
        }),
      ),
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
      onRefreshedUri={(next) => setRetried({ from: props.uri, uri: next })}
    />
  );
}

function PdfPreviewSession(props: {
  readonly uri: string;
  readonly refreshUri: PdfPreviewProps["refreshUri"];
  readonly onRefreshedUri: (uri: string) => void;
}) {
  const gt = useGT();
  const atom = preparedPdfAtom(props.uri);
  const prepared = useAtomValue(atom);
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
  const ready = prepared._tag === "Success" && !prepared.waiting ? prepared.value : null;
  const file = ready?.file ?? null;
  const [challenge, setChallenge] = useState<{ file: typeof file; incorrect: boolean } | null>(
    null,
  );
  const [attempt, setAttempt] = useState<{ file: typeof file; password: string } | null>(null);
  const error =
    file !== null && unrenderable === file
      ? gt`The PDF could not be rendered. It may be damaged.`
      : prepared._tag === "Failure" && !prepared.waiting
        ? Option.getOrElse(AsyncResult.error(prepared), () => gt`The PDF could not be loaded.`)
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
  if (ready === null || localUri === null || retrying)
    return <FilePreviewLoading message={gt`Loading PDF...`} background="card" />;

  const Pdf = ready.Pdf;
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
