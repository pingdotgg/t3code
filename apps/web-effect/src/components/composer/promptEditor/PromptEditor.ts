import { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { RICH_TEXT_FORMATTING_CHORDS } from "../../../lib/keybindings.ts";
import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type {
  PromptEditorController,
  PromptEditorEvent as EditorEvent,
  PromptEditorState,
} from "./core.ts";

/**
 * What the prompt reports. `Left` is focus leaving it: the host reports it rather than an `on`
 * handler, which would take every focusout under the composer surface's own handler.
 */
export type PromptEditorEvent = EditorEvent | { readonly _tag: "Left" };

// The rich prompt is apps/web's Tiptap editor. Its code is a chunk of its own, loaded once the
// page is idle, or sooner when the draft has text or the prompt is used.

const PromptEditorArgs = {
  draftKey: Schema.NullOr(Schema.String),
  value: Schema.String,
  cursor: Schema.NullOr(Schema.Number),
  disabled: Schema.Boolean,
  richText: Schema.Boolean,
  autoFocus: Schema.Boolean,
  skills: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      label: Schema.String,
      description: Schema.NullOr(Schema.String),
    }),
  ),
  models: Schema.Array(
    Schema.Struct({ instanceId: Schema.String, model: Schema.String, label: Schema.String }),
  ),
  records: Schema.Array(
    Schema.Struct({
      contextId: Schema.String,
      title: Schema.NullOr(Schema.String),
      previewUrl: Schema.NullOr(Schema.String),
      size: Schema.optional(Schema.NullOr(Schema.String)),
      video: Schema.optional(Schema.Boolean),
      upload: Schema.optional(Schema.Literals(["uploading", "failed"])),
      uploadError: Schema.optional(Schema.NullOr(Schema.String)),
      reattach: Schema.optional(Schema.Boolean),
      label: Schema.optional(Schema.String),
      ariaLabel: Schema.optional(Schema.String),
      machine: Schema.optional(EnvironmentMachineKind),
      details: Schema.optional(Schema.String),
      /** apps/web's file excerpt chip: quoted file lines, drawn with the quote glyph. */
      quote: Schema.optional(Schema.Boolean),
      thread: Schema.optional(
        Schema.Struct({
          environmentId: Schema.String,
          threadId: Schema.String,
          title: Schema.String,
          unreadable: Schema.Boolean,
        }),
      ),
    }),
  ),
  openCitationStart: Schema.NullOr(Schema.Number),
  locale: Schema.NullOr(Schema.String),
  attributes: Schema.Record(Schema.String, Schema.String),
  /** The largest pasted text the draft can attach as a file; null when it can attach none. */
  pasteAttachLimit: Schema.NullOr(Schema.Number),
  /** The draft's records, which a copy of their chips carries, and where they were copied. */
  copyContext: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: Schema.NullOr(ThreadId),
    records: Schema.Array(ComposerContextRecord),
  }),
  appFormattingChords: Schema.Array(Schema.Literals(RICH_TEXT_FORMATTING_CHORDS)),
  secretPaste: Schema.Struct({ store: Schema.Boolean, requestScope: Schema.NullOr(Schema.String) }),
  /**
   * Raised to ask for the text to send. Edits reach the composer through this mount's events, so
   * under load a key press can arrive before the last edits do; the answer follows them all.
   */
  submitRequest: Schema.Number,
  codeLanguage: Schema.NullOr(
    Schema.Struct({ seq: Schema.Number, anchorId: Schema.String, language: Schema.String }),
  ),
};

type Args = Schema.Struct.Type<typeof PromptEditorArgs>;

const stateOf = (args: Args): PromptEditorState => ({
  draftKey: args.draftKey,
  value: args.value,
  cursor: args.cursor,
  disabled: args.disabled,
  richText: args.richText,
  skills: args.skills,
  models: args.models,
  records: args.records,
  openCitationStart: args.openCitationStart,
  locale: args.locale ?? undefined,
  attributes: args.attributes,
  pasteAttachLimit: args.pasteAttachLimit,
  copyContext: args.copyContext,
  appFormattingChords: args.appFormattingChords,
  secretPaste: args.secretPaste,
  codeLanguage: args.codeLanguage,
});

/**
 * The prompt: apps/web's rich composer on `host`. It reports what the user did as
 * `PromptEditorEvent`s and takes the draft back from its args, so a value the composer rewrites
 * shows here. Focusing `host` focuses the editor with the caret at the args' cursor, which is how
 * `HtmlCommand.focus` on the host's ref places the caret.
 */
const IDLE_CARET_DELAY_MS = 15_000;

/**
 * apps/web's installSteadyIdleCaret: 15 seconds after the last key, click or caret move in the
 * focused editor, its caret stops blinking until the next one.
 */
const steadyIdleCaret = (host: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const view = host.ownerDocument.defaultView;
      if (view === null || view.CSS?.supports?.("caret-animation", "manual") !== true) {
        return () => {};
      }
      const controller = new AbortController();
      let timer: number | undefined;
      let activeUntil = 0;
      let composing = false;
      const focused = () => host.contains(host.ownerDocument.activeElement);
      const clearIdle = () => {
        view.clearTimeout(timer);
        timer = undefined;
        delete host.dataset.idleCaret;
      };
      const settle = () => {
        const remaining = activeUntil - view.performance.now();
        if (remaining > 0) {
          timer = view.setTimeout(settle, remaining);
          return;
        }
        timer = undefined;
        if (focused() && !composing) host.dataset.idleCaret = "";
      };
      const wake = () => {
        activeUntil = view.performance.now() + IDLE_CARET_DELAY_MS;
        if (timer !== undefined) return;
        delete host.dataset.idleCaret;
        timer = view.setTimeout(settle, IDLE_CARET_DELAY_MS);
      };
      const options = { signal: controller.signal };
      for (const type of ["focusin", "keydown", "pointerdown", "beforeinput"]) {
        host.addEventListener(type, wake, options);
      }
      host.addEventListener("compositionstart", () => ((composing = true), wake()), options);
      host.addEventListener("compositionend", () => ((composing = false), wake()), options);
      host.addEventListener("focusout", clearIdle, options);
      host.ownerDocument.addEventListener(
        "selectionchange",
        () => {
          if (focused()) wake();
        },
        options,
      );
      if (focused()) wake();
      return () => {
        controller.abort();
        clearIdle();
      };
    }),
    (stop) => Effect.sync(stop),
  );

export const MountPromptEditor = Mount.makeStream(
  "t3/ComposerPromptEditor",
  { args: PromptEditorArgs },
  (host: HTMLElement, initial, changes) =>
    Stream.callback<PromptEditorEvent>(
      Effect.fnUntraced(function* (queue) {
        let latest = initial;
        let controller: PromptEditorController | null = null;
        // Until the chunk loads, the host is the prompt: it takes focus and typing itself, which
        // the editor then starts with.
        let wantsFocus = latest.autoFocus;
        const emit = (event: PromptEditorEvent) => Queue.offerUnsafe(queue, event);

        // Ends with the mount's Scope: a chunk that loads after the element left builds nothing.
        const loading = yield* Effect.acquireRelease(
          Effect.sync(() => ({ cancelled: false, started: false })),
          (loading) => Effect.sync(() => void (loading.cancelled = true)),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => controller?.destroy()));

        const onHostFocus = (event: FocusEvent) => {
          if (event.target === host) controller?.focusAt(latest.cursor);
        };

        const attach = (createPromptEditor: (typeof import("./core.ts"))["createPromptEditor"]) => {
          if (loading.cancelled || controller !== null) return;
          // The host shows none of the draft, so its text is what was typed into it before now.
          const typedHere = host.textContent ?? "";
          const typed = typedHere.length === 0 ? "" : latest.value + typedHere;
          wantsFocus ||= host.contains(host.ownerDocument.activeElement);
          host.removeAttribute("contenteditable");
          host.removeAttribute("role");
          host.removeAttribute("aria-multiline");
          for (const name of Object.keys(latest.attributes)) host.removeAttribute(name);
          host.replaceChildren();
          host.dataset.editorLoaded = "true";
          // Focusable only from script, so a focus Command reaches the editor through it.
          host.tabIndex = -1;
          const state = stateOf(latest);
          controller = createPromptEditor(
            host,
            typed.length > 0 ? { ...state, value: typed, cursor: typed.length } : state,
            emit,
          );
          if (typed.length > 0) {
            emit({
              _tag: "Edited",
              value: typed,
              cursor: typed.length,
              selectionEnd: typed.length,
              textChanged: true,
            });
          }
          // apps/web's editor takes focus as it mounts only when nothing else holds it, or it was
          // already in the prompt: focus that moved to a menu or a field while it loaded stays.
          const active = host.ownerDocument.activeElement;
          const focusFree =
            active === null || active === host.ownerDocument.body || host.contains(active);
          if (wantsFocus && focusFree) {
            controller.focusAt(typed.length > 0 ? typed.length : latest.cursor);
          }
        };

        const start = () => {
          if (loading.started || loading.cancelled) return;
          loading.started = true;
          void import("./core.ts").then((core) => attach(core.createPromptEditor));
        };

        host.contentEditable = "true";
        const onFirstUse = () => {
          wantsFocus = true;
          start();
        };
        const onFocusOut = () => emit({ _tag: "Left" });
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            host.addEventListener("focusin", onFirstUse);
            host.addEventListener("pointerdown", onFirstUse);
            host.addEventListener("focus", onHostFocus);
            host.addEventListener("focusout", onFocusOut);
          }),
          () =>
            Effect.sync(() => {
              host.removeEventListener("focusin", onFirstUse);
              host.removeEventListener("pointerdown", onFirstUse);
              host.removeEventListener("focus", onHostFocus);
              host.removeEventListener("focusout", onFocusOut);
            }),
        );

        yield* steadyIdleCaret(host);

        if (latest.value.length > 0 || latest.autoFocus) start();
        if (latest.autoFocus) host.focus();
        // The editor mounts once the page is idle, so a first click or key finds it ready.
        // Safari has no idle callback; it mounts on the next frame.
        const view = host.ownerDocument.defaultView;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            view === null
              ? null
              : typeof view.requestIdleCallback === "function"
                ? { idle: view.requestIdleCallback(start, { timeout: 2_000 }) }
                : { frame: view.requestAnimationFrame(start) },
          ),
          (handle) =>
            Effect.sync(() => {
              if (handle === null || view === null) return;
              if ("idle" in handle) view.cancelIdleCallback(handle.idle);
              else view.cancelAnimationFrame(handle.frame);
            }),
        );

        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            const asked = args.submitRequest > latest.submitRequest;
            latest = args;
            if (controller === null) {
              if (asked) {
                // Until the editor loads, what was typed into the host is the prompt.
                const typed = host.textContent ?? "";
                const value = typed.length === 0 ? args.value : args.value + typed;
                emit({
                  _tag: "SubmitRequested",
                  seq: args.submitRequest,
                  value,
                  cursor: value.length,
                });
              }
              if (args.value.length > 0) start();
              return;
            }
            controller.update(stateOf(args));
            if (asked)
              emit({ _tag: "SubmitRequested", seq: args.submitRequest, ...controller.current() });
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);
