import { Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { ChevronLeft, ChevronRight } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, LucideIcon, type LucideIconNode } from "../../ui/index.ts";
import { SUBHEADER_CLASS } from "../panel/chrome.ts";
import { mountSlides, mountWord, type Renderer } from "./openXml/pages.ts";
import type { WorkbookView } from "./openXml/spreadsheet.ts";
import {
  NoPreview,
  PasswordPrompt,
  type PreviewFailure,
  previewErrorText,
  previewFailureText,
  readPreviewBytes,
  SurfaceLoading,
  SurfaceNotice,
} from "./previewShared.ts";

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
});

const Request = Schema.Struct({ value: Schema.String, id: Schema.Number });
const ScrollRequest = Schema.Struct({ index: Schema.Number, id: Schema.Number });

const OpenXmlPreviewModel = Schema.Struct({
  error: Schema.NullOr(Schema.String),
  incorrectPassword: Schema.NullOr(Schema.Boolean),
  unlock: Schema.NullOr(Request),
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
  Failed: { message: Schema.String },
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

/** Downloads the file, prepares it in apps/web's office worker, then mounts its renderer. */
function openEngine(
  node: HTMLElement,
  args: { readonly url: string; readonly kind: OpenXmlKind; readonly locale: string },
  emit: (message: OpenXmlPreviewMessage) => void,
) {
  const m = messagesFor(args.locale);
  const controller = new AbortController();
  const worker = new Worker(
    new URL("../../../../web/src/components/files/officePreview.worker.ts", import.meta.url),
    { type: "module" },
  );
  let renderer: Renderer | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    controller.abort();
    worker.terminate();
    clearTimeout(timer);
    renderer?.close();
    renderer = null;
  };
  const failure = (cause: unknown) => {
    if (controller.signal.aborted) return;
    stop();
    emit(
      OpenXmlPreviewMessage.Failed({
        message: previewErrorText(m, cause, m(msg("Could not render this Office document."))),
      }),
    );
  };
  const startTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () =>
        failure(
          new Error(m(msg("This document took too long to preview. Open it in another app."))),
        ),
      30_000,
    );
  };
  startTimeout();
  worker.addEventListener("error", () =>
    failure(new Error(m(msg("Could not load the Office viewer.")))),
  );
  worker.addEventListener("messageerror", () =>
    failure(new Error(m(msg("Could not read the Office viewer response.")))),
  );
  worker.addEventListener("message", (event: MessageEvent<PrepareResult>) => {
    if (controller.signal.aborted) return;
    clearTimeout(timer);
    const result = event.data;
    if (result.type === "password") {
      emit(OpenXmlPreviewMessage.RequestedPassword({ incorrect: result.incorrect }));
      return;
    }
    if (result.type === "error") {
      failure(new Error(previewFailureText(m, result)));
      return;
    }
    worker.terminate();
    emit(OpenXmlPreviewMessage.Prepared({ truncated: result.truncated }));
    const callbacks = {
      opened: (details: string) => emit(OpenXmlPreviewMessage.Opened({ details })),
      details: (details: string) => emit(OpenXmlPreviewMessage.ChangedDetails({ details })),
      page: (index: number, count: number) =>
        emit(OpenXmlPreviewMessage.ChangedSlide({ index, count })),
      error: failure,
    };
    const view = result.view;
    if (view) {
      // The selection model ships with the spreadsheet, so Word and PowerPoint never load it.
      void import("./openXml/spreadsheet.ts")
        .then(({ mountSpreadsheet }) => {
          if (!controller.signal.aborted)
            renderer = mountSpreadsheet(node, result.bytes, view, m, callbacks);
        })
        .catch(failure);
      return;
    }
    renderer =
      args.kind === "docx"
        ? mountWord(node, result.bytes, m, callbacks)
        : mountSlides(node, result.bytes, m, callbacks);
  });
  const tooLarge = m(msg("Preview limited to files under 50 MB."));
  void readPreviewBytes(args.url, OFFICE_PREVIEW_MAX_BYTES, tooLarge, m, controller.signal)
    .then((bytes) => {
      if (!controller.signal.aborted) {
        worker.postMessage({ type: "open", kind: args.kind, bytes }, [bytes]);
      }
    })
    .catch(failure);
  return {
    unlock: (password: string) => {
      if (controller.signal.aborted) return;
      startTimeout();
      worker.postMessage({ type: "unlock", password }, []);
    },
    scrollTo: (index: number) => renderer?.scrollTo(index),
    close: stop,
  };
}

const MountOpenXmlEngine = Mount.makeStream(
  "OpenXmlEngine",
  {
    args: {
      url: Schema.String,
      kind: OpenXmlKind,
      locale: Schema.String,
      unlock: Schema.NullOr(Request),
      scroll: Schema.NullOr(ScrollRequest),
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.callback<OpenXmlPreviewMessage>((queue) =>
      Effect.gen(function* () {
        const engine = yield* Effect.acquireRelease(
          Effect.sync(() =>
            openEngine(node, initial, (message) => Queue.offerUnsafe(queue, message)),
          ),
          (opened) => Effect.sync(opened.close),
        );
        let unlockId = initial.unlock?.id ?? 0;
        let scrollId = initial.scroll?.id ?? 0;
        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            if (args.unlock !== null && args.unlock.id !== unlockId) {
              unlockId = args.unlock.id;
              engine.unlock(args.unlock.value);
            }
            if (args.scroll !== null && args.scroll.id !== scrollId) {
              scrollId = args.scroll.id;
              engine.scrollTo(args.scroll.index);
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export const OpenXmlPreview = Html.component({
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
      incorrectPassword: null,
      unlock: null,
      truncated: false,
      opened: false,
      details: "",
      slide: 0,
      slides: 0,
      scroll: null,
    }),
  update: {
    RequestedPassword: ($, { incorrect }) => $.evolve({ incorrectPassword: incorrect }),
    SubmittedPassword: ($, { password }) =>
      $.evolve({
        incorrectPassword: null,
        unlock: { value: password, id: ($.model.unlock?.id ?? 0) + 1 },
      }),
    Prepared: ($, { truncated }) => $.evolve({ truncated, unlock: null }),
    Opened: ($, { details }) => $.evolve({ opened: true, details }),
    ChangedDetails: ($, { details }) => $.evolve({ details }),
    ChangedSlide: ($, { index, count }) => $.evolve({ slide: index, slides: count }),
    PressedSlide: ($, { index }) =>
      index < 0 || index >= $.model.slides
        ? $
        : $.evolve({ slide: index, scroll: { index, id: ($.model.scroll?.id ?? 0) + 1 } }),
    Failed: ($, { message }) => $.evolve({ error: message }),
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
                  msg("Slide {page} of {count}", {
                    page: String(model.slide + 1),
                    count: String(model.slides),
                  }),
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
      h.div
        .key(`engine:${props.url}:${props.kind}`)
        .class(ready ? "flex min-h-0 flex-1 flex-col" : "hidden")
        .onMount(
          MountOpenXmlEngine({
            url: props.url,
            kind: props.kind,
            locale,
            unlock: model.unlock,
            scroll: model.scroll,
          }),
        ),
    );
  },
});
