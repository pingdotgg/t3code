import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { msg } from "gt-i18n";
import { ChevronLeft, ChevronRight } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, LucideIcon, type LucideIconNode } from "../../ui/index.ts";
import { SUBHEADER_CLASS } from "../panel/chrome.ts";
import { mountSlides, mountWord, type Renderer } from "./openXml/pages.ts";
import type { WorkbookView } from "./openXml/spreadsheet.ts";
import {
  isDownloadTooLarge,
  NoPreview,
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

// apps/web's OpenXmlOfficeViewer: apps/web's office worker prepares (and decrypts) the file, then
// its document, presentation or workbook worker renders it.

const OFFICE_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;

const OpenXmlKind = Schema.Literals(["docx", "xlsx", "pptx"]);
type OpenXmlKind = typeof OpenXmlKind.Type;

export const OpenXmlPreviewProps = Schema.Struct({
  url: Schema.String,
  name: Schema.String,
  kind: OpenXmlKind,
  theme: Schema.Literals(["dark", "light"]),
  /** The app and environment share a machine: no download limit, as apps/web's isLocalFile. */
  isLocalFile: Schema.optional(Schema.Boolean),
});

const ScrollRequest = Schema.Struct({ index: Schema.Number, id: Schema.Number });

const OpenXmlPreviewModel = Schema.Struct({
  error: Schema.NullOr(Schema.String),
  /** The download passed the preview's limit; Load anyway reads it whole. */
  tooLarge: Schema.NullOr(Schema.Struct({ sizeBytes: Schema.optional(Schema.Number) })),
  allowLargeFile: Schema.Boolean,
  incorrectPassword: Schema.NullOr(Schema.Boolean),
  /** The file is ready for its renderer. */
  prepared: Schema.Boolean,
  truncated: Schema.Boolean,
  opened: Schema.Boolean,
  details: Schema.String,
  slide: Schema.Number,
  slides: Schema.Number,
  scroll: Schema.NullOr(ScrollRequest),
});

const OpenXmlPreviewMessage = UiSchema.TaggedEnum({
  RequestedPassword: { incorrect: Schema.Boolean },
  SubmittedPassword: { password: Schema.String },
  Prepared: { truncated: Schema.Boolean },
  Opened: { details: Schema.String },
  ChangedDetails: { details: Schema.String },
  ChangedSlide: { index: Schema.Number, count: Schema.Number },
  PressedSlide: { index: Schema.Number },
  Failed: { failure: PreviewFailure },
  PressedLoadAnyway: {},
});
type OpenXmlPreviewMessage = typeof OpenXmlPreviewMessage.Type;

type Prepared = {
  readonly type: OpenXmlKind;
  readonly bytes: ArrayBuffer;
  readonly truncated: boolean;
  readonly view: WorkbookView | undefined;
};

type PrepareResult =
  | { readonly type: "password"; readonly incorrect: boolean }
  | ({ readonly type: "error" } & PreviewFailure)
  | Prepared;

type PrepareRequest =
  | { readonly type: "open"; readonly kind: OpenXmlKind; readonly bytes: ArrayBuffer }
  | { readonly type: "unlock"; readonly password: string };

const VIEWER_CODE = "openxml-viewer";

/**
 * One preview's file on its way to the renderer: apps/web's office worker prepares (and
 * decrypts) it, and the prepared file waits here for the renderer's mount.
 */
class OpenXmlSession extends Context.Service<
  OpenXmlSession,
  {
    readonly worker: PreviewWorkerHost<PrepareRequest, PrepareResult>;
    readonly prepared: Ref.Ref<Option.Option<Prepared>>;
  }
>()("@t3tools/web-effect/components/files/OpenXmlPreview/OpenXmlSession") {
  static readonly layer = Layer.effect(
    OpenXmlSession,
    Effect.gen(function* () {
      return {
        worker: yield* makePreviewWorkerHost<PrepareRequest, PrepareResult>({
          url: new URL(
            "../../../../web/src/components/files/officePreview.worker.ts",
            import.meta.url,
          ),
          viewerCode: VIEWER_CODE,
          timeoutCode: "office-timeout",
        }),
        prepared: yield* Ref.make(Option.none<Prepared>()),
      };
    }),
  );
}

/** A renderer's or reader's failure: a code translated in `update`, else its own text. */
const failureOf = (cause: unknown): PreviewFailure =>
  Predicate.hasProperty(cause, "code") && typeof cause.code === "string"
    ? { code: cause.code, message: cause.code }
    : { message: cause instanceof Error ? cause.message : "" };

const failed = (error: PreviewError) =>
  OpenXmlPreviewMessage.Failed({
    failure:
      error.code === undefined
        ? { message: error.message }
        : {
            code: error.code,
            message: error.message,
            ...(error.sizeBytes === undefined ? {} : { sizeBytes: error.sizeBytes }),
          },
  });

/** The worker's answer: a password ask, a failure, or the file ready for its renderer. */
const settle = (
  session: OpenXmlSession["Service"],
  result: PrepareResult,
): Effect.Effect<OpenXmlPreviewMessage> => {
  if (result.type === "password") {
    return Effect.succeed(OpenXmlPreviewMessage.RequestedPassword({ incorrect: result.incorrect }));
  }
  if (result.type === "error") {
    const { type: _type, ...failure } = result;
    return Effect.succeed(OpenXmlPreviewMessage.Failed({ failure }));
  }
  return Ref.set(session.prepared, Option.some(result)).pipe(
    Effect.andThen(session.worker.stop),
    Effect.as(OpenXmlPreviewMessage.Prepared({ truncated: result.truncated })),
  );
};

/** Downloads the file and prepares it in a fresh worker; 30 s, as apps/web's. */
class PrepareOpenXml extends Command.Service<PrepareOpenXml>()("t3/files/PrepareOpenXml", {
  args: { url: Schema.String, kind: OpenXmlKind, allowLargeFile: Schema.Boolean },
  success: OpenXmlPreviewMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const session = yield* OpenXmlSession;
      const http = yield* HttpClient.HttpClient;
      return ({ url, kind, allowLargeFile }) =>
        Effect.gen(function* () {
          yield* session.worker.start;
          const bytes = yield* readPreviewBytes(
            url,
            allowLargeFile ? Infinity : OFFICE_PREVIEW_MAX_BYTES,
          ).pipe(Effect.provideService(HttpClient.HttpClient, http));
          const result = yield* session.worker.ask(
            { type: "open", kind, bytes },
            { answers: () => true, timeout: "30 seconds", transfer: [bytes] },
          );
          return yield* settle(session, result);
        }).pipe(Effect.catch((error) => Effect.succeed(failed(error))));
    }),
  );
}

class UnlockOpenXml extends Command.Service<UnlockOpenXml>()("t3/files/UnlockOpenXml", {
  args: { password: Schema.String },
  success: OpenXmlPreviewMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const session = yield* OpenXmlSession;
      return ({ password }) =>
        session.worker
          .ask({ type: "unlock", password }, { answers: () => true, timeout: "30 seconds" })
          .pipe(
            Effect.flatMap((result) => settle(session, result)),
            Effect.catch((error) => Effect.succeed(failed(error))),
          );
    }),
  );
}

/** Mounts the prepared file's renderer: its document, presentation or workbook. */
const MountOpenXmlRenderer = Mount.makeStream(
  "OpenXmlRenderer",
  {
    args: {
      kind: OpenXmlKind,
      locale: Schema.String,
      scroll: Schema.NullOr(ScrollRequest),
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.map(OpenXmlSession, (session) =>
        Stream.callback<OpenXmlPreviewMessage>((queue) =>
          Effect.gen(function* () {
            const prepared = yield* Ref.get(session.prepared);
            if (Option.isNone(prepared)) return;
            const { bytes, view } = prepared.value;
            const m = messagesFor(initial.locale);
            const fail = (cause: unknown) =>
              Queue.offerUnsafe(queue, OpenXmlPreviewMessage.Failed({ failure: failureOf(cause) }));
            const callbacks = {
              opened: (details: string) =>
                Queue.offerUnsafe(queue, OpenXmlPreviewMessage.Opened({ details })),
              details: (details: string) =>
                Queue.offerUnsafe(queue, OpenXmlPreviewMessage.ChangedDetails({ details })),
              page: (index: number, count: number) =>
                Queue.offerUnsafe(queue, OpenXmlPreviewMessage.ChangedSlide({ index, count })),
              error: fail,
            };
            const mounted: Effect.Effect<Renderer, PreviewError> =
              view === undefined
                ? Effect.sync(() =>
                    initial.kind === "docx"
                      ? mountWord(node, bytes, m, callbacks)
                      : mountSlides(node, bytes, m, callbacks),
                  )
                : // The selection model ships with the spreadsheet, so Word and PowerPoint never load it.
                  Effect.tryPromise({
                    try: () => import("./openXml/spreadsheet.ts"),
                    catch: (cause) => new PreviewError(failureOf(cause)),
                  }).pipe(
                    Effect.map(({ mountSpreadsheet }) =>
                      mountSpreadsheet(node, bytes, view, m, callbacks),
                    ),
                  );
            const renderer = yield* Effect.acquireRelease(mounted, (opened) =>
              Effect.sync(opened.close),
            ).pipe(
              Effect.tapError((cause) => Effect.sync(() => fail(cause))),
              Effect.option,
            );
            if (Option.isNone(renderer)) return;
            let scrollId = initial.scroll?.id ?? 0;
            yield* Stream.runForEach(changes, ({ scroll }) =>
              Effect.sync(() => {
                if (scroll === null || scroll.id === scrollId) return;
                scrollId = scroll.id;
                renderer.value.scrollTo(scroll.index);
              }),
            ).pipe(Effect.forkScoped);
          }),
        ),
      ),
    ),
);

export const OpenXmlPreviewNoDeps = Html.component({
  name: "OpenXmlPreview",
  props: OpenXmlPreviewProps,
  model: OpenXmlPreviewModel,
  message: OpenXmlPreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) =>
    $.set({
      error: null,
      tooLarge: null,
      allowLargeFile: $.props.isLocalFile === true,
      incorrectPassword: null,
      prepared: false,
      truncated: false,
      opened: false,
      details: "",
      slide: 0,
      slides: 0,
      scroll: null,
    }).run(
      PrepareOpenXml.make({
        url: $.props.url,
        kind: $.props.kind,
        allowLargeFile: $.props.isLocalFile === true,
      }),
    ),
  update: {
    RequestedPassword: ($, { incorrect }) => $.evolve({ incorrectPassword: incorrect }),
    SubmittedPassword: ($, { password }) =>
      $.evolve({ incorrectPassword: null }).run(UnlockOpenXml.make({ password })),
    Prepared: ($, { truncated }) => $.evolve({ prepared: true, truncated }),
    Opened: ($, { details }) => $.evolve({ opened: true, details }),
    ChangedDetails: ($, { details }) => $.evolve({ details }),
    ChangedSlide: ($, { index, count }) => $.evolve({ slide: index, slides: count }),
    PressedSlide: ($, { index }) =>
      index < 0 || index >= $.model.slides
        ? $
        : $.evolve({ slide: index, scroll: { index, id: ($.model.scroll?.id ?? 0) + 1 } }),
    Failed: ($, { failure }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({
        error:
          failure.code === undefined && failure.message === ""
            ? m(msg("Could not render this Office document."))
            : previewFailureText(m, failure),
        tooLarge: isDownloadTooLarge(failure)
          ? failure.sizeBytes === undefined
            ? {}
            : { sizeBytes: failure.sizeBytes }
          : null,
      });
    },
    PressedLoadAnyway: ($) =>
      $.evolve({ error: null, tooLarge: null, allowLargeFile: true }).run(
        PrepareOpenXml.make({ url: $.props.url, kind: $.props.kind, allowLargeFile: true }),
      ),
  },
  view: (h, model) => {
    const props = h.props;
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    const ready = model.opened && model.incorrectPassword === null;
    const icon = (node: LucideIconNode) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");
    const slideButton = (label: string, index: number, disabled: boolean, node: LucideIconNode) =>
      Button(h, {
        variant: "ghost",
        size: "icon-sm",
        disabled,
        onPress: OpenXmlPreviewMessage.PressedSlide({ index }),
      })
        .class("shrink-0")
        .attr("aria-label", label)
        .attr("title", label)
        .children(icon(node));

    if (model.error !== null && model.tooLarge !== null)
      return SurfaceFailure(
        h,
        m,
        model.error,
        undefined,
        model.allowLargeFile
          ? undefined
          : {
              onPress: OpenXmlPreviewMessage.PressedLoadAnyway(),
              sizeBytes: model.tooLarge.sizeBytes,
              src: props.url,
            },
      );
    if (model.error !== null) return NoPreview(h, m, model.error);
    return h.div.class("flex min-h-0 flex-1 flex-col overflow-hidden").children(
      model.incorrectPassword !== null
        ? PasswordPrompt(h, {
            key: "password",
            props: { incorrect: model.incorrectPassword },
            onEmit: (event) =>
              OpenXmlPreviewMessage.SubmittedPassword({ password: event.password }),
          })
        : null,
      !ready && model.incorrectPassword === null ? SurfaceLoading(h, m) : null,
      ready && model.details !== ""
        ? h.div.class(SUBHEADER_CLASS).children(
            h.span
              .class("text-xs text-muted-foreground")
              .attr("aria-live", "polite")
              .children(
                props.kind === "xlsx"
                  ? model.details
                  : `${model.details} · ${m(msg("Fit to width"))}`,
              ),
          )
        : null,
      ready && model.truncated
        ? SurfaceNotice(
            h,
            m(msg("Preview limited. Save it or open it in another app to read the full document.")),
          )
        : null,
      ready && props.kind === "pptx" && model.slides > 0
        ? h.div.class(SUBHEADER_CLASS).children(
            slideButton(m(msg("Previous slide")), model.slide - 1, model.slide === 0, ChevronLeft),
            h.span
              .class("flex-1 text-center text-xs tabular-nums")
              .attr("aria-live", "polite")
              .children(
                m(
                  msg`Slide ${{ page: String(model.slide + 1) }} of ${{ count: String(model.slides) }}`,
                ),
              ),
            slideButton(
              m(msg("Next slide")),
              model.slide + 1,
              model.slide + 1 === model.slides,
              ChevronRight,
            ),
          )
        : null,
      model.prepared
        ? h.div
            .key(`renderer:${props.url}:${props.kind}`)
            .class(ready ? "flex min-h-0 flex-1 flex-col" : "hidden")
            .onMount(MountOpenXmlRenderer({ kind: props.kind, locale, scroll: model.scroll }))
        : null,
    );
  },
});

export const OpenXmlPreview = OpenXmlPreviewNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(PrepareOpenXml.layer, UnlockOpenXml.layer).pipe(
      Layer.provideMerge(OpenXmlSession.layer),
      Layer.provide(FetchHttpClient.layer),
    ),
    { local: true },
  ),
);
