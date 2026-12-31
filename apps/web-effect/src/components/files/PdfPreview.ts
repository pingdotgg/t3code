import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Queue from "effect/Queue";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";
import { ChevronDown, ChevronUp, Minus, Plus, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  findStepFromShortcut,
  resolveShortcutCommand,
} from "../../lib/keybindings.ts";
import { Button, InputGroup, LucideIcon, type LucideIconNode } from "../../ui/index.ts";
import { FileSaveActions } from "./FileSaveActions.ts";
import { MountPdfPages, type PdfPagesEvent } from "./pdfPages.ts";
import { PDF_MAX_ZOOM, PDF_MIN_ZOOM, stepPdfZoom } from "./pdfLayout.ts";
import {
  isDownloadTooLarge,
  PasswordPrompt,
  PreviewFailure,
  previewFailureText,
  SurfaceFailure,
  SurfaceLoading,
} from "./previewShared.ts";

// apps/web's PdfViewer: pdf.js pages with a page count, page steps, zoom, and Find.

export const PdfPreviewProps = Schema.Struct({
  url: Schema.String,
  /** The file's name, which labels the pages' region. */
  name: Schema.String,
  /** The app and environment share a machine: no download limit, as apps/web's isLocalFile. */
  isLocalFile: Schema.optional(Schema.Boolean),
  /** Names the document, so its place and zoom outlive the preview. */
  positionKey: Schema.optional(Schema.String),
  /** The keymap that names the preview's find shortcut; the defaults without it. */
  keybindings: Schema.optional(ResolvedKeybindingsConfig),
  /** Raised when the connection came back: a document that had not loaded by then loads again. */
  reconnects: Schema.optional(Schema.Number),
  /** apps/web's pdfActions: a workspace file's Save file, which sits in the PDF's toolbar. */
  save: Schema.optional(
    Schema.Struct({
      threadId: Schema.NullOr(ThreadId),
      cwd: Schema.String,
      relativePath: Schema.String,
    }),
  ),
});

const PdfPreviewModel = Schema.Struct({
  revision: Schema.Number,
  /** The reconnects already seen, so only a new one can load the document again. */
  reconnects: Schema.Number,
  allowLargeFile: Schema.Boolean,
  pages: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(Schema.String),
  tooLarge: Schema.NullOr(PreviewFailure),
  incorrectPassword: Schema.NullOr(Schema.Boolean),
  password: Schema.NullOr(Schema.Struct({ seq: Schema.Number, value: Schema.String })),
  current: Schema.Number,
  scale: Schema.Number,
  zoom: Schema.NullOr(Schema.Number),
  jump: Schema.NullOr(Schema.Struct({ seq: Schema.Number, page: Schema.Number })),
  findOpen: Schema.Boolean,
  query: Schema.String,
  matches: Schema.Array(Schema.Number),
  match: Schema.Number,
  finding: Schema.Boolean,
  findError: Schema.NullOr(Schema.String),
});

export const PdfPreviewMessage = UiSchema.TaggedEnum({
  LoadedDocument: { pages: Schema.Number, zoom: Schema.NullOr(Schema.Number) },
  FailedDocument: { message: Schema.String, failure: Schema.NullOr(PreviewFailure) },
  RequestedPassword: { incorrect: Schema.Boolean },
  SubmittedPassword: { password: Schema.String },
  PressedRetry: {},
  PressedLoadAnyway: {},
  ChangedReconnects: { reconnects: Schema.Number },
  ViewedPage: { page: Schema.Number, scale: Schema.Number },
  PinchedZoom: { zoom: Schema.Number },
  PressedPreviousPage: {},
  PressedNextPage: {},
  PressedZoomOut: {},
  PressedZoomIn: {},
  PressedFitWidth: {},
  PressedFindShortcut: {},
  ChangedQuery: { value: Schema.String },
  PressedNextMatch: { backward: Schema.Boolean },
  PressedCloseFind: {},
  StartedSearch: {},
  FoundMatches: { query: Schema.String, matches: Schema.Array(Schema.Number) },
  FailedSearch: { query: Schema.String, message: Schema.String },
});
export type PdfPreviewMessage = typeof PdfPreviewMessage.Type;

const PDF_MAX_ZOOM_LABEL = `${Math.round(PDF_MAX_ZOOM * 100)}%`;
const FindInput = Html.ref("PdfFindInput", "input");
const PagesRegion = Html.ref("PdfPagesRegion", "div");

const focusPages = HtmlCommand.focus(PagesRegion, () => Component.noop);

const fromPages = (event: PdfPagesEvent): PdfPreviewMessage => {
  switch (event._tag) {
    case "Loaded":
      return PdfPreviewMessage.LoadedDocument({ pages: event.pages, zoom: event.zoom });
    case "NeedsPassword":
      return PdfPreviewMessage.RequestedPassword({ incorrect: event.incorrect });
    case "Failed":
      return PdfPreviewMessage.FailedDocument({ message: event.message, failure: event.failure });
    case "Viewed":
      return PdfPreviewMessage.ViewedPage({ page: event.page, scale: event.scale });
    case "Zoomed":
      return PdfPreviewMessage.PinchedZoom({ zoom: event.zoom });
    case "Searching":
      return PdfPreviewMessage.StartedSearch();
    case "Found":
      return PdfPreviewMessage.FoundMatches({ query: event.query, matches: event.matches });
    case "FindFailed":
      return PdfPreviewMessage.FailedSearch({ query: event.query, message: event.message });
  }
};

/**
 * apps/web's find shortcut: a dialog opens with focus on its header, so the Find key pressed
 * anywhere in the viewer's dialog or panel opens Find, except in the file tree, which has its own.
 * Capture runs it ahead of the chat, which takes the key while focus is in a dialog.
 */
const PdfFindShortcut = Mount.makeStream(
  "PdfFindShortcut",
  { args: { keybindings: ResolvedKeybindingsConfig, ready: Schema.Boolean } },
  (root: HTMLElement, initial, changes) =>
    Stream.callback<"find">((queue) =>
      Effect.gen(function* () {
        let { keybindings, ready } = initial;
        const page = root.ownerDocument;
        const onKeyDown = (event: KeyboardEvent) => {
          // Hidden panel tabs stay mounted.
          if (!ready || event.isComposing || root.getClientRects().length === 0) return;
          const focused = page.activeElement;
          const host = root.closest('[role="dialog"], [data-layout-panel]') ?? root;
          if (!host.contains(focused) || focused?.closest("[data-file-browser-panel]")) return;
          const press = {
            key: event.key,
            code: event.code,
            meta: event.metaKey,
            ctrl: event.ctrlKey,
            shift: event.shiftKey,
            alt: event.altKey,
          };
          const context = { previewFocus: true, previewOpen: true, rightPanelOpen: true };
          if (resolveShortcutCommand(press, { keybindings, context }) !== "preview.find") return;
          event.preventDefault();
          event.stopPropagation();
          Queue.offerUnsafe(queue, "find");
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => page.addEventListener("keydown", onKeyDown, { capture: true })),
          () =>
            Effect.sync(() => page.removeEventListener("keydown", onKeyDown, { capture: true })),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            ({ keybindings, ready } = next);
          }),
        ).pipe(Effect.forkScoped);
        return yield* Effect.never;
      }),
    ),
);

const CLOSED_FIND = {
  findOpen: false,
  query: "",
  matches: [],
  match: 0,
  finding: false,
  findError: null,
} as const;

export const PdfPreview = Html.component({
  name: "PdfPreview",
  props: PdfPreviewProps,
  model: PdfPreviewModel,
  message: PdfPreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) => ({
    revision: 0,
    reconnects: $.props.reconnects ?? 0,
    allowLargeFile: false,
    pages: null,
    error: null,
    tooLarge: null,
    incorrectPassword: null,
    password: null,
    current: 0,
    scale: 1,
    zoom: null,
    jump: null,
    ...CLOSED_FIND,
  }),
  update: {
    LoadedDocument: ($, { pages, zoom }) => $.evolve({ pages, zoom, incorrectPassword: null }),
    FailedDocument: ($, { message, failure }) => {
      const m = messagesFor($.reads.i18n.locale);
      const tooLarge = failure !== null && isDownloadTooLarge(failure) ? failure : null;
      return $.evolve({
        error: failure === null ? message : previewFailureText(m, failure),
        tooLarge,
        incorrectPassword: null,
      });
    },
    RequestedPassword: ($, { incorrect }) => $.evolve({ incorrectPassword: incorrect }),
    SubmittedPassword: ($, { password }) =>
      $.evolve({
        incorrectPassword: null,
        password: { seq: ($.model.password?.seq ?? 0) + 1, value: password },
      }),
    PressedRetry: ($) =>
      $.evolve({
        ...CLOSED_FIND,
        revision: $.model.revision + 1,
        pages: null,
        error: null,
        tooLarge: null,
        incorrectPassword: null,
        password: null,
      }),
    PressedLoadAnyway: ($) =>
      $.evolve({
        ...CLOSED_FIND,
        allowLargeFile: true,
        revision: $.model.revision + 1,
        pages: null,
        error: null,
        tooLarge: null,
      }),
    ChangedReconnects: ($, { reconnects }) => {
      if (reconnects === $.model.reconnects) return $.model;
      // apps/web's PdfViewer: one that loaded, is too large, or asks a password stays as it is.
      const unloaded =
        $.model.pages === null && $.model.tooLarge === null && $.model.incorrectPassword === null;
      return unloaded
        ? $.evolve({ reconnects, revision: $.model.revision + 1, error: null })
        : $.evolve({ reconnects });
    },
    ViewedPage: ($, { page, scale }) => $.evolve({ current: page, scale }),
    PinchedZoom: ($, { zoom }) => $.evolve({ zoom, scale: zoom }),
    PressedPreviousPage: ($) => {
      const next = Math.max(0, $.model.current - 1);
      const step = $.evolve({ jump: { seq: ($.model.jump?.seq ?? 0) + 1, page: next } });
      return next <= 0 ? step.run(focusPages) : step;
    },
    PressedNextPage: ($) => {
      const last = ($.model.pages ?? 1) - 1;
      const next = Math.min(last, $.model.current + 1);
      const step = $.evolve({ jump: { seq: ($.model.jump?.seq ?? 0) + 1, page: next } });
      return next >= last ? step.run(focusPages) : step;
    },
    PressedZoomOut: ($) => {
      const next = stepPdfZoom($.model.scale, -1);
      const step = $.evolve({ zoom: next, scale: next });
      return next <= PDF_MIN_ZOOM ? step.run(focusPages) : step;
    },
    PressedZoomIn: ($) => {
      const next = stepPdfZoom($.model.scale, 1);
      const step = $.evolve({ zoom: next, scale: next });
      return next >= PDF_MAX_ZOOM ? step.run(focusPages) : step;
    },
    PressedFitWidth: ($) => $.evolve({ zoom: null }),
    PressedFindShortcut: ($) =>
      $.model.pages === null || $.model.error !== null
        ? $
        : $.evolve({ findOpen: true }).run(
            HtmlCommand.focus(FindInput, () => Component.noop),
            HtmlCommand.select(FindInput, () => Component.noop),
          ),
    // Searching shows from the first key, before the pages' search starts.
    ChangedQuery: ($, { value }) =>
      $.evolve({
        query: value,
        matches: [],
        match: 0,
        findError: null,
        finding: value.trim().length > 0,
      }),
    PressedNextMatch: ($, { backward }) => {
      const { matches } = $.model;
      if ($.model.finding || matches.length === 0) return $;
      const next = ($.model.match + (backward ? -1 : 1) + matches.length) % matches.length;
      return $.evolve({
        match: next,
        jump: { seq: ($.model.jump?.seq ?? 0) + 1, page: matches[next] ?? 0 },
      });
    },
    PressedCloseFind: ($) => $.evolve(CLOSED_FIND).run(focusPages),
    StartedSearch: ($) => $.evolve({ finding: true, findError: null, matches: [], match: 0 }),
    FoundMatches: ($, { query, matches }) =>
      query !== $.model.query ? $ : $.evolve({ finding: false, matches, match: 0 }),
    FailedSearch: ($, { query, message }) =>
      query !== $.model.query
        ? $
        : $.evolve({ finding: false, findError: message, matches: [], match: 0 }),
  },
  subscriptions: ({ props }) => [
    props.reconnects !== undefined &&
      Subscription.make("reconnects", props.reconnects, (reconnects) =>
        Stream.make(PdfPreviewMessage.ChangedReconnects({ reconnects })),
      ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const { pages } = model;
    const ready = pages !== null && model.error === null;
    const keybindings = h.props.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS;
    const findKey = (press: Html.KeyPayload) =>
      ready && !press.composing && model.findOpen && press.key === "Escape"
        ? PdfPreviewMessage.PressedCloseFind()
        : undefined;
    const action = (
      label: string,
      disabled: boolean,
      onPress: PdfPreviewMessage,
      node: LucideIconNode,
    ) =>
      Button(h, { variant: "ghost", size: "icon-xs", disabled, onPress })
        .attr("aria-label", label)
        .attr("title", label)
        .children(LucideIcon(h, node, { size: 14 }));
    const save = h.props.save;
    const saveAction =
      save === undefined
        ? null
        : FileSaveActions(h, { key: "save", props: { ...save, copyUrl: null } });
    const toolbar =
      ready && pages !== null
        ? h.div
            .class(
              "flex min-h-10 shrink-0 flex-wrap items-center gap-y-1 border-b border-border/60 px-1 py-1 text-xs",
            )
            .children(
              h.span
                .class("mr-auto px-1 whitespace-nowrap tabular-nums")
                .attr("aria-live", "polite")
                .children(
                  m(
                    msg`${plural({ count: pages }, { one: part`${{ current: String(model.current + 1) }} / ${{ count: pages }} page`, other: part`${{ current: String(model.current + 1) }} / ${{ count: pages }} pages` })}`,
                  ),
                ),
              action(
                m(msg("Previous page")),
                model.current === 0,
                PdfPreviewMessage.PressedPreviousPage(),
                ChevronUp,
              ),
              action(
                m(msg("Next page")),
                model.current + 1 >= pages,
                PdfPreviewMessage.PressedNextPage(),
                ChevronDown,
              ),
              action(
                m(msg("Zoom out")),
                model.scale <= PDF_MIN_ZOOM,
                PdfPreviewMessage.PressedZoomOut(),
                Minus,
              ),
              Button(h, {
                variant: "ghost",
                size: "xs",
                onPress: PdfPreviewMessage.PressedFitWidth(),
              })
                .class("shrink-0")
                .attr("aria-label", m(msg("Fit width")))
                .children(
                  // Sized to the wider of "Fit width" and the largest zoom, so zooming never
                  // moves the buttons beside it, as apps/web.
                  h.span
                    .attr("data-fit-label", m(msg("Fit width")))
                    .attr("data-max-zoom", PDF_MAX_ZOOM_LABEL)
                    .class(
                      "inline-grid place-items-center tabular-nums before:invisible before:col-start-1 before:row-start-1 before:h-0 before:overflow-hidden before:content-[attr(data-fit-label)] after:invisible after:col-start-1 after:row-start-1 after:h-0 after:overflow-hidden after:content-[attr(data-max-zoom)]",
                    )
                    .children(
                      h.span
                        .class("col-start-1 row-start-1")
                        .children(
                          model.zoom === null
                            ? m(msg("Fit width"))
                            : `${Math.round(model.scale * 100)}%`,
                        ),
                    ),
                ),
              action(
                m(msg("Zoom in")),
                model.scale >= PDF_MAX_ZOOM,
                PdfPreviewMessage.PressedZoomIn(),
                Plus,
              ),
              saveAction,
            )
        : null;
    const findLabel = m(msg("Find in PDF"));
    const hasQuery = model.query.trim().length > 0;
    const findBar =
      ready && model.findOpen
        ? h.div
            .class("absolute top-2 right-3 z-10 w-[min(18rem,calc(100%-1.5rem))]")
            // apps/web's findBarStepFromKey: Mod+(Shift+)G steps from anywhere in the bar.
            .on(
              "keydown",
              (press) => {
                if (press.composing) return undefined;
                const step = findStepFromShortcut(press);
                return step === null
                  ? undefined
                  : PdfPreviewMessage.PressedNextMatch({ backward: step === -1 });
              },
              { preventDefault: true },
            )
            .children(
              InputGroup.Root(h, { size: "lg", variant: "popover" })
                .attr("role", "search")
                .attr("aria-label", findLabel)
                .children(
                  h.input
                    .attr("type", "text")
                    .attr("role", "searchbox")
                    .attr("data-slot", "input-group-control")
                    .attr("aria-label", findLabel)
                    .attr("placeholder", findLabel)
                    .attr("spellcheck", "false")
                    .attr("autocomplete", "off")
                    .ref(FindInput)
                    .class(InputGroup.CONTROL, "text-sm")
                    .value(model.query)
                    .on("input", ({ value }) => PdfPreviewMessage.ChangedQuery({ value }))
                    .on(
                      "keydown",
                      (press) =>
                        press.composing
                          ? undefined
                          : press.key === "Enter"
                            ? PdfPreviewMessage.PressedNextMatch({ backward: press.shift })
                            : findStepFromShortcut(press) !== null
                              ? PdfPreviewMessage.PressedNextMatch({
                                  backward: findStepFromShortcut(press) === -1,
                                })
                              : findKey(press),
                      { preventDefault: true },
                    ),
                  InputGroup.Addon(h, { align: "end" }).children(
                    hasQuery && model.findError === null
                      ? h.span
                          .attr("role", "status")
                          .class("pr-1 text-xs tabular-nums text-muted-foreground")
                          .children(
                            model.finding
                              ? m(msg("Searching…"))
                              : `${model.matches.length > 0 ? model.match + 1 : 0}/${model.matches.length}`,
                          )
                      : null,
                    hasQuery
                      ? Button(h, {
                          variant: "ghost",
                          size: "icon-xs",
                          disabled: model.finding || model.matches.length === 0,
                          onPress: PdfPreviewMessage.PressedNextMatch({ backward: false }),
                        })
                          .attr("aria-label", m(msg("Next matching page")))
                          .children(LucideIcon(h, ChevronDown))
                      : null,
                    Button(h, {
                      variant: "ghost",
                      size: "icon-xs",
                      onPress: PdfPreviewMessage.PressedCloseFind(),
                    })
                      .attr("aria-label", m(msg("Close find")))
                      .children(LucideIcon(h, X)),
                  ),
                ),
              model.findError === null
                ? null
                : h.p
                    .attr("role", "status")
                    .class("mt-1 rounded-md bg-popover p-2 text-xs text-destructive")
                    .children(model.findError),
            )
        : null;
    const pageText = m(msg`Page ${{ number: "\u0000" }}`);
    const pagesRegion = h.div
      .key(`pages:${model.revision}`)
      .ref(PagesRegion)
      .attr("role", "region")
      .attr("aria-label", h.props.name)
      .attr("tabindex", "0")
      .attr("aria-keyshortcuts", "Space Shift+Space")
      .attr("data-workspace-focus-default", "")
      .attr("hidden", model.error !== null || model.incorrectPassword !== null ? "" : undefined)
      .class(
        "relative min-h-0 w-full min-w-0 flex-1 overflow-auto bg-muted/40 scrollbar-gutter-stable",
      )
      .onMount(
        MountPdfPages({
          url: h.props.url,
          allowLargeFile: h.props.isLocalFile === true || model.allowLargeFile,
          positionKey: h.props.positionKey ?? null,
          zoom: model.zoom,
          findOpen: model.findOpen,
          query: model.findOpen && model.findError === null ? model.query : "",
          jump: model.jump,
          password: model.password,
          text: {
            page: pageText,
            renderFailed: m(msg("This PDF page could not render.")),
            tooLong: m(msg("This PDF took too long to load. Try again.")),
            tooManyPages: m(
              msg("Preview limited to 2,000 pages. Save this PDF to read it in full."),
            ),
            unableToOpen: m(msg("Unable to open PDF.")),
            tooMuchText: m(
              msg("This PDF has too much text to search. Save it to search in another app."),
            ),
            couldNotSearch: m(msg("Could not search this PDF.")),
          },
        }).pipe(Mount.map(fromPages)),
      );
    const showLoadAnyway = model.tooLarge !== null && h.props.isLocalFile !== true;
    return h.div
      .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden")
      .on("keydown", findKey, { preventDefault: true })
      .onMount(
        PdfFindShortcut({ keybindings, ready }).pipe(
          Mount.map(() => PdfPreviewMessage.PressedFindShortcut()),
        ),
      )
      .children(
        toolbar,
        h.div.class("relative flex min-h-0 min-w-0 flex-1 flex-col").children(
          findBar,
          model.error !== null
            ? h.div.class("flex min-h-0 flex-1 flex-col").children(
                SurfaceFailure(
                  h,
                  m,
                  model.error,
                  showLoadAnyway ? undefined : PdfPreviewMessage.PressedRetry(),
                  showLoadAnyway
                    ? {
                        onPress: PdfPreviewMessage.PressedLoadAnyway(),
                        sizeBytes: model.tooLarge?.sizeBytes,
                        src: h.props.url,
                      }
                    : undefined,
                ),
                // apps/web: a PDF that failed to show can still be saved, unless Load anyway is offered.
                !showLoadAnyway &&
                  saveAction !== null &&
                  h.div.class("flex justify-center pb-6").children(saveAction),
              )
            : model.incorrectPassword !== null
              ? PasswordPrompt(h, {
                  key: "password",
                  props: { incorrect: model.incorrectPassword },
                  onEmit: (event) =>
                    PdfPreviewMessage.SubmittedPassword({ password: event.password }),
                })
              : pages === null
                ? // Over the pages' region, which keeps its size for the document to lay out in.
                  h.div
                    .class("absolute inset-0 z-10 flex flex-col bg-muted/40")
                    .children(SurfaceLoading(h, m))
                : null,
          pagesRegion,
        ),
      );
  },
});
