import { Mount } from "@effect/ui";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ComposerApi from "../../../services/ComposerApi.ts";
import { ComposerMessage } from "../composerState.ts";
import { shouldTypeToFocusComposer } from "./typeToFocus.ts";
import type { PromptEditorController, PromptEditorEvent, PromptEditorState } from "./core.ts";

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
    }),
  ),
  openCitationStart: Schema.NullOr(Schema.Number),
  locale: Schema.NullOr(Schema.String),
  attributes: Schema.Record(Schema.String, Schema.String),
};

type Args = Schema.Struct.Type<typeof PromptEditorArgs>;

/** The core's chunk, requested once per page. */
let loadCore: Promise<typeof import("./core.ts")> | null = null;
const core = () => (loadCore ??= import("./core.ts"));

const controllers = new WeakMap<Element, PromptEditorController>();

/** The editor mounted on `host`, once its chunk has loaded. */
export const promptEditorOf = (host: Element): PromptEditorController | undefined =>
  controllers.get(host);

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
});

const messageOf = (event: PromptEditorEvent): ComposerMessage => {
  switch (event._tag) {
    case "Edited":
      return ComposerMessage.EditedPrompt({
        value: event.value,
        cursor: event.cursor,
        textChanged: event.textChanged,
      });
    case "PastedFiles":
      return ComposerMessage.ChoseFiles({ files: [...event.files] });
    case "PastedLongText":
      return ComposerMessage.PastedLongText({ text: event.text });
    case "PressedCitationComment":
      return ComposerMessage.PressedCitationComment({ start: event.start });
    case "PressedCitationSource":
      return ComposerMessage.PressedCitationSource({ path: event.path });
    case "PressedMention":
      return ComposerMessage.PressedMention({ path: event.path });
    case "AnchoredCitation":
      return ComposerMessage.AnchoredCitation({ start: event.start });
  }
};

/**
 * The prompt: apps/web's rich composer on `host`. It reports edits as `EditedPrompt` and takes
 * the draft back from its args, so a value the composer rewrites shows here.
 */
export const MountPromptEditor = Mount.makeStream(
  "t3/ComposerPromptEditor",
  { args: PromptEditorArgs },
  (host: HTMLElement, initial, changes) =>
    Stream.callback<ComposerMessage>((queue) =>
      Effect.gen(function* () {
        let latest = initial;
        let controller: PromptEditorController | null = null;
        let destroyed = false;
        const emit = (event: PromptEditorEvent) => Queue.offerUnsafe(queue, messageOf(event));

        // Until the chunk loads the host takes typing itself, which the editor then starts with.
        host.contentEditable = "true";

        // A press or focus before the chunk loads asks for the caret once the editor is in.
        let wantsFocus = latest.autoFocus;
        // Keys redirected to the prompt before the editor loads, typed once it does.
        let pendingKeys = "";

        const start = () => {
          if (controller !== null || destroyed) return;
          void core().then(({ createPromptEditor }) => {
            if (controller !== null || destroyed) return;
            const typed = latest.value.length === 0 ? (host.textContent ?? "") : "";
            wantsFocus ||= host.contains(document.activeElement);
            host.removeAttribute("contenteditable");
            host.removeAttribute("role");
            host.removeAttribute("aria-multiline");
            for (const name of Object.keys(latest.attributes)) host.removeAttribute(name);
            host.replaceChildren();
            host.dataset.editorLoaded = "true";
            const state = stateOf(latest);
            controller = createPromptEditor(
              host,
              typed.length > 0 ? { ...state, value: typed, cursor: typed.length } : state,
              emit,
            );
            controllers.set(host, controller);
            if (typed.length > 0) {
              emit({ _tag: "Edited", value: typed, cursor: typed.length, textChanged: true });
            }
            if (pendingKeys.length > 0) {
              controller.insertAtEnd(pendingKeys);
              pendingKeys = "";
            } else if (wantsFocus) {
              controller.focusAt(typed.length > 0 ? typed.length : null);
            }
          });
        };

        const onFirstUse = () => {
          wantsFocus = true;
          start();
        };
        host.addEventListener("focusin", onFirstUse);
        host.addEventListener("pointerdown", onFirstUse);
        if (latest.value.length > 0 || latest.autoFocus) start();
        if (latest.autoFocus) host.focus();
        // The editor mounts once the page is idle, so a first click or key finds it ready.
        // Safari has no idle callback; it mounts on the next frame.
        const idle =
          typeof requestIdleCallback === "function"
            ? requestIdleCallback(start, { timeout: 2_000 })
            : (requestAnimationFrame(start), null);

        // apps/web's type-to-focus: a printable key with nothing focused goes into the first prompt.
        const onWindowKey = (event: KeyboardEvent) => {
          if (document.querySelector("[data-composer-prompt]") !== host) return;
          if (!shouldTypeToFocusComposer(event)) return;
          event.preventDefault();
          if (controller !== null) {
            controller.insertAtEnd(event.key);
            return;
          }
          pendingKeys += event.key;
          wantsFocus = true;
          start();
        };
        window.addEventListener("keydown", onWindowKey);

        // Edits made just before leaving may not have reached the composer's saved draft yet.
        const saveTyped = () => {
          const value = controller?.unacknowledged() ?? null;
          if (latest.draftKey !== null && value !== null) {
            ComposerApi.writeDraftTextNow(latest.draftKey, value);
          }
        };
        window.addEventListener("pagehide", saveTyped);

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            destroyed = true;
            host.removeEventListener("focusin", onFirstUse);
            host.removeEventListener("pointerdown", onFirstUse);
            window.removeEventListener("keydown", onWindowKey);
            if (idle !== null) cancelIdleCallback(idle);
            window.removeEventListener("pagehide", saveTyped);
            saveTyped();
            controllers.delete(host);
            controller?.destroy();
          }),
        );

        yield* Effect.forkScoped(
          Stream.runForEach(changes, (args) =>
            Effect.sync(() => {
              latest = args;
              if (controller === null) {
                if (args.value.length > 0) start();
                return;
              }
              controller.update(stateOf(args));
            }),
          ),
        );
      }),
    ),
);
