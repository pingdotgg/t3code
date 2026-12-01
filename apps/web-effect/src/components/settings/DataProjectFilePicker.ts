import { ScopedProjectRef } from "@t3tools/contracts";
import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { ArrowDown, ArrowUp, FileImage, Search } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { localFileManagerName } from "../../lib/fileManagerName.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import * as Toast from "../../ui/Toast.ts";
import { Dialog, Kbd, KbdGroup, LucideIcon, PlainButton } from "../../ui/index.ts";
import type { LucideIconNode } from "../../ui/index.ts";

// apps/web's ProjectFaviconPickerDialog: the command palette's chrome over the project's image
// files, with arrow keys moving the highlight and Enter picking it.

export const DataProjectFilePickerMessage = UiSchema.TaggedEnum({
  UpdatedFileQuery: { value: Schema.String },
  SucceededSearchImages: { query: Schema.String, files: Schema.Array(Schema.String) },
  FailedSearchImages: { query: Schema.String, message: Schema.String },
  PressedKey: { key: Schema.String },
  HoveredFile: { index: Schema.Number },
  PressedFile: { path: Schema.String },
  RequestedCloseDialog: {},
  PressedOpenInFileManager: {},
  SucceededPickExternalFile: { path: Schema.NullOr(Schema.String) },
  FailedPickExternalFile: { message: Schema.String },
});
export type DataProjectFilePickerMessage = typeof DataProjectFilePickerMessage.Type;

export const DataProjectFilePickerEvents = UiSchema.TaggedEnum({
  Picked: { path: Schema.String },
  Cancelled: {},
});

class SearchProjectImages extends Command.Service<SearchProjectImages>()(
  "settingsData/SearchProjectImages",
  {
    args: { cwd: Schema.String, project: ScopedProjectRef, query: Schema.String },
    success: DataProjectFilePickerMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ cwd, project, query }) =>
        api.searchImages({ cwd, project, query }).pipe(
          Effect.match({
            onSuccess: (files) =>
              DataProjectFilePickerMessage.SucceededSearchImages({ query, files }),
            onFailure: (error) =>
              DataProjectFilePickerMessage.FailedSearchImages({
                query,
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

/** The desktop app's native image picker, which can choose a file outside the project. */
class PickExternalProjectFavicon extends Command.Service<PickExternalProjectFavicon>()(
  "settingsData/PickExternalProjectFavicon",
  { args: { cwd: Schema.String }, success: DataProjectFilePickerMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ cwd }) =>
        host.pickProjectFavicon(cwd).pipe(
          Effect.match({
            onSuccess: (path) => DataProjectFilePickerMessage.SucceededPickExternalFile({ path }),
            onFailure: (error) =>
              DataProjectFilePickerMessage.FailedPickExternalFile({
                message:
                  (error._tag === "DesktopHostCallError" && error.cause instanceof Error
                    ? error.cause.message
                    : null) ?? error.message,
              }),
          }),
        );
    }),
  );
}

const fileName = (path: string) => path.split("/").findLast(Boolean) ?? path;

function emptyMessage(
  query: string,
  error: string | null,
  pending: boolean,
  m: MFunctionType,
): string {
  if (error !== null) return error;
  if (pending) {
    return query.trim() ? m(msg("Searching project files…")) : m(msg("Indexing project files…"));
  }
  return query.trim() ? m(msg("No matching image files.")) : m(msg("No image files found."));
}

const FooterHint = <M>(h: Html.H<M>, keys: ReadonlyArray<string | LucideIconNode>, label: string) =>
  KbdGroup(h)
    .class("font-sans")
    .children(
      keys.map((key) =>
        Kbd(h)
          .class("bg-foreground/[0.08] font-sans text-foreground")
          .children(typeof key === "string" ? key : LucideIcon(h, key, { size: 12 })),
      ),
      h.span.children(label),
    );

export const DataProjectFilePicker = Html.component({
  name: "DataProjectFilePicker",
  props: Schema.Struct({
    cwd: Schema.String,
    project: ScopedProjectRef,
    projectName: Schema.String,
    /** The desktop app can open its own picker for a project on this machine. */
    canPickExternal: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    query: Schema.String,
    files: Schema.NullOr(Schema.Array(Schema.String)),
    highlighted: Schema.Number,
    error: Schema.NullOr(Schema.String),
    pickingExternal: Schema.Boolean,
  }),
  message: DataProjectFilePickerMessage,
  reads: { i18n: { owner: I18n, optional: true } },
  events: DataProjectFilePickerEvents,
})
  .make({
    init: ($) =>
      $.set({ query: "", files: null, highlighted: 0, error: null, pickingExternal: false }).run(
        SearchProjectImages.make({ cwd: $.props.cwd, project: $.props.project, query: "" }),
      ),
    update: {
      UpdatedFileQuery: ($, { value }) =>
        $.evolve({ query: value, highlighted: 0 }).run(
          SearchProjectImages.make({
            cwd: $.props.cwd,
            project: $.props.project,
            query: value,
          }),
        ),
      SucceededSearchImages: ($, { query, files }) =>
        query === $.model.query ? $.evolve({ files, error: null, highlighted: 0 }) : $.model,
      FailedSearchImages: ($, { query, message }) =>
        query === $.model.query
          ? $.evolve({ files: [], error: messagesFor($.reads.i18n?.locale)(message) })
          : $.model,
      PressedKey: ($, { key }) => {
        const files = $.model.files ?? [];
        if (files.length === 0) return $.model;
        if (key === "Enter") {
          const path = files[$.model.highlighted];
          return path === undefined
            ? $.model
            : $.emit(DataProjectFilePickerEvents.Picked({ path }));
        }
        const delta = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
        return $.evolve({
          highlighted: (index) => (index + delta + files.length) % files.length,
        });
      },
      HoveredFile: ($, { index }) => $.evolve({ highlighted: index }),
      PressedFile: ($, { path }) => $.emit(DataProjectFilePickerEvents.Picked({ path })),
      RequestedCloseDialog: ($) => $.emit(DataProjectFilePickerEvents.Cancelled()),
      PressedOpenInFileManager: ($) =>
        $.model.pickingExternal
          ? $.model
          : $.evolve({ pickingExternal: true }).run(
              PickExternalProjectFavicon.make({ cwd: $.props.cwd }),
            ),
      SucceededPickExternalFile: ($, { path }) => {
        const step = $.evolve({ pickingExternal: false });
        return path === null ? step : step.emit(DataProjectFilePickerEvents.Picked({ path }));
      },
      FailedPickExternalFile: ($, { message }) => {
        const m = messagesFor($.reads.i18n?.locale);
        return $.evolve({ pickingExternal: false }).send(
          Toast.Owner,
          Toast.add({
            id: "project-favicon-picker",
            variant: "error",
            title: m(msg("Could not open image picker")),
            description: message || m(msg("An error occurred.")),
          }),
        );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      const files = model.files ?? [];
      return Dialog.Root(h, {
        key: "project-file-picker",
        props: { open: true },
        onEmit: Dialog.events(h, {
          onClose: () => DataProjectFilePickerMessage.RequestedCloseDialog(),
        }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            position: "top",
            size: "xl",
            showClose: false,
            resolve: m,
            children: [
              dialog
                .title(h.h2)
                .class("sr-only")
                .children(m(msg("Choose project icon"))),
              h.div.class("px-2 py-1.5").children(
                h.div.class("relative flex items-center").children(
                  h.span
                    .class(
                      "pointer-events-none absolute inset-y-0 start-0 flex items-center ps-3 text-icon-muted",
                    )
                    .children(LucideIcon(h, Search, { size: 16 }).attr("class", "translate-x-0.5")),
                  dialog
                    .initialFocus(h.input)
                    .attr("type", "text")
                    .attr("role", "combobox")
                    .attr("aria-expanded", "true")
                    .attr("aria-controls", "project-favicon-results")
                    .attr(
                      "aria-activedescendant",
                      files.length > 0 ? `project-favicon-${model.highlighted}` : undefined,
                    )
                    .attr("aria-label", m(msg("Choose project icon")))
                    .attr("placeholder", m(msg("Search image files…")))
                    .attr("autocomplete", "off")
                    .attr("spellcheck", "false")
                    .class(
                      "h-9.5 w-full min-w-0 rounded-lg bg-transparent ps-9 pe-3 text-base text-foreground outline-none placeholder:text-placeholder sm:h-8.5 sm:ps-[calc(0.5rem+1.5rem)] sm:text-sm",
                    )
                    .value(model.query)
                    .on("input", ({ value }) =>
                      DataProjectFilePickerMessage.UpdatedFileQuery({ value }),
                    )
                    .on(
                      "keydown",
                      ({ key, composing }) =>
                        !composing && (key === "ArrowDown" || key === "ArrowUp" || key === "Enter")
                          ? DataProjectFilePickerMessage.PressedKey({ key })
                          : undefined,
                      { preventDefault: true },
                    ),
                ),
              ),
              h.div
                .attr("id", "project-favicon-results")
                .attr("role", "listbox")
                .class(
                  "max-h-[min(34rem,76vh)] min-h-0 scroll-py-2 overflow-y-auto overflow-x-hidden overscroll-y-contain rounded-t-xl not-empty:p-2",
                )
                .children(
                  files.length === 0
                    ? h.div
                        .attr("role", "status")
                        .class("px-2 py-4 text-center text-sm text-muted-foreground")
                        .children(emptyMessage(model.query, model.error, model.files === null, m))
                    : h.div
                        .attr("role", "group")
                        .attr("aria-label", h.props.projectName)
                        .class("flex flex-col")
                        .children(
                          h.div
                            .attr("role", "presentation")
                            .class("px-2 py-1.5 text-xs font-medium text-muted-foreground")
                            .children(h.props.projectName),
                          files.map((path, index) =>
                            PlainButton(h, {
                              onPress: DataProjectFilePickerMessage.PressedFile({ path }),
                            })
                              .key(path)
                              .attr("id", `project-favicon-${index}`)
                              .attr("role", "option")
                              .attr("tabindex", "-1")
                              .attr("aria-selected", index === model.highlighted ? "true" : "false")
                              .on(
                                "pointerenter",
                                DataProjectFilePickerMessage.HoveredFile({ index }),
                              )
                              .class(
                                "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none aria-selected:bg-accent aria-selected:text-accent-foreground",
                              )
                              .children(
                                LucideIcon(h, FileImage, { size: 16 }).attr(
                                  "class",
                                  "size-4 shrink-0 text-muted-foreground",
                                ),
                                h.span.class("truncate font-medium").children(fileName(path)),
                                h.span
                                  .class("min-w-0 truncate text-xs text-muted-foreground")
                                  .children(path),
                              ),
                          ),
                        ),
                ),
              h.div
                .attr("data-slot", "command-footer")
                .class(
                  "relative flex items-center justify-between gap-2 rounded-b-[calc(var(--radius-2xl)-1px)] border-t border-foreground/[0.07] bg-foreground/[0.025] px-4 py-2.5 text-sm font-medium text-muted-foreground max-sm:flex-col max-sm:items-start",
                )
                .children(
                  h.div
                    .class("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5")
                    .children(
                      FooterHint(h, [ArrowUp, ArrowDown], m(msg("Navigate"))),
                      FooterHint(h, ["Enter"], m(msg("Select icon"))),
                      FooterHint(h, ["Esc"], m(msg("Close"))),
                    ),
                  h.props.canPickExternal === true
                    ? PlainButton(h, {
                        onPress: DataProjectFilePickerMessage.PressedOpenInFileManager(),
                        props: { disabled: model.pickingExternal },
                      })
                        .class(
                          "shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-64",
                        )
                        .children(
                          m(
                            msg("Open in {fileManager}", {
                              fileManager: localFileManagerName(m),
                            }),
                          ),
                        )
                    : null,
                ),
            ],
          }),
      });
    },
  })
  .pipe(
    Component.provide(SearchProjectImages.layer),
    Component.provide(PickExternalProjectFavicon.layer),
  );
