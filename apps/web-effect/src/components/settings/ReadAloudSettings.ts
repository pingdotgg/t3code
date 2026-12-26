import { AuthFilesystemReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { CLOUD_SPEECH_PROVIDER_NAMES } from "@t3tools/contracts/speech";
import {
  CloudSpeechSynthesisProvider,
  READ_ALOUD_LABELS,
  READ_ALOUD_SPEEDS,
  ReadAloudSettings,
  SpeechSynthesisCatalog,
  SpeechSynthesisModelInstall,
  WORD_TIMING_MODEL_ID,
} from "@t3tools/contracts/readAloud";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { foldSearchText } from "@t3tools/shared/path";
import {
  isSpeechModelBusyError,
  speechModelDownloadErrorDetail,
} from "@t3tools/client-runtime/voice-input";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { DeviceRow } from "./DataProjectScope.ts";
import * as Html from "effect/ui/html/Html";
import { msg, part, plural, type M } from "gt-i18n";
import { ArrowDownUp, Check, Download, KeyRound, Languages, Star, Trash2, Unplug, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import { LiveReadAloudState } from "../../queries/LiveReadAloud.ts";
import { GetCloudSpeechKeys } from "../../queries/settings/GetCloudSpeechKeys.ts";
import { GetReadAloudCatalog } from "../../queries/settings/GetReadAloudCatalog.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import { LiveSystemVoices } from "../../queries/settings/LiveSystemVoices.ts";
import { LiveVoiceEnvironments } from "../../queries/settings/LiveVoiceEnvironments.ts";
import { ReadAloud, type ReadAloudModelAction } from "../../services/ReadAloud.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import {
  Badge,
  Button,
  InputGroup,
  LucideIcon,
  Menu,
  SearchInput,
  Settings,
  Switch,
  Tooltip,
  Input,
} from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { preferredSpeechLanguages } from "../desktop/speech/dictation.ts";
import { DataSelectComponent, SettingsSelect } from "./DataSelect.ts";
import { catalogCombobox } from "./CatalogCombobox.ts";
import { ReadAloudKeyDialog } from "./ReadAloudKeyDialog.ts";
import {
  formatModelSize,
  languageLabel,
  orderSpeechLanguages,
  searchSpeechLanguages,
} from "./voiceModelBrowserLogic.ts";

const PREVIEW_ID = "read-aloud-preview";
const ModelAction = Schema.Literals(["download", "cancel", "remove"]);
/** What a model action's failure says: its action's message, or that another one is running. */
const ModelError = Schema.Union([
  Schema.Literals(["download", "cancel", "remove", "busy"]),
  /** The environment's own reason a download failed. */
  Schema.Struct({ detail: Schema.String }),
]);

const BUSY_MESSAGE = msg(
  "Only one model can be downloaded or changed at a time. Wait for the current one to finish, then try again.",
);

const modelErrorText = (error: typeof ModelError.Type, m: M) =>
  typeof error !== "string"
    ? error.detail
    : error === "busy"
      ? m(BUSY_MESSAGE)
      : error === "download"
        ? m(msg("Could not download the model. Check the environment’s connection and disk space."))
        : m(msg("Could not change the model. Try again."));

const busyOf = (error: { readonly cause: unknown }) => isSpeechModelBusyError(error.cause);

/** What a failed action shows: another change running, the server's reason, or the action's. */
const modelErrorOf = (
  action: typeof ModelAction.Type,
  outcome: { readonly busy: boolean; readonly detail: string | null },
): typeof ModelError.Type =>
  outcome.busy
    ? "busy"
    : action === "download" && outcome.detail !== null
      ? { detail: outcome.detail }
      : action;

const settingsOf = (
  settings: AsyncResult.AsyncResult<{ readonly readAloud: ReadAloudSettings }, unknown>,
) => (AsyncResult.isSuccess(settings) ? settings.value.readAloud : null);

const progressOf = (install: SpeechSynthesisModelInstall) =>
  install.downloaded === undefined || install.size === 0
    ? 0
    : Math.min(100, (install.downloaded / install.size) * 100);

const isDownloading = (install: SpeechSynthesisModelInstall | undefined) =>
  install?.state === "downloading" || install?.state === "verifying";

/** Reads the read-aloud catalog again, after a change or to follow a download. */
class RefreshReadAloudCatalog extends Command.Service<RefreshReadAloudCatalog>()(
  "t3/settings/RefreshReadAloudCatalog",
  { success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => GetReadAloudCatalog.invalidate().pipe(Effect.as(Component.noop))),
  );
}

/** Reads the catalog and the environment's saved keys again once the key dialog closes. */
class RefreshAfterKeyDialog extends Command.Service<RefreshAfterKeyDialog>()(
  "t3/settings/RefreshAfterReadAloudKeyDialog",
  { success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      GetReadAloudCatalog.invalidate().pipe(
        Effect.andThen(GetCloudSpeechKeys.invalidate()),
        Effect.as(Component.noop),
      ),
    ),
  );
}

/** A download, cancel or delete on the environment; the catalog is read again either way. */
const runModelAction = Effect.fn("ReadAloudSettings.runModelAction")(function* (
  environmentId: EnvironmentId,
  action: ReadAloudModelAction,
  modelId: string,
) {
  const readAloud = yield* ReadAloud;
  return yield* readAloud.changeModel(environmentId, action, modelId).pipe(
    Effect.map((catalog) => ({
      failed: false,
      busy: false,
      detail: null,
      installed:
        catalog.models.find((entry) => entry.id === modelId)?.install?.state === "installed",
    })),
    Effect.catch((error) =>
      Effect.succeed({
        failed: true,
        busy: busyOf(error),
        detail: speechModelDownloadErrorDetail(error.cause) ?? null,
        installed: false,
      }),
    ),
    Effect.tap(() => GetReadAloudCatalog.invalidate()),
  );
});

const progressLine = <Msg>(
  h: Html.H<Msg>,
  m: M,
  install: SpeechSynthesisModelInstall,
  label: string,
) => {
  const progress = progressOf(install);
  return h.div.class("mt-2").children(
    h.div
      .attr("role", "progressbar")
      .attr("aria-label", label)
      .attr("aria-valuemin", "0")
      .attr("aria-valuemax", "100")
      .attr("aria-valuenow", String(Math.round(progress)))
      .class("h-1 overflow-hidden rounded-full bg-muted forced-colors:border")
      .children(
        h.div
          .class("h-full bg-primary transition-[width] duration-200 forced-colors:bg-[Highlight]")
          .style({ width: `${progress}%` }),
      ),
    h.p
      .class("mt-1 text-2xs text-muted-foreground")
      .children(
        install.state === "verifying"
          ? m(msg("Verifying download…"))
          : m(msg`${{ percent: Math.round(progress) }}% downloaded`),
      ),
  );
};

// apps/web's WordTimingRow: the environment's model that times spoken words for providers that
// report none.

const WordTimingMessage = UiSchema.TaggedEnum({
  PressedAction: { action: ModelAction },
  CompletedAction: {
    action: ModelAction,
    failed: Schema.Boolean,
    busy: Schema.Boolean,
    detail: Schema.NullOr(Schema.String),
  },
  TickedProgress: {},
});

class RunWordTimingAction extends Command.Service<RunWordTimingAction>()(
  "t3/settings/RunWordTimingAction",
  { args: { environmentId: EnvironmentId, action: ModelAction }, success: WordTimingMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<ReadAloud>();
      return ({ environmentId, action }) =>
        runModelAction(environmentId, action, WORD_TIMING_MODEL_ID).pipe(
          Effect.map(({ failed, busy, detail }) =>
            WordTimingMessage.CompletedAction({ action, failed, busy, detail }),
          ),
          Effect.provideContext(context),
        );
    }),
  );
}

const ReadAloudWordTiming = Html.component({
  name: "ReadAloudWordTiming",
  props: Schema.Struct({ environmentId: EnvironmentId, install: SpeechSynthesisModelInstall }),
  model: Schema.Struct({ requesting: Schema.Boolean, error: Schema.NullOr(ModelError) }),
  message: WordTimingMessage,
  reads: { i18n: I18n },
  queries: {
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
})
  .make({
    init: () => ({ requesting: false, error: null }),
    update: {
      PressedAction: ($, { action }) =>
        $.set({ requesting: true, error: null }).run(
          RunWordTimingAction.make({ environmentId: $.props.environmentId, action }),
        ),
      CompletedAction: ($, { action, failed, busy, detail }) =>
        $.set({ requesting: false, error: failed ? modelErrorOf(action, { busy, detail }) : null }),
      TickedProgress: ($) => $.run(RefreshReadAloudCatalog.make({})),
    },
    subscriptions: ({ model, props }) =>
      (isDownloading(props.install) || model.requesting) && !model.requesting
        ? [
            Subscription.make(
              "word-timing-progress",
              Stream.tick("1 second").pipe(
                Stream.drop(1),
                Stream.map(() => WordTimingMessage.TickedProgress()),
              ),
            ),
          ]
        : [],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { install } = h.props;
      const grants = AsyncResult.isSuccess(h.queries.grants) ? h.queries.grants.value : null;
      const canManage = grantsScope(grants, AuthSettingsWriteScope);
      const downloading = isDownloading(install);
      const progress = progressOf(install);
      const deleteLabel = m(msg("Delete the word timing model"));
      return Settings.Row(h, {
        title: m(msg("Word timing")),
        description:
          model.error !== null
            ? h.span
                .attr("role", "alert")
                .class("text-destructive")
                .children(modelErrorText(model.error, m))
            : downloading
              ? install.state === "verifying"
                ? m(msg("Verifying download…"))
                : m(msg`${{ percent: Math.round(progress) }}% downloaded`)
              : m(
                  msg(
                    "Follows each spoken word exactly and starts reading right at the word you pick. Without it, the highlight is estimated. The model is for non-commercial use only.",
                  ),
                ),
        control: downloading
          ? Button(h, {
              size: "icon-sm",
              variant: "outline",
              disabled: !canManage,
              onPress: WordTimingMessage.PressedAction({ action: "cancel" }),
            })
              .attr("aria-label", m(msg("Cancel word timing download")))
              .children(LucideIcon(h, X, { size: 14 }))
          : install.state === "installed"
            ? Tooltip.Trigger(h, {
                key: "delete-word-timing",
                label: deleteLabel,
                render: (trigger) =>
                  Button(h, {
                    element: trigger(h.button),
                    size: "icon-sm",
                    variant: "outline",
                    disabled: !canManage || model.requesting,
                    onPress: WordTimingMessage.PressedAction({ action: "remove" }),
                  })
                    .attr("aria-label", deleteLabel)
                    .children(LucideIcon(h, Trash2, { size: 16 })),
              })
            : Button(h, {
                size: "sm",
                variant: "outline",
                disabled: !canManage || model.requesting,
                onPress: WordTimingMessage.PressedAction({ action: "download" }),
              }).children(
                LucideIcon(h, Download, { size: 16 }),
                m(msg`Download ${{ size: formatModelSize(install.size, h.reads.i18n.locale) }}`),
              ),
      });
    },
  })
  .pipe(
    Component.provide([
      GetSessionGrants.layer,
      RunWordTimingAction.layer,
      RefreshReadAloudCatalog.layer,
    ]),
  );

// apps/web's LocalSpeechModelBrowser: read aloud's local models, browsed like transcription
// models: by name, language and size, with "Use existing" for files already on the environment.

type LocalModel = SpeechSynthesisCatalog["models"][number];
const LocalSort = Schema.Literals(["recommended", "size"]);
const isLocalSort = Schema.is(LocalSort);
const OpenMenu = Schema.NullOr(Schema.Literals(["languages", "sort"]));

const LocalModelsMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { value: Schema.String },
  ChangedMenu: { menu: OpenMenu },
  UpdatedLanguageSearch: { value: Schema.String },
  PickedLanguage: { code: Schema.String },
  PickedAllLanguages: {},
  PickedSort: { sort: LocalSort },
  ToggledDownloadedOnly: {},
  UpdatedExistingPath: { value: Schema.String },
  SubmittedExistingPath: {},
  CompletedLink: {
    failed: Schema.Boolean,
    busy: Schema.optional(Schema.Boolean),
    detail: Schema.optional(Schema.String),
  },
  PressedModelAction: { action: ModelAction, modelId: Schema.String },
  CompletedModelAction: {
    action: ModelAction,
    modelId: Schema.String,
    failed: Schema.Boolean,
    busy: Schema.Boolean,
    detail: Schema.NullOr(Schema.String),
    installed: Schema.Boolean,
  },
  PressedUseModel: { modelId: Schema.String },
  TickedProgress: {},
});

const LocalModelsEvents = UiSchema.TaggedEnum({
  SelectedModel: { modelId: Schema.String },
  /** A download finished, so read aloud switches to the model. */
  DownloadedModel: { modelId: Schema.String },
});

class RunLocalModelAction extends Command.Service<RunLocalModelAction>()(
  "t3/settings/RunReadAloudModelAction",
  {
    args: { environmentId: EnvironmentId, action: ModelAction, modelId: Schema.String },
    success: LocalModelsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<ReadAloud>();
      return ({ environmentId, action, modelId }) =>
        runModelAction(environmentId, action, modelId).pipe(
          Effect.map((outcome) =>
            LocalModelsMessage.CompletedModelAction({ action, modelId, ...outcome }),
          ),
          Effect.provideContext(context),
        );
    }),
  );
}

class LinkLocalModels extends Command.Service<LinkLocalModels>()(
  "t3/settings/LinkReadAloudModels",
  { args: { environmentId: EnvironmentId, path: Schema.String }, success: LocalModelsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const readAloud = yield* ReadAloud;
      return ({ environmentId, path }) =>
        readAloud.linkModels(environmentId, path).pipe(
          Effect.match({
            onSuccess: () => LocalModelsMessage.CompletedLink({ failed: false }),
            onFailure: (error) => {
              const detail = speechModelDownloadErrorDetail(error.cause);
              return LocalModelsMessage.CompletedLink({
                failed: true,
                busy: busyOf(error),
                ...(detail === undefined ? {} : { detail }),
              });
            },
          }),
          Effect.tap(() => GetReadAloudCatalog.invalidate()),
        );
    }),
  );
}

const sortLabel = (sort: typeof LocalSort.Type, m: M) =>
  sort === "size" ? m(msg("Smallest")) : m(msg("Recommended"));

const ReadAloudLocalModels = Html.component({
  name: "ReadAloudLocalModels",
  props: Schema.Struct({
    environmentId: EnvironmentId,
    models: SpeechSynthesisCatalog.fields.models,
    selectedModel: Schema.String,
    /** Why this device's model choice is read-only in the page's scope, if it is. */
    lock: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({
    search: Schema.String,
    menu: OpenMenu,
    languageSearch: Schema.String,
    selection: Schema.NullOr(Schema.Array(Schema.String)),
    sort: LocalSort,
    downloadedOnly: Schema.Boolean,
    existingPath: Schema.String,
    linking: Schema.Boolean,
    /** Why linking failed: nothing at the path, or another model's change is running. */
    linkFailed: Schema.Union([
      Schema.Boolean,
      Schema.Literal("busy"),
      Schema.Struct({ detail: Schema.String }),
    ]),
    requesting: Schema.Record(Schema.String, Schema.Boolean),
    errors: Schema.Record(Schema.String, ModelError),
  }),
  message: LocalModelsMessage,
  events: LocalModelsEvents,
  reads: { i18n: I18n },
  queries: {
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
})
  .make({
    init: () => ({
      search: "",
      menu: null,
      languageSearch: "",
      selection: null,
      sort: "recommended" as const,
      downloadedOnly: false,
      existingPath: "",
      linking: false,
      linkFailed: false,
      requesting: {},
      errors: {},
    }),
    update: {
      UpdatedSearch: ($, { value }) => $.evolve({ search: value }),
      ChangedMenu: ($, { menu }) =>
        $.evolve({ menu, languageSearch: menu === "languages" ? $.model.languageSearch : "" }),
      UpdatedLanguageSearch: ($, { value }) => $.evolve({ languageSearch: value }),
      PickedLanguage: ($, { code }) => {
        const current = selectedLanguages($.model.selection, $.props.models);
        return $.evolve({
          selection: current.includes(code)
            ? current.filter((language) => language !== code)
            : [...current, code],
        });
      },
      PickedAllLanguages: ($) => $.evolve({ selection: [] }),
      PickedSort: ($, { sort }) => $.evolve({ sort, menu: null }),
      ToggledDownloadedOnly: ($) => $.evolve({ downloadedOnly: !$.model.downloadedOnly }),
      UpdatedExistingPath: ($, { value }) => $.evolve({ existingPath: value }),
      SubmittedExistingPath: ($) => {
        const path = $.model.existingPath.trim();
        if (path === "" || $.model.linking) return $;
        return $.evolve({ linking: true, linkFailed: false }).run(
          LinkLocalModels.make({ environmentId: $.props.environmentId, path }),
        );
      },
      CompletedLink: ($, { failed, busy, detail }) =>
        $.evolve(
          failed
            ? {
                linking: false,
                linkFailed: busy === true ? "busy" : detail === undefined ? true : { detail },
              }
            : { linking: false, linkFailed: false, existingPath: "" },
        ),
      PressedModelAction: ($, { action, modelId }) =>
        $.evolve({
          requesting: (current) => ({ ...current, [modelId]: true }),
          errors: (current) => {
            const { [modelId]: _cleared, ...rest } = current;
            return rest;
          },
        }).run(RunLocalModelAction.make({ environmentId: $.props.environmentId, action, modelId })),
      CompletedModelAction: ($, { action, modelId, failed, busy, detail, installed }) => {
        const step = $.evolve({
          requesting: (current) => {
            const { [modelId]: _done, ...rest } = current;
            return rest;
          },
          errors: (current) =>
            failed ? { ...current, [modelId]: modelErrorOf(action, { busy, detail }) } : current,
        });
        // A cancelled download also resolves, with the model still downloadable.
        return action === "download" && installed
          ? step.emit(LocalModelsEvents.DownloadedModel({ modelId }))
          : step;
      },
      PressedUseModel: ($, { modelId }) => $.emit(LocalModelsEvents.SelectedModel({ modelId })),
      TickedProgress: ($) => $.run(RefreshReadAloudCatalog.make({})),
    },
    // Polls the environment's download progress while one runs, as apps/web does each second.
    subscriptions: ({ props }) =>
      props.models.some((entry) => isDownloading(entry.install))
        ? [
            Subscription.make(
              "read-aloud-download-progress",
              Stream.tick("1 second").pipe(
                Stream.drop(1),
                Stream.map(() => LocalModelsMessage.TickedProgress()),
              ),
            ),
          ]
        : [],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const locale = h.reads.i18n.locale;
      const { models, selectedModel } = h.props;
      const grants = AsyncResult.isSuccess(h.queries.grants) ? h.queries.grants.value : null;
      const canManage = grantsScope(grants, AuthSettingsWriteScope);
      const canReadFiles = grantsScope(grants, AuthFilesystemReadScope);
      const spoken = [...new Set(models.flatMap((entry) => entry.languages ?? []))];
      const selected = selectedLanguages(model.selection, models);
      const languages = orderSpeechLanguages(spoken, preferredSpeechLanguages(), locale);
      const visibleLanguages = searchSpeechLanguages(languages, model.languageSearch, locale);
      const needle = model.languageSearch.trim() !== "";
      const query = foldSearchText(model.search.trim());
      const order = (entry: LocalModel) =>
        entry.id === selectedModel
          ? 0
          : entry.install?.state === "installed"
            ? 1
            : isDownloading(entry.install)
              ? 2
              : 3;
      const shown = models
        .filter(
          (entry) =>
            selected.every((code) => entry.languages?.includes(code) ?? true) &&
            (!model.downloadedOnly || entry.install?.state === "installed") &&
            (!query || foldSearchText(`${entry.name} ${entry.description ?? ""}`).includes(query)),
        )
        .toSorted((left, right) =>
          model.sort === "size"
            ? (left.install?.size ?? 0) - (right.install?.size ?? 0)
            : order(left) - order(right) ||
              Number(right.recommended === true) - Number(left.recommended === true),
        );
      const current = models.find((entry) => entry.id === selectedModel);
      const rendered = current && !shown.includes(current) ? [current, ...shown] : shown;
      const languagesLabel =
        selected.length === 0
          ? m(msg("All languages"))
          : selected.map((code) => languageLabel(code, locale)).join(", ");
      const languageMenu = Menu.Root(h, {
        key: "read-aloud-languages",
        props: {
          open: model.menu === "languages",
          align: "end",
          query: model.languageSearch,
          filter: null,
          items: [
            ...(needle
              ? []
              : [{ value: "", label: m(msg("All languages")), checked: selected.length === 0 }]),
            ...visibleLanguages.map((code) => ({
              value: code,
              label: languageLabel(code, locale),
              checked: selected.includes(code),
            })),
          ],
        },
        onEmit: (event) =>
          event._tag === "RequestedQuery"
            ? LocalModelsMessage.UpdatedLanguageSearch({ value: event.query })
            : Menu.events(h, {
                onOpen: () => LocalModelsMessage.ChangedMenu({ menu: "languages" }),
                onClose: () => LocalModelsMessage.ChangedMenu({ menu: null }),
                onPick: (value) =>
                  value === ""
                    ? LocalModelsMessage.PickedAllLanguages()
                    : LocalModelsMessage.PickedLanguage({ code: value }),
              })(event),
        view: (menu) =>
          h.span.class("contents").children(
            Button(h, { variant: "outline", element: menu.trigger({ element: h.button }) })
              .attr("aria-label", m(msg`Filter by language: ${{ languagesLabel }}`))
              .class("max-w-56")
              .children(
                LucideIcon(h, Languages, { size: 16 }),
                h.span
                  .class("hidden truncate @min-[34rem]/voice-models:inline")
                  .children(languagesLabel),
              ),
            Menu.Popup(h, menu, { overflow: "contained" })
              .class("flex flex-col")
              .children(
                h.label.class("block min-w-0 shrink-0 cursor-text px-2 pt-1.5 pb-1").children(
                  h.div
                    .class(
                      "relative flex -translate-y-px items-center border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring",
                    )
                    .children(
                      h.span
                        .attr("aria-hidden", "true")
                        .class(
                          "pointer-events-none absolute top-1.5 left-0 flex text-muted-foreground/55",
                        )
                        .children(Icons.search(h, 16)),
                      menu
                        .input(
                          h.input
                            .attr(
                              "aria-label",
                              m(msg({ context: "spoken languages" })`Search languages`),
                            )
                            .attr(
                              "placeholder",
                              m(msg({ context: "spoken languages" })`Search languages`),
                            )
                            .class(
                              "h-6.5 w-full min-w-0 bg-transparent ps-5 pe-[calc(--spacing(2.5)-1px)] text-sm leading-6.5 outline-none placeholder:text-muted-foreground",
                            )
                            .onMount(Menu.KeepEscapeInMenu({})),
                        )
                        .value(model.languageSearch),
                    ),
                ),
                menu.list(h.div).children(
                  h.div
                    .attr("role", "group")
                    .attr("aria-label", m(msg("Browse models by language")))
                    .class("max-h-72 overflow-y-auto")
                    .children(
                      needle
                        ? null
                        : Menu.CheckboxItem(h, menu, { value: "", closeOnClick: false })
                            .key("all")
                            .children(
                              h.span.class("col-start-2").children(m(msg("All languages"))),
                            ),
                      visibleLanguages.map((code) =>
                        Menu.CheckboxItem(h, menu, { value: code, closeOnClick: false })
                          .key(code)
                          .children(
                            h.span.class("col-start-2").children(languageLabel(code, locale)),
                          ),
                      ),
                      visibleLanguages.length === 0
                        ? h.p
                            .class("px-2 py-1.5 text-sm text-muted-foreground")
                            .children(m(msg("No languages match.")))
                        : null,
                    ),
                ),
              ),
          ),
      });
      const sorts = LocalSort.literals;
      const sortMenu = Menu.Root(h, {
        key: "read-aloud-sort",
        props: {
          open: model.menu === "sort",
          align: "end",
          items: [
            ...sorts.map((sort) => ({
              value: sort,
              label: sortLabel(sort, m),
              checked: model.sort === sort,
            })),
            {
              value: "downloaded",
              label: m(msg("Downloaded only")),
              checked: model.downloadedOnly,
            },
          ],
        },
        onEmit: Menu.events(h, {
          onOpen: () => LocalModelsMessage.ChangedMenu({ menu: "sort" }),
          onClose: () => LocalModelsMessage.ChangedMenu({ menu: null }),
          onPick: (value) =>
            value === "downloaded"
              ? LocalModelsMessage.ToggledDownloadedOnly()
              : isLocalSort(value)
                ? LocalModelsMessage.PickedSort({ sort: value })
                : undefined,
        }),
        view: (menu) =>
          h.span.class("contents").children(
            Button(h, { variant: "outline", element: menu.trigger({ element: h.button }) })
              .attr(
                "aria-label",
                model.downloadedOnly
                  ? m(
                      msg`Sort and filter models: ${{ sort: sortLabel(model.sort, m) }}, downloaded only`,
                    )
                  : m(msg`Sort and filter models: ${{ sort: sortLabel(model.sort, m) }}`),
              )
              .children(
                LucideIcon(h, ArrowDownUp, { size: 16 }),
                h.span
                  .class("hidden @min-[34rem]/voice-models:inline")
                  .children(sortLabel(model.sort, m)),
              ),
            Menu.Popup(h, menu).children(
              menu.group({ element: h.div, group: "sort" }).children(
                Menu.GroupLabel(h, menu, { group: "sort" }).children(m(msg("Sort by"))),
                menu.radioGroup(h.div).children(
                  sorts.map((sort) =>
                    Menu.RadioItem(h, menu, { value: sort, closeOnClick: true })
                      .key(sort)
                      .children(
                        h.span
                          .class("flex flex-1 items-center justify-between gap-3")
                          .children(
                            sortLabel(sort, m),
                            Menu.RadioItemIndicator(h, menu, { value: sort }),
                          ),
                      ),
                  ),
                ),
              ),
              Menu.Separator(h, menu),
              Menu.CheckboxItem(h, menu, { value: "downloaded", closeOnClick: false }).children(
                h.span.class("col-start-2").children(m(msg("Downloaded only"))),
              ),
            ),
          ),
      });
      const modelRow = (entry: LocalModel) => {
        const install = entry.install;
        if (install === undefined) return null;
        const requesting = model.requesting[entry.id] === true;
        const error = model.errors[entry.id];
        const downloading = isDownloading(install);
        const languagesOf = entry.languages ?? [];
        const removeLabel =
          install.linkedFrom !== undefined
            ? m(msg`Stop using your ${{ name: entry.name }} file; the file stays on disk`)
            : m(msg`Delete ${{ name: entry.name }}`);
        return h.div
          .key(`${h.props.environmentId}:${entry.id}`)
          .class("px-3 py-3")
          .children(
            h.div
              .class(
                "flex flex-col gap-2.5 @min-[28rem]/voice-models:flex-row @min-[28rem]/voice-models:items-start @min-[28rem]/voice-models:gap-4",
              )
              .children(
                h.div
                  .class("min-w-0 flex-1")
                  .children(
                    h.div
                      .class("flex flex-wrap items-center gap-1.5")
                      .children(
                        h.span.class("text-sm font-medium leading-5").children(entry.name),
                        entry.recommended === true &&
                          Badge(h, { variant: "outline" }).children(
                            LucideIcon(h, Star, { size: 12 }),
                            m(msg("Recommended")),
                          ),
                      ),
                    entry.description
                      ? h.p
                          .class("mt-0.5 text-xs leading-normal text-muted-foreground")
                          .children(entry.description)
                      : null,
                    h.div
                      .class(
                        "mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums",
                      )
                      .children(
                        languagesOf.length > 1
                          ? h.span.children(
                              m(
                                msg`${plural({ count: languagesOf.length }, { one: part`${{ count: languagesOf.length }} language`, other: part`${{ count: languagesOf.length }} languages` })}`,
                              ),
                            )
                          : languagesOf[0] !== undefined
                            ? h.span.children(languageLabel(languagesOf[0], locale))
                            : null,
                        h.span.children(formatModelSize(install.size, locale)),
                      ),
                    install.linkedFrom !== undefined &&
                      h.p
                        .class("mt-0.5 break-all text-2xs text-muted-foreground")
                        .children(m(msg`Using your file at ${{ path: install.linkedFrom }}`)),
                    downloading &&
                      progressLine(
                        h,
                        m,
                        install,
                        m(msg`${{ name: entry.name }} download progress`),
                      ),
                    error !== undefined &&
                      h.p
                        .attr("role", "alert")
                        .class("mt-1 text-xs text-destructive")
                        .children(modelErrorText(error, m)),
                  ),
                h.div.class("flex max-w-full shrink-0 flex-wrap items-center gap-1.5").children(
                  downloading
                    ? Button(h, {
                        size: "icon-sm",
                        variant: "outline",
                        disabled: !canManage,
                        onPress: LocalModelsMessage.PressedModelAction({
                          action: "cancel",
                          modelId: entry.id,
                        }),
                      })
                        .attr("aria-label", m(msg`Cancel ${{ name: entry.name }} download`))
                        .children(LucideIcon(h, X, { size: 14 }))
                    : install.state === "downloadable"
                      ? Button(h, {
                          size: "sm",
                          variant: "outline",
                          disabled: !canManage || requesting,
                          onPress: LocalModelsMessage.PressedModelAction({
                            action: "download",
                            modelId: entry.id,
                          }),
                        }).children(LucideIcon(h, Download, { size: 16 }), m(msg("Download")))
                      : entry.id === selectedModel
                        ? Button(h, { size: "sm", variant: "secondary", disabled: true }).children(
                            LucideIcon(h, Check, { size: 16 }),
                            m(msg("Selected")),
                          )
                        : h.props.lock !== null
                          ? Settings.InertControl(h, {
                              control: Button(h, { size: "sm", variant: "outline" }).children(
                                m(msg("Use model")),
                              ),
                              reason: h.props.lock,
                            })
                          : Button(h, {
                              size: "sm",
                              variant: "outline",
                              onPress: LocalModelsMessage.PressedUseModel({ modelId: entry.id }),
                            }).children(m(msg("Use model"))),
                  install.state === "installed" &&
                    Tooltip.Trigger(h, {
                      key: `remove-${entry.id}`,
                      label: removeLabel,
                      render: (trigger) =>
                        Button(h, {
                          element: trigger(h.button),
                          size: "icon-sm",
                          variant: "outline",
                          disabled: !canManage || requesting,
                          onPress: LocalModelsMessage.PressedModelAction({
                            action: "remove",
                            modelId: entry.id,
                          }),
                        })
                          .attr("aria-label", removeLabel)
                          .children(
                            LucideIcon(h, install.linkedFrom !== undefined ? Unplug : Trash2, {
                              size: 16,
                            }),
                          ),
                    }),
                ),
              ),
          );
      };
      return Settings.Row(h, {
        title: m(msg("Models")),
        description: m(
          msg(
            "Downloaded once to the selected environment, which reads replies without the text leaving it.",
          ),
        ),
        children: [
          h.div.class("@container/voice-models").children(
            h.div.class("mt-3 flex min-w-0 gap-2").children(
              SearchInput(h, {
                value: model.search,
                onUpdate: (value) => LocalModelsMessage.UpdatedSearch({ value }),
                label: m(msg("Search speech models")),
                placeholder: m(msg("Search models")),
                clearOnEscape: true,
                height: "fit",
                iconSize: 16,
                resolve: m,
              }).class("min-w-0 flex-1"),
              languageMenu,
              sortMenu,
            ),
            h.div
              .attr("role", "region")
              .attr("aria-label", m(msg("Read-aloud models")))
              .attr("tabindex", "0")
              .class(
                "mt-2 mb-2 max-h-96 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/60",
              )
              .children(
                shown.length === 0
                  ? h.p
                      .class("px-3 py-3 text-sm text-muted-foreground")
                      .children(m(msg("No models match.")))
                  : null,
                rendered.map(modelRow),
              ),
            canManage && canReadFiles
              ? h.form
                  .class(
                    "mb-2 flex flex-col items-start gap-2 @min-[28rem]/voice-models:flex-row @min-[28rem]/voice-models:items-center",
                  )
                  .on("submit", () => LocalModelsMessage.SubmittedExistingPath(), {
                    preventDefault: true,
                  })
                  .children(
                    h.div.class("w-full min-w-0 flex-1").children(
                      InputGroup.Root(h, { size: "compact", height: "compactInput" }).children(
                        InputGroup.Input(h, {
                          value: model.existingPath,
                          onUpdate: (value) => LocalModelsMessage.UpdatedExistingPath({ value }),
                        })
                          .attr("dir", "ltr")
                          .class("text-xs")
                          .attr(
                            "aria-label",
                            m(msg("Path to a model file or folder already on this environment")),
                          )
                          .attr(
                            "placeholder",
                            m(
                              msg(
                                "Already downloaded elsewhere? Paste the model file or folder path",
                              ),
                            ),
                          ),
                      ),
                      model.linkFailed !== false
                        ? h.p
                            .attr("role", "alert")
                            .class("mt-1 text-xs text-destructive")
                            .children(
                              model.linkFailed === "busy"
                                ? m(BUSY_MESSAGE)
                                : typeof model.linkFailed === "object"
                                  ? model.linkFailed.detail
                                  : m(msg("No speech model file was found at that path.")),
                            )
                        : null,
                    ),
                    Button(h, {
                      size: "sm",
                      variant: "outline",
                      type: "submit",
                      disabled: model.linking || model.existingPath.trim() === "",
                    }).children(m(msg("Use existing"))),
                  )
              : null,
          ),
        ],
      });
    },
  })
  .pipe(
    Component.provide([
      GetSessionGrants.layer,
      RunLocalModelAction.layer,
      LinkLocalModels.layer,
      RefreshReadAloudCatalog.layer,
    ]),
  );

/** The languages compared: the user's pick, else their first language some model speaks. */
function selectedLanguages(
  selection: ReadonlyArray<string> | null,
  models: ReadonlyArray<LocalModel>,
) {
  if (selection !== null) return selection;
  const spoken = new Set(models.flatMap((entry) => entry.languages ?? []));
  const preferred = preferredSpeechLanguages().find((code) => spoken.has(code));
  return preferred === undefined ? [] : [preferred];
}

// apps/web's ReadAloudSettingsSection.

const Picker = Schema.NullOr(Schema.Literals(["model", "voice"]));
const PendingCloud = Schema.Struct({
  provider: CloudSpeechSynthesisProvider,
  environmentId: EnvironmentId,
});

const ReadAloudSettingsMessage = UiSchema.TaggedEnum({
  PickedSource: { value: Schema.String },
  PressedManageKey: {},
  ClosedKeyDialog: {},
  EnabledCloud: {},
  ChangedPicker: { picker: Picker },
  UpdatedPickerQuery: { value: Schema.String },
  PickedModel: { model: Schema.String },
  PickedVoice: { voice: Schema.String },
  UpdatedVoice: { voice: Schema.String },
  PickedSpeed: { speed: Schema.Number },
  ToggledSkipCodeBlocks: {},
  PressedPreview: {},
  SelectedLocalModel: { modelId: Schema.String },
  DownloadedLocalModel: { modelId: Schema.String },
});

/** Stops any reading, then saves the read-aloud settings, as apps/web's `change`. */
class ChangeReadAloud extends Command.Service<ChangeReadAloud>()("t3/settings/ChangeReadAloud", {
  args: { settings: ReadAloudSettings },
  success: Component.Noop,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { controller } = yield* ReadAloud;
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ settings }) =>
        Effect.sync(() => controller.stop()).pipe(
          Effect.andThen(api.updateClientSettings({ readAloud: settings })),
          Effect.as(Component.noop),
        );
    }),
  );
}

/** Plays a short sample with the chosen settings, or stops the one playing. */
class TogglePreview extends Command.Service<TogglePreview>()("t3/settings/ToggleReadAloudPreview", {
  args: { text: Schema.String, settings: ReadAloudSettings },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { controller } = yield* ReadAloud;
      return ({ text, settings }) =>
        Effect.gen(function* () {
          const state = controller.getSnapshot();
          if (state.id === PREVIEW_ID && state.status !== "error") controller.stop();
          else yield* Effect.promise(() => controller.start(PREVIEW_ID, text, settings));
          return Component.noop;
        });
    }),
  );
}

/** The preview belongs to this page, so leaving Settings stops it. */
const StopPreviewOnLeave = Mount.make("StopReadAloudPreviewOnLeave", { args: {} }, () =>
  Effect.gen(function* () {
    const { controller } = yield* ReadAloud;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (controller.getSnapshot().id === PREVIEW_ID) controller.stop();
      }),
    );
    return Component.noop;
  }),
);

const sourceOf = (settings: ReadAloudSettings) =>
  settings.provider === "off" || settings.provider === "system"
    ? settings.provider
    : `${settings.provider}:${settings.environmentId ?? ""}`;

export const ReadAloudSettingsSection = Html.component({
  name: "ReadAloudSettingsSection",
  /** `lock`: why this device's read-aloud choices are read-only in the page's scope, if they are. */
  props: Schema.Struct({ lock: Schema.optional(Schema.NullOr(Schema.String)) }),
  model: Schema.Struct({
    /** A hosted provider is confirmed in its key dialog before read aloud switches to it. */
    pendingCloud: Schema.NullOr(PendingCloud),
    picker: Picker,
    pickerQuery: Schema.String,
  }),
  message: ReadAloudSettingsMessage,
  reads: { i18n: I18n },
  queries: {
    settings: { query: LiveClientSettings, args: () => ({}) },
    environments: { query: LiveVoiceEnvironments, args: () => ({}) },
    state: { query: LiveReadAloudState, args: () => ({}) },
    catalog: {
      query: GetReadAloudCatalog,
      args: ({ queries }) => {
        const settings = settingsOf(queries.settings);
        if (
          settings === null ||
          settings.provider === "off" ||
          settings.provider === "system" ||
          settings.environmentId === null
        )
          return undefined;
        return { environmentId: settings.environmentId, provider: settings.provider };
      },
    },
    keys: {
      query: GetCloudSpeechKeys,
      args: ({ queries }) => {
        const settings = settingsOf(queries.settings);
        return settings !== null &&
          settings.environmentId !== null &&
          settings.provider !== "off" &&
          settings.provider !== "system" &&
          settings.provider !== "local"
          ? { environmentId: settings.environmentId }
          : undefined;
      },
    },
    voices: {
      query: LiveSystemVoices,
      args: ({ queries }) => (settingsOf(queries.settings)?.provider === "system" ? {} : undefined),
    },
  },
  restore: false,
})
  .make({
    init: () => ({ pendingCloud: null, picker: null, pickerQuery: "" }),
    update: {
      PickedSource: ($, { value }) => {
        const settings = settingsOf($.queries.settings);
        if (settings === null || value === sourceOf(settings)) return $;
        const change = (patch: Partial<ReadAloudSettings>) =>
          $.run(ChangeReadAloud.make({ settings: { ...settings, ...patch } }));
        if (value === "off" || value === "system")
          return change({ provider: value, environmentId: null, model: "", voice: "" });
        const environments = AsyncResult.isSuccess($.queries.environments)
          ? $.queries.environments.value
          : [];
        const separator = value.indexOf(":");
        const provider = value.slice(0, separator);
        const environment = environments.find(
          (entry) => entry.environmentId === value.slice(separator + 1),
        );
        if (environment === undefined) return $;
        if (provider === "local")
          return change({
            provider: "local",
            environmentId: environment.environmentId,
            model: "",
            voice: "",
          });
        const cloud = CloudSpeechSynthesisProvider.literals.find((entry) => entry === provider);
        return cloud === undefined
          ? $
          : $.evolve({
              pendingCloud: { provider: cloud, environmentId: environment.environmentId },
            });
      },
      PressedManageKey: ($) => {
        const settings = settingsOf($.queries.settings);
        if (settings === null || settings.environmentId === null) return $;
        const cloud = CloudSpeechSynthesisProvider.literals.find(
          (entry) => entry === settings.provider,
        );
        return cloud === undefined
          ? $
          : $.evolve({
              pendingCloud: { provider: cloud, environmentId: settings.environmentId },
            });
      },
      ClosedKeyDialog: ($) => $.evolve({ pendingCloud: null }).run(RefreshAfterKeyDialog.make({})),
      EnabledCloud: ($) => {
        const settings = settingsOf($.queries.settings);
        const pending = $.model.pendingCloud;
        if (settings === null || pending === null) return $;
        return $.run(
          ChangeReadAloud.make({
            settings: {
              ...settings,
              provider: pending.provider,
              environmentId: pending.environmentId,
              model: "",
              voice: "",
            },
          }),
        );
      },
      ChangedPicker: ($, { picker }) => $.evolve({ picker, pickerQuery: "" }),
      UpdatedPickerQuery: ($, { value }) => $.evolve({ pickerQuery: value }),
      PickedModel: ($, { model }) => {
        const settings = settingsOf($.queries.settings);
        const step = $.evolve({ picker: null, pickerQuery: "" });
        return settings === null || model === "" || model === settings.model
          ? step
          : step.run(ChangeReadAloud.make({ settings: { ...settings, model, voice: "" } }));
      },
      PickedVoice: ($, { voice }) => {
        const settings = settingsOf($.queries.settings);
        const step = $.evolve({ picker: null, pickerQuery: "" });
        return settings === null || voice === settings.voice
          ? step
          : step.run(ChangeReadAloud.make({ settings: { ...settings, voice } }));
      },
      UpdatedVoice: ($, { voice }) => {
        const settings = settingsOf($.queries.settings);
        return settings === null
          ? $
          : $.run(ChangeReadAloud.make({ settings: { ...settings, voice } }));
      },
      PickedSpeed: ($, { speed }) => {
        const settings = settingsOf($.queries.settings);
        return settings === null
          ? $
          : $.run(ChangeReadAloud.make({ settings: { ...settings, speed } }));
      },
      ToggledSkipCodeBlocks: ($) => {
        const settings = settingsOf($.queries.settings);
        return settings === null
          ? $
          : $.run(
              ChangeReadAloud.make({
                settings: { ...settings, skipCodeBlocks: !settings.skipCodeBlocks },
              }),
            );
      },
      PressedPreview: ($) => {
        const settings = settingsOf($.queries.settings);
        if (settings === null) return $;
        const m = messagesFor($.reads.i18n.locale);
        return $.run(
          TogglePreview.make({
            text: m(msg("This is T3 Code. Your agent’s response is ready to read aloud.")),
            settings,
          }),
        );
      },
      SelectedLocalModel: ($, { modelId }) => {
        const settings = settingsOf($.queries.settings);
        return settings === null
          ? $
          : $.run(ChangeReadAloud.make({ settings: { ...settings, model: modelId, voice: "" } }));
      },
      DownloadedLocalModel: ($, { modelId }) => {
        // Settings may have moved on while the model downloaded.
        const settings = settingsOf($.queries.settings);
        return settings === null || settings.provider !== "local" || ($.props.lock ?? null) !== null
          ? $
          : $.run(ChangeReadAloud.make({ settings: { ...settings, model: modelId, voice: "" } }));
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const settings = settingsOf(h.queries.settings);
      if (settings === null) return h.div.class("contents");
      const environments = AsyncResult.isSuccess(h.queries.environments)
        ? h.queries.environments.value
        : [];
      const state = AsyncResult.isSuccess(h.queries.state) ? h.queries.state.value : null;
      const remote = settings.provider !== "off" && settings.provider !== "system";
      const selectedEnvironment = environments.find(
        (entry) => entry.environmentId === settings.environmentId,
      );
      const cloudProvider =
        CloudSpeechSynthesisProvider.literals.find((entry) => entry === settings.provider) ?? null;
      const catalogResult = h.queries.catalog;
      const catalog = AsyncResult.isSuccess(catalogResult) ? catalogResult.value : null;
      const error = !remote
        ? ""
        : AsyncResult.isFailure(catalogResult)
          ? m(
              msg(
                "Could not load speech models. Check the selected environment and provider configuration.",
              ),
            )
          : (catalog?.error ?? "");
      const keys = h.queries.keys;
      const keyMissing =
        cloudProvider !== null &&
        AsyncResult.isSuccess(keys) &&
        !keys.waiting &&
        keys.value[cloudProvider] === false;
      const company = cloudProvider === null ? "" : CLOUD_SPEECH_PROVIDER_NAMES[cloudProvider];
      const source = sourceOf(settings);
      const offLabel = m(msg({ context: "read aloud disabled" })`Off`);
      const choices = [
        { value: "off", label: offLabel },
        { value: "system", label: m(msg("System voices")), group: m(msg("On this device")) },
        ...environments.map((entry) => ({
          value: `local:${entry.environmentId}`,
          label: entry.label,
          group: m(msg("On an environment")),
        })),
        ...environments.flatMap((entry) =>
          CloudSpeechSynthesisProvider.literals.map((provider) => ({
            value: `${provider}:${entry.environmentId}`,
            label: m(
              msg`${{ provider: READ_ALOUD_LABELS[provider] }} via ${{ environment: entry.label }}`,
            ),
            menuLabel: READ_ALOUD_LABELS[provider],
            trigger: { text: READ_ALOUD_LABELS[provider], muted: ` via ${entry.label}` },
            group: m(msg`Cloud via ${{ environment: entry.label }}`),
          })),
        ),
        ...(remote && selectedEnvironment === undefined
          ? [
              {
                value: source,
                label: m(msg("Chosen environment (unavailable)")),
                ...(cloudProvider === null
                  ? {}
                  : {
                      trigger: {
                        text: READ_ALOUD_LABELS[cloudProvider],
                        muted: ` via ${m(msg("unavailable environment"))}`,
                      },
                    }),
              },
            ]
          : []),
      ];
      const pending = model.pendingCloud;
      const pendingEnvironment =
        pending === null
          ? undefined
          : environments.find((entry) => entry.environmentId === pending.environmentId);
      const connected = selectedEnvironment?.connected === true;
      const localModels =
        settings.provider === "local" && catalog !== null
          ? catalog.models.filter((entry) => entry.install !== undefined)
          : [];
      const modelId = settings.model || (catalog?.defaultModel ?? "");
      const modelEntry = catalog?.models.find((entry) => entry.id === modelId);
      const systemVoices = AsyncResult.isSuccess(h.queries.voices) ? h.queries.voices.value : [];
      const voices =
        settings.provider === "system"
          ? systemVoices
          : (modelEntry?.voices ?? []).map((voice) => ({
              id: voice,
              name: modelEntry?.voiceNames?.[voice] ?? voice,
            }));
      const previewing = state?.id === PREVIEW_ID && state.status !== "error";
      const speedFormat = new Intl.NumberFormat(h.reads.i18n.locale);
      const manageLabel = m(msg("Manage read-aloud key"));
      const lock = h.props.lock ?? null;
      const deviceLocked = <C extends View.Input<typeof ReadAloudSettingsMessage.Type>>(
        control: C,
      ) => (lock === null ? control : Settings.InertControl(h, { control, reason: lock }));
      return Settings.Section(h, {
        id: "read-aloud-section",
        title: m(msg("Read aloud")),
        children: [
          h.div.attr("hidden", "").key("stop-preview").onMount(StopPreviewOnLeave({})),
          Settings.Row(h, {
            id: "read-aloud",
            title: m(msg("Speech provider")),
            description:
              keyMissing && cloudProvider !== null
                ? h.span
                    .class("text-destructive")
                    .children(
                      selectedEnvironment !== undefined
                        ? m(
                            msg`${{ environment: selectedEnvironment.label }} has no ${{ company }} API key. Add one with the key button.`,
                          )
                        : m(
                            msg`This environment has no ${{ company }} API key. Add one with the key button.`,
                          ),
                    )
                : remote && error
                  ? h.span.class("text-destructive").children(error)
                  : m(
                      msg(
                        "Read completed replies with the play button beside Copy. Hosted providers receive the response text through the selected environment; a local model runs on it.",
                      ),
                    ),
            control: h.div.class("flex min-w-0 items-center gap-1.5").children(
              deviceLocked(
                DataSelectComponent(h, {
                  key: "read-aloud-provider",
                  props: {
                    label: m(msg("Read-aloud provider")),
                    value: source,
                    choices,
                    iconSet: "read-aloud",
                    width: "w-auto min-w-0 max-w-72",
                  },
                  onEmit: {
                    Picked: ({ value }) => ReadAloudSettingsMessage.PickedSource({ value }),
                  },
                }),
              ),
              cloudProvider !== null &&
                selectedEnvironment !== undefined &&
                Tooltip.Trigger(h, {
                  key: "manage-read-aloud-key",
                  label: m(msg("Manage key")),
                  render: (trigger) =>
                    Button(h, {
                      element: trigger(h.button),
                      variant: "ghost",
                      size: "icon-sm",
                      onPress: ReadAloudSettingsMessage.PressedManageKey(),
                    })
                      .attr("aria-label", manageLabel)
                      .children(LucideIcon(h, KeyRound, { size: 16 })),
                }),
            ),
          }),
          pending !== null && pendingEnvironment !== undefined
            ? ReadAloudKeyDialog(h, {
                key: `read-aloud-key-${pending.environmentId}-${pending.provider}`,
                props: {
                  provider: pending.provider,
                  environmentId: pending.environmentId,
                  environmentLabel: pendingEnvironment.label,
                  connected: pendingEnvironment.connected,
                  active:
                    settings.provider === pending.provider &&
                    settings.environmentId === pending.environmentId,
                  sources: pendingEnvironment.secretSources,
                  reference:
                    pendingEnvironment.cloudSpeechReferences.find(
                      (entry) => entry.provider === pending.provider,
                    )?.secret ?? null,
                },
                onEmit: {
                  Closed: () => ReadAloudSettingsMessage.ClosedKeyDialog(),
                  Enabled: () => ReadAloudSettingsMessage.EnabledCloud(),
                },
              })
            : null,
          ...(settings.provider === "off"
            ? []
            : [
                connected && settings.environmentId !== null && localModels.length > 0
                  ? ReadAloudLocalModels(h, {
                      key: `read-aloud-models-${settings.environmentId}`,
                      props: {
                        environmentId: settings.environmentId,
                        models: localModels,
                        selectedModel: modelId,
                        lock,
                      },
                      onEmit: {
                        SelectedModel: ({ modelId: picked }) =>
                          ReadAloudSettingsMessage.SelectedLocalModel({ modelId: picked }),
                        DownloadedModel: ({ modelId: downloaded }) =>
                          ReadAloudSettingsMessage.DownloadedLocalModel({ modelId: downloaded }),
                      },
                    })
                  : null,
                cloudProvider !== null &&
                catalog !== null &&
                catalog.supportsModelSelection &&
                catalog.models.length > 0
                  ? DeviceRow(h, lock, {
                      title: m(msg({ context: "text-to-speech model setting" })`Model`),
                      description: m(msg`The ${{ company }} model that reads replies aloud.`),
                      control: h.div.class("w-64 max-w-full").children(
                        catalogCombobox(h, m, {
                          key: "read-aloud-model",
                          items: catalog.models,
                          value: modelId,
                          open: model.picker === "model",
                          query: model.pickerQuery,
                          label: m(msg("Read-aloud model")),
                          placeholder: m(msg("Search speech models")),
                          empty: m(msg("No speech model matches.")),
                          showIds: true,
                          onOpen: ReadAloudSettingsMessage.ChangedPicker({ picker: "model" }),
                          onClose: ReadAloudSettingsMessage.ChangedPicker({ picker: null }),
                          onPick: (value) => ReadAloudSettingsMessage.PickedModel({ model: value }),
                          onQuery: (value) =>
                            ReadAloudSettingsMessage.UpdatedPickerQuery({ value }),
                        }),
                      ),
                    })
                  : null,
                settings.provider === "system" ||
                (catalog !== null && catalog.supportsVoiceSelection && catalog.models.length > 0)
                  ? DeviceRow(h, lock, {
                      title: m(
                        msg({ context: "the speaker voice used to read text aloud" })`Voice`,
                      ),
                      description: m(msg("An empty value uses the provider’s default voice.")),
                      control: h.div.class("w-64 max-w-full").children(
                        voices.length > 0
                          ? catalogCombobox(h, m, {
                              key: "read-aloud-voice",
                              items: [
                                { id: "", name: m(msg({ context: "default voice" })`Default`) },
                                ...voices,
                              ],
                              value: settings.voice,
                              open: model.picker === "voice",
                              query: model.pickerQuery,
                              label: m(msg("Read-aloud voice")),
                              placeholder: m(msg("Search voices")),
                              empty: m(msg("No voice matches.")),
                              showIds: false,
                              onOpen: ReadAloudSettingsMessage.ChangedPicker({ picker: "voice" }),
                              onClose: ReadAloudSettingsMessage.ChangedPicker({ picker: null }),
                              onPick: (value) =>
                                ReadAloudSettingsMessage.PickedVoice({ voice: value }),
                              onQuery: (value) =>
                                ReadAloudSettingsMessage.UpdatedPickerQuery({ value }),
                            })
                          : Input(h, {
                              value: settings.voice,
                              size: "sm",
                              onUpdate: (voice) => ReadAloudSettingsMessage.UpdatedVoice({ voice }),
                            })
                              .attr("aria-label", m(msg("Read-aloud voice")))
                              .attr("placeholder", m(msg("Default voice")))
                              .attr("maxlength", "160"),
                      ),
                    })
                  : null,
                DeviceRow(h, lock, {
                  title: m(msg("Speed")),
                  description: m(msg("Playback speed.")),
                  control: SettingsSelect(h, {
                    key: "read-aloud-speed",
                    label: m(msg("Read-aloud speed")),
                    value: String(settings.speed),
                    options: READ_ALOUD_SPEEDS.map((speed) => ({
                      value: String(speed),
                      label: `${speedFormat.format(speed)}×`,
                    })),
                    onChange: (value) =>
                      ReadAloudSettingsMessage.PickedSpeed({ speed: Number(value) }),
                    width: "w-auto",
                  }),
                }),
                connected &&
                settings.environmentId !== null &&
                catalog?.wordTimingModel !== undefined
                  ? ReadAloudWordTiming(h, {
                      key: `word-timing-${settings.environmentId}`,
                      props: {
                        environmentId: settings.environmentId,
                        install: catalog.wordTimingModel,
                      },
                    })
                  : null,
                DeviceRow(h, lock, {
                  title: m(msg("Skip code blocks")),
                  description: m(
                    msg(
                      "Read the prose and inline identifiers without narrating fenced code blocks.",
                    ),
                  ),
                  control: Switch(h, {
                    checked: settings.skipCodeBlocks,
                    label: m(msg("Skip code blocks when reading")),
                    onToggle: ReadAloudSettingsMessage.ToggledSkipCodeBlocks(),
                  }),
                }),
                Settings.Row(h, {
                  title: m(msg({ context: "noun, a sample of the voice" })`Preview`),
                  description:
                    state?.id === PREVIEW_ID && state.error
                      ? state.error
                      : m(msg("Play a short sample using the selected speech provider.")),
                  control: Button(h, {
                    size: "sm",
                    variant: "outline",
                    onPress: ReadAloudSettingsMessage.PressedPreview(),
                  }).children(previewing ? m(msg("Stop preview")) : m(msg("Play preview"))),
                }),
              ]),
        ],
      });
    },
  })
  .pipe(
    Component.provide([
      LiveClientSettings.layer,
      LiveVoiceEnvironments.layer,
      LiveReadAloudState.layer,
      GetReadAloudCatalog.layer,
      GetCloudSpeechKeys.layer,
      LiveSystemVoices.layer,
      ChangeReadAloud.layer,
      TogglePreview.layer,
      RefreshReadAloudCatalog.layer,
      RefreshAfterKeyDialog.layer,
    ]),
  );
