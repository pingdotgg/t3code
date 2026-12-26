import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  chooseSetupSpeechModel,
  recommendSpeechModels,
  speechModelDownloadPercent,
} from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DeviceRow } from "./DataProjectScope.ts";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M, Msg as GtMsg } from "gt-i18n";
import { AuthFilesystemReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SpeechModelUnloadTimeout } from "@t3tools/contracts/speech";
import { ArrowDownUp, Languages } from "lucide";

import {
  CoreSpeechAction,
  type CoreSpeechCatalog,
  type CoreSpeechModel,
  type CoreSpeechModelLoadState,
} from "../../domain/settings/CoreSettingsDomain.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { GetSpeechCatalog } from "../../queries/settings/GetSpeechCatalog.ts";
import { GetSpeechModelLoadState } from "../../queries/settings/GetSpeechModelLoadState.ts";
import type { SessionGrantsResult } from "./connections/connectionsData.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import { UpdateClientSettings } from "./CoreSettingsForm.ts";
import { SettingsSelect } from "./DataSelect.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import {
  Button,
  InputGroup,
  LucideIcon,
  Menu,
  SearchInput,
  Settings,
  Switch,
  Toast,
} from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { preferredSpeechLanguages } from "../desktop/speech/dictation.ts";
import { withSearchFallbacks } from "./searchFallbacks.ts";
import { modelCard } from "./VoiceModelCard.ts";
import { TranscriptionTest } from "./VoiceTranscriptionTest.ts";
import {
  SPEECH_MODEL_SORTS,
  type SpeechModelSort,
  defaultSpeechLanguages,
  filterSpeechModels,
  formatModelSize,
  languageLabel,
  orderSpeechLanguages,
  searchSpeechLanguages,
} from "./voiceModelBrowserLogic.ts";

// apps/web's SpeechModelBrowser (VoiceSettingsPanel.tsx): search, a language filter, sort and
// "Downloaded only", the model cards with the selected one's transcription test, and "Use
// existing". Downloads are polled every second while one runs, as useVoiceModels does.

const Sort = Schema.Literals(["recommended", "size", "accuracy", "speed"]);
const isSort = Schema.is(Sort);
const isUnloadTimeout = Schema.is(SpeechModelUnloadTimeout);

const UNLOAD_LABELS: Record<SpeechModelUnloadTimeout, string | GtMsg> = {
  never: msg({ context: "unload the speech model" })`Never`,
  immediately: msg("Immediately"),
  min_2: msg("After 2 minutes"),
  min_5: msg("After 5 minutes"),
  min_10: msg("After 10 minutes"),
  min_15: msg("After 15 minutes"),
  hour_1: msg("After 1 hour"),
};
const OpenMenu = Schema.NullOr(Schema.Literals(["languages", "sort"]));

export const VoiceModelBrowserMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { value: Schema.String },
  ChangedMenu: { menu: OpenMenu },
  UpdatedLanguageSearch: { value: Schema.String },
  PickedLanguage: { code: Schema.String },
  PickedAllLanguages: {},
  PickedSort: { sort: Sort },
  ToggledDownloadedOnly: {},
  UpdatedExistingPath: { value: Schema.String },
  SubmittedExistingPath: {},
  PressedAction: { action: CoreSpeechAction, failureTitle: Schema.String },
  CompletedAction: {
    action: CoreSpeechAction,
    failure: Schema.NullOr(Schema.Struct({ title: Schema.String, description: Schema.String })),
  },
  TickedProgress: {},
  TickedLoadState: {},
  Refreshed: {},
  FailedLoad: { message: Schema.String },
  ToggledStreaming: { enabled: Schema.Boolean },
  SavedClientSettings: {},
});
export type VoiceModelBrowserMessage = typeof VoiceModelBrowserMessage.Type;
type Msg = VoiceModelBrowserMessage;

/** Runs a model action on the environment, then reads the catalog again; failures come back. */
export class RunModelAction extends Command.Service<RunModelAction>()(
  "settings/voice/RunModelAction",
  {
    args: { environmentId: EnvironmentId, action: CoreSpeechAction, failureTitle: Schema.String },
    success: VoiceModelBrowserMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ environmentId, action, failureTitle }) =>
        api.runSpeechAction(environmentId, action).pipe(
          Effect.match({
            onSuccess: () => VoiceModelBrowserMessage.CompletedAction({ action, failure: null }),
            onFailure: (error) =>
              VoiceModelBrowserMessage.CompletedAction({
                action,
                failure: {
                  title: failureTitle,
                  description: SettingsCoreApi.coreErrorText(error),
                },
              }),
          }),
          Effect.tap(() => GetSpeechCatalog.invalidate()),
          Effect.tap(() => GetSpeechModelLoadState.invalidate()),
        );
    }),
  );
}

/** Reads the catalog again for a running download's progress. */
export class RefreshCatalog extends Command.Service<RefreshCatalog>()(
  "settings/voice/RefreshCatalog",
  { success: VoiceModelBrowserMessage },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      GetSpeechCatalog.invalidate().pipe(Effect.as(VoiceModelBrowserMessage.Refreshed())),
    ),
  );
}

/** Reads again whether the model is in memory, which changes on the environment. */
export class RefreshLoadState extends Command.Service<RefreshLoadState>()(
  "settings/voice/RefreshLoadState",
  { success: VoiceModelBrowserMessage },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      GetSpeechModelLoadState.invalidate().pipe(Effect.as(VoiceModelBrowserMessage.Refreshed())),
    ),
  );
}

const sortLabel = (sort: SpeechModelSort, m: M) =>
  sort === "recommended"
    ? m(msg("Recommended"))
    : sort === "size"
      ? m(msg("Smallest"))
      : sort === "accuracy"
        ? m(msg("Most accurate"))
        : m(msg("Fastest"));

const isDownloading = (model: CoreSpeechModel) =>
  model.state === "downloading" || model.state === "verifying";

type BrowserModel = {
  readonly search: string;
  readonly menu: typeof OpenMenu.Type;
  readonly languageSearch: string;
  readonly selection: ReadonlyArray<string> | null;
  readonly sort: SpeechModelSort;
  readonly downloadedOnly: boolean;
  readonly existingPath: string;
  readonly busy: boolean;
  readonly requestedDownload: string | null;
};

/** The languages compared: the user's pick, else their first language some model supports. */
const selectedLanguages = (model: BrowserModel, catalog: CoreSpeechCatalog | null) =>
  model.selection ?? defaultSpeechLanguages(catalog?.models ?? [], preferredSpeechLanguages());

const downloading = (model: BrowserModel, catalog: CoreSpeechCatalog | null) =>
  model.requestedDownload !== null || (catalog?.models ?? []).some(isDownloading);

const loaded = (result: AsyncResult.AsyncResult<CoreSpeechCatalog, unknown>) =>
  Option.getOrNull(AsyncResult.value(result));

const controlsDisabledFor = (
  model: BrowserModel,
  catalog: CoreSpeechCatalog | null,
  grants: AsyncResult.AsyncResult<SessionGrantsResult, unknown>,
) =>
  model.busy ||
  downloading(model, catalog) ||
  !grantsScope(Option.getOrNull(AsyncResult.value(grants)), AuthSettingsWriteScope);

/** apps/web's SpeechModelMemoryRow wording, before the first read too. */
const loadStateDescription = (state: Option.Option<CoreSpeechModelLoadState | null>, m: M) =>
  Option.match(state, {
    onNone: () => m(msg("The model reloads the next time you transcribe.")),
    onSome: (value) =>
      value === "busy"
        ? m(msg("The speech engine is busy."))
        : value === "unloaded"
          ? m(msg("No speech model is loaded."))
          : value === null
            ? m(msg("Model memory status is unavailable."))
            : m(msg("The model reloads the next time you transcribe.")),
  });

const action = (speechAction: CoreSpeechAction, failureTitle: string) =>
  VoiceModelBrowserMessage.PressedAction({ action: speechAction, failureTitle });

/** apps/web's SpeechEngineRows: engine controls for the environment that runs the local model. */
function engineRows(
  h: Html.H<Msg>,
  m: M,
  status: CoreSpeechCatalog["status"],
  client: { readonly speechStreaming: boolean } | null,
  loadState: Option.Option<CoreSpeechModelLoadState | null>,
  controlsDisabled: boolean,
  lock: string | null,
) {
  const unloadTimeout = isUnloadTimeout(status.modelUnloadTimeout)
    ? status.modelUnloadTimeout
    : "min_15";
  const accelerationOptions = [
    { value: "auto", label: m(msg("Auto")) },
    { value: "cpu", label: m(msg("CPU")) },
    ...status.gpuDevices.map((device) => ({ value: `gpu:${device.id}`, label: device.name })),
    ...(status.acceleration.startsWith("gpu:") &&
    !status.gpuDevices.some((device) => `gpu:${device.id}` === status.acceleration)
      ? [{ value: status.acceleration, label: m(msg("Selected GPU")) }]
      : []),
  ];
  return [
    DeviceRow(h, lock, {
      id: "speech-streaming",
      title: m(msg("Streaming transcription")),
      description: status.supportsStreaming
        ? m(
            msg(
              "Transcribe while recording. Either way, the draft updates after you stop. Turn off to transcribe after stopping, which may help when transcription falls behind.",
            ),
          )
        : m(msg("This model doesn’t support native streaming.")),
      control: Switch(h, {
        checked: client?.speechStreaming ?? true,
        label: m(msg("Streaming transcription")),
        disabled: !status.supportsStreaming,
        onToggle: VoiceModelBrowserMessage.ToggledStreaming({
          enabled: !(client?.speechStreaming ?? true),
        }),
      }),
    }),
    Settings.Row(h, {
      id: "speech-hardware",
      title: m(msg("Hardware")),
      description: m(msg("Auto uses the environment’s GPU when it has one.")),
      control: SettingsSelect(h, {
        key: "speech-hardware",
        label: m(msg("Transcription hardware")),
        value: status.acceleration,
        options: accelerationOptions,
        disabled: controlsDisabled,
        onChange: (acceleration) =>
          action(
            { _tag: "Acceleration", acceleration },
            m(msg("Could not change transcription hardware")),
          ),
        width: "max-w-72",
      }),
    }),
    Settings.Row(h, {
      title: m(msg("Unload model")),
      description: m(msg("Release the model’s memory on the environment after it sits idle.")),
      control: SettingsSelect(h, {
        key: "unload-model",
        label: m(msg("Unload model")),
        value: unloadTimeout,
        options: SpeechModelUnloadTimeout.literals.map((timeout) => ({
          value: timeout,
          label: m(UNLOAD_LABELS[timeout]),
        })),
        disabled: controlsDisabled,
        onChange: (timeout) =>
          action(
            { _tag: "UnloadTimeout", timeout },
            m(msg("Could not change when the model unloads")),
          ),
        width: "max-w-72",
      }),
    }),
    status.modelLoadState === undefined
      ? null
      : Settings.Row(h, {
          title: m(msg("Model memory")),
          description: h.span
            .attr("aria-live", "polite")
            .children(loadStateDescription(loadState, m)),
          control: Button(h, {
            variant: "outline",
            size: "sm",
            disabled: controlsDisabled || Option.getOrNull(loadState) !== "loaded",
            onPress: action({ _tag: "Unload" }, m(msg("Could not unload the model"))),
          }).children(m(msg("Unload now"))),
        }),
  ];
}

/**
 * apps/web's SpeechModelSummaryRow: one line on the model the destination uses, so the default
 * view never needs the browser. With nothing installed it offers what first-use setup would.
 */
function SummaryRow(
  h: Html.H<Msg>,
  m: M,
  model: BrowserModel,
  catalog: CoreSpeechCatalog,
  language: string,
  locale: string,
) {
  const { status, models } = catalog;
  const title = m(msg({ context: "speech-to-text model setting" })`Model`);
  if (!status.supported)
    return Settings.Row(h, {
      title,
      description: m(
        msg`This environment can’t transcribe audio: ${{ reason: status.reason ?? "" }}.`,
      ),
    });
  const setupChoice =
    status.state === "missing-model"
      ? chooseSetupSpeechModel(models, {
          selectedModelId: status.modelId,
          intent: language,
          preferred: preferredSpeechLanguages(),
          benchmarkTier: status.benchmarkTier ?? undefined,
        })
      : null;
  const listed =
    models.find((entry) => entry.active) ??
    setupChoice?.model ??
    models.find((entry) => entry.id === status.modelId);
  const id = listed?.id ?? status.modelId;
  const name = listed?.name ?? status.model;
  const size = listed?.size ?? 0;
  const state =
    listed?.id === model.requestedDownload && listed?.state === "downloadable"
      ? "downloading"
      : (listed?.state ?? (status.state === "missing-model" ? "downloadable" : "installed"));
  // The offered model can already be on disk while the environment still points at a missing one.
  const needsSelection = state === "installed" && listed !== undefined && !listed.active;
  const stateLabel =
    state === "verifying"
      ? m(msg("Verifying download…"))
      : state === "downloading"
        ? m(
            msg`${{ percent: speechModelDownloadPercent(listed?.downloaded ?? 0, size) }}% downloaded`,
          )
        : state === "downloadable"
          ? m(msg("Not downloaded"))
          : needsSelection
            ? null
            : m(msg("Ready"));
  const disabled = model.busy || model.requestedDownload !== null || models.some(isDownloading);
  return Settings.Row(h, {
    title,
    description: h.span
      .attr("aria-live", "polite")
      .children(
        [
          name,
          ...(size > 0 ? [formatModelSize(size, locale)] : []),
          ...(stateLabel ? [stateLabel] : []),
        ].join(" · "),
      ),
    control:
      state === "downloadable"
        ? Button(h, {
            size: "sm",
            variant: "outline",
            disabled,
            onPress: action(
              { _tag: "Install", modelId: id },
              m(msg("Could not download the model")),
            ),
          }).children(Icons.download(h, 16), m(msg("Download")))
        : needsSelection
          ? Button(h, {
              size: "sm",
              variant: "outline",
              disabled,
              onPress: action(
                { _tag: "Select", modelId: id },
                m(msg("Could not select the model")),
              ),
            }).children(m(msg("Use model")))
          : null,
  });
}

export const VoiceModelBrowser = Html.component({
  name: "VoiceModelBrowser",
  /** The environment this device transcribes on, which apps/web's browser follows. */
  props: Schema.Struct({
    environmentId: EnvironmentId,
    /**
     * apps/web splits the browser across Voice: the Model line in the essentials, Recognition's
     * engine rows and the Models list inside Advanced.
     */
    part: Schema.Literals(["summary", "engine", "models"]),
    /** The dictation language, which picks the model the Model line offers before any is chosen. */
    language: Schema.String,
    /** Whether Advanced shows the engine rows; their memory read pauses while it is closed. */
    active: Schema.Boolean,
    /** Why this device's streaming choice is read-only in the page's scope, if it is. */
    lock: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  model: Schema.Struct({
    search: Schema.String,
    menu: OpenMenu,
    languageSearch: Schema.String,
    selection: Schema.NullOr(Schema.Array(Schema.String)),
    sort: Sort,
    downloadedOnly: Schema.Boolean,
    existingPath: Schema.String,
    busy: Schema.Boolean,
    requestedDownload: Schema.NullOr(Schema.String),
  }),
  message: VoiceModelBrowserMessage,
  reads: { i18n: I18n },
  queries: {
    catalog: {
      query: GetSpeechCatalog,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      // apps/web's useVoiceModels: a failed read is a toast; nothing shows in its place.
      onChange: (result) =>
        AsyncResult.isFailure(result) && !result.waiting
          ? VoiceModelBrowserMessage.FailedLoad({
              message: Option.match(AsyncResult.error(result), {
                onNone: () => "",
                onSome: SettingsCoreApi.coreErrorText,
              }),
            })
          : undefined,
    },
    // apps/web's useEnvironmentScope on the environment Voice transcribes on.
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    client: { query: LiveClientSettings, args: () => ({}) },
    // apps/web's SpeechModelMemoryRow lives in Advanced and reads the state only while it shows.
    loadState: {
      query: GetSpeechModelLoadState,
      args: ({ props }) =>
        props.part === "engine" && props.active
          ? { environmentId: props.environmentId }
          : undefined,
    },
  },
})
  .make({
    init: () => ({
      search: "",
      menu: null,
      languageSearch: "",
      selection: null,
      sort: "recommended",
      downloadedOnly: false,
      existingPath: "",
      busy: false,
      requestedDownload: null,
    }),
    update: {
      UpdatedSearch: ($, { value }) => $.evolve({ search: value }),
      ChangedMenu: ($, { menu }) =>
        $.evolve({ menu, languageSearch: menu === "languages" ? $.model.languageSearch : "" }),
      UpdatedLanguageSearch: ($, { value }) => $.evolve({ languageSearch: value }),
      PickedLanguage: ($, { code }) => {
        const current = selectedLanguages($.model, loaded($.queries.catalog));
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
        if (path === "" || $.model.busy) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ busy: true }).run(
          RunModelAction.make({
            environmentId: $.props.environmentId,
            action: { _tag: "Link", path },
            failureTitle: m(msg("Could not use a model from that path")),
          }),
        );
      },
      PressedAction: ($, { action, failureTitle }) => {
        if ($.model.busy) return $.model;
        return (
          action._tag === "Download" || action._tag === "Install"
            ? $.evolve({ requestedDownload: action.modelId })
            : $.evolve({ busy: true })
        ).run(RunModelAction.make({ environmentId: $.props.environmentId, action, failureTitle }));
      },
      CompletedAction: ($, { action, failure }) => {
        const step = $.evolve(
          action._tag === "Download" || action._tag === "Install"
            ? { requestedDownload: null }
            : action._tag === "Link" && failure === null
              ? { busy: false, existingPath: "" }
              : { busy: false },
        );
        return failure === null
          ? step
          : step.send(
              Toast.Owner,
              Toast.add({
                id: "speech-model-action",
                variant: "error",
                title: failure.title,
                description: failure.description,
              }),
            );
      },
      TickedProgress: ($) => $.run(RefreshCatalog.make({})),
      TickedLoadState: ($) => $.run(RefreshLoadState.make({})),
      Refreshed: ($) => $.model,
      FailedLoad: ($, { message }) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: "speech-models-load",
            variant: "error",
            title: messagesFor($.reads.i18n.locale)(msg("Could not load transcription models")),
            description: message,
          }),
        ),
      ToggledStreaming: ($, { enabled }) =>
        $.run(
          UpdateClientSettings.make({ patch: { speechStreaming: enabled } }).pipe(
            Command.map(() => VoiceModelBrowserMessage.SavedClientSettings()),
          ),
        ),
      SavedClientSettings: ($) => $.model,
    },
    subscriptions: ({ model, props, queries }) => {
      const catalog = loaded(queries.catalog);
      // The Model line polls a running download; a part polls only the request it just sent.
      const catalogDownloading = (catalog?.models ?? []).some(isDownloading);
      return [
        ...((props.part === "summary" && catalogDownloading) ||
        (props.part !== "engine" && model.requestedDownload !== null && !catalogDownloading)
          ? [
              Subscription.make(
                "speech-download-progress",
                Stream.tick("1 second").pipe(
                  Stream.drop(1),
                  Stream.map(() => VoiceModelBrowserMessage.TickedProgress()),
                ),
              ),
            ]
          : []),
        ...(props.part === "engine" &&
        props.active &&
        catalog?.status.modelLoadState !== undefined &&
        !controlsDisabledFor(model, catalog, queries.grants)
          ? [
              Subscription.make(
                "speech-model-load-state",
                Stream.tick("1 second").pipe(
                  Stream.drop(1),
                  Stream.map(() => VoiceModelBrowserMessage.TickedLoadState()),
                ),
              ),
            ]
          : []),
      ];
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const locale = h.reads.i18n.locale;
      const catalog = loaded(h.queries.catalog);
      // As apps/web: nothing until the catalog arrives; Voice shows the Language placeholder.
      if (catalog === null) return h.div.class("contents");
      const status = catalog.status;
      if (h.props.part === "summary")
        return SummaryRow(h, m, model, catalog, h.props.language, locale);
      if (!status.supported) {
        if (h.props.part === "engine") return h.div.class("contents");
        return withSearchFallbacks(
          h,
          Settings.Row(h, {
            id: "speech-models",
            title: m(msg("Models")),
            description: m(
              msg`This environment can’t transcribe audio: ${{ reason: status.reason ?? "" }}.`,
            ),
          }),
          ["transcription-test"],
        );
      }
      if (h.props.part === "engine") {
        const controlsDisabled = controlsDisabledFor(model, catalog, h.queries.grants);
        return h.div
          .class("contents")
          .children(
            ...engineRows(
              h,
              m,
              status,
              Option.getOrNull(AsyncResult.value(h.queries.client)),
              AsyncResult.value(h.queries.loadState),
              controlsDisabled,
              h.props.lock ?? null,
            ),
          );
      }
      const models = catalog.models;
      const selected = selectedLanguages(model, catalog);
      const languages = orderSpeechLanguages(
        [...new Set(models.flatMap((entry) => entry.languages))],
        preferredSpeechLanguages(),
        locale,
      );
      const needle = model.languageSearch.trim() !== "";
      const visibleLanguages = searchSpeechLanguages(languages, model.languageSearch, locale);
      const accuracyLanguage = selected[0] ?? "en";
      const tier = status.benchmarkTier ?? undefined;
      const recommendations = recommendSpeechModels(models, selected, tier);
      const sorted = filterSpeechModels(
        models,
        {
          search: model.search,
          languages: selected,
          downloadedOnly: model.downloadedOnly,
          sort: model.sort,
          accuracyLanguage,
          benchmarkTier: tier,
          locale,
        },
        recommendations,
      );
      const active = models.find((entry) => entry.active);
      const rendered = active && !sorted.includes(active) ? [active, ...sorted] : sorted;
      const grants = Option.getOrNull(AsyncResult.value(h.queries.grants));
      const canManage = grantsScope(grants, AuthSettingsWriteScope);
      const canReadFiles = grantsScope(grants, AuthFilesystemReadScope);
      const controlsDisabled = controlsDisabledFor(model, catalog, h.queries.grants);
      const canCancel = canManage && !model.busy;
      const languagesLabel =
        selected.length === 0
          ? m(msg("All languages"))
          : selected.map((code) => languageLabel(code, locale)).join(", ");
      const actionsFor = (entry: CoreSpeechModel) => ({
        onDownload: action(
          { _tag: "Download", modelId: entry.id },
          m(msg("Could not download the model")),
        ),
        onSelect: action(
          { _tag: "Select", modelId: entry.id },
          m(msg("Could not select the model")),
        ),
        onCancel: action(
          { _tag: "Cancel", modelId: entry.id },
          m(msg("Could not cancel the download")),
        ),
        onDelete: action(
          { _tag: "Remove", modelId: entry.id },
          m(msg("Could not delete the model")),
        ),
      });
      const languageMenu = Menu.Root(h, {
        key: "speech-languages",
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
            ? VoiceModelBrowserMessage.UpdatedLanguageSearch({ value: event.query })
            : Menu.events(h, {
                onOpen: () => VoiceModelBrowserMessage.ChangedMenu({ menu: "languages" }),
                onClose: () => VoiceModelBrowserMessage.ChangedMenu({ menu: null }),
                onPick: (value) =>
                  value === ""
                    ? VoiceModelBrowserMessage.PickedAllLanguages()
                    : VoiceModelBrowserMessage.PickedLanguage({ code: value }),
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
            // apps/web's MenuPopup around a MenuSearchInput: the popup's own padding holds both.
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
      const sortMenu = Menu.Root(h, {
        key: "speech-sort",
        props: {
          open: model.menu === "sort",
          align: "end",
          items: [
            ...SPEECH_MODEL_SORTS.map((sort) => ({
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
          onOpen: () => VoiceModelBrowserMessage.ChangedMenu({ menu: "sort" }),
          onClose: () => VoiceModelBrowserMessage.ChangedMenu({ menu: null }),
          onPick: (value) =>
            value === "downloaded"
              ? VoiceModelBrowserMessage.ToggledDownloadedOnly()
              : isSort(value)
                ? VoiceModelBrowserMessage.PickedSort({ sort: value })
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
                  SPEECH_MODEL_SORTS.map((sort) =>
                    Menu.RadioItem(h, menu, { value: sort, closeOnClick: true })
                      .key(sort)
                      .children(
                        h.span
                          .class("flex flex-1 items-center justify-between gap-3")
                          .children(
                            sort === "accuracy"
                              ? m(
                                  msg`Most accurate in ${{ language: languageLabel(accuracyLanguage, locale) }}`,
                                )
                              : sortLabel(sort, m),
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
      // apps/web sends "Test model" here while no model is ready to test.
      const testable = active !== undefined && status.state !== "missing-model";
      const row = Settings.Row(h, {
        id: "speech-models",
        title: m(msg("Models")),
        description: m(
          msg`Grades and seconds per 30 s use Handy’s reference ${{ tier: status.benchmarkTier === "cpu" ? "CPU" : "GPU" }}, not your hardware. Select languages for balanced recommendations.`,
        ),
        children: [
          h.div.class("@container/voice-models").children(
            h.div.class("mt-3 flex min-w-0 gap-2").children(
              SearchInput(h, {
                value: model.search,
                onUpdate: (value) => VoiceModelBrowserMessage.UpdatedSearch({ value }),
                label: m(msg("Search transcription models")),
                placeholder: m(msg("Search models")),
                clearOnEscape: true,
                height: "fit",
                // apps/web's SearchIcon at its default size-4.
                iconSize: 16,
                resolve: m,
              }).class("min-w-0 flex-1"),
              languageMenu,
              sortMenu,
            ),
            h.div
              .attr("role", "region")
              .attr("aria-label", m(msg("Transcription models")))
              .attr("tabindex", "0")
              .class(
                "mt-2 mb-2 max-h-96 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/60",
              )
              .children(
                sorted.length === 0
                  ? h.p
                      .class("px-3 py-3 text-sm text-muted-foreground")
                      .children(m(msg("No models match.")))
                  : null,
                rendered.map((entry) => {
                  const shown =
                    entry.id === model.requestedDownload && entry.state === "downloadable"
                      ? { ...entry, state: "downloading" as const }
                      : entry;
                  const common = {
                    model: shown,
                    comparisonLanguages: selected,
                    recommendation: recommendations.get(entry.id),
                    benchmarkTier: tier,
                    busy: controlsDisabled,
                    canCancel,
                  };
                  const handlers = actionsFor(entry);
                  return entry.active
                    ? TranscriptionTest(h, {
                        key: entry.id,
                        props: { ...common, hidden: !sorted.includes(entry) },
                        onEmit: {
                          PressedSelect: () => handlers.onSelect,
                          PressedDelete: () => handlers.onDelete,
                          PressedCancelDownload: () => handlers.onCancel,
                        },
                      })
                    : h.div
                        .key(entry.id)
                        .children(modelCard<Msg>(h, m, locale, { ...common, ...handlers }));
                }),
              ),
            status.supportsModelLinking && canReadFiles
              ? h.form
                  .class(
                    "mb-2 flex flex-col items-start gap-2 @min-[28rem]/voice-models:flex-row @min-[28rem]/voice-models:items-center",
                  )
                  .on("submit", () => VoiceModelBrowserMessage.SubmittedExistingPath(), {
                    preventDefault: true,
                  })
                  .children(
                    h.div.class("w-full min-w-0 flex-1").children(
                      // apps/web's compact Input: a 28px input inside its 30px bordered group.
                      InputGroup.Root(h, { size: "compact", height: "compactInput" }).children(
                        InputGroup.Input(h, {
                          value: model.existingPath,
                          onUpdate: (value) =>
                            VoiceModelBrowserMessage.UpdatedExistingPath({ value }),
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
                    ),
                    Button(h, {
                      size: "sm",
                      variant: "outline",
                      disabled: controlsDisabled || model.existingPath.trim() === "",
                    })
                      .attr("type", "submit")
                      .children(m(msg("Use existing"))),
                  )
              : null,
          ),
        ],
      });
      return withSearchFallbacks(h, row, [!testable && "transcription-test"]);
    },
  })
  .pipe(
    Component.provide(RunModelAction.layer),
    Component.provide(RefreshCatalog.layer),
    Component.provide(GetSpeechCatalog.layer),
    Component.provide(RefreshLoadState.layer),
    Component.provide(GetSpeechModelLoadState.layer),
    Component.provide(GetSessionGrants.layer),
    Component.provide(LiveClientSettings.layer),
    Component.provide(UpdateClientSettings.layer),
  );
