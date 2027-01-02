import { textDirection } from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH,
  BrowserLinkTarget,
  BrowserSearchEngine,
  DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW,
  DEFAULT_BROWSER_LINK_TARGET,
  DEFAULT_BROWSER_SEARCH_ENGINE,
  DEFAULT_BROWSER_VIEWPORT,
} from "@t3tools/contracts/settings";
import {
  BROWSER_RECORDING_FRAME_RATES,
  BrowserRecordingFrameRate,
  DEFAULT_BROWSER_RECORDING_FRAME_RATE,
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  FILL_PREVIEW_VIEWPORT,
  PREVIEW_VIEWPORT_MAX_AREA,
  PREVIEW_VIEWPORT_MAX_DIMENSION,
  PREVIEW_VIEWPORT_MIN_DIMENSION,
  PREVIEW_ZOOM_LEVELS,
  PreviewAppearancePreference,
  PreviewViewportSetting,
  PreviewZoomFactor,
} from "@t3tools/contracts/preview";
import { resolveBrowserProfiles } from "@t3tools/contracts/browserProfile";
import { ClientSettingsPatch } from "../../domain/settings/clientSettingsPatch.ts";
import { isValidSearchUrlTemplate } from "@t3tools/shared/preview";
import { PREVIEW_VIEWPORT_PRESETS } from "@t3tools/shared/previewViewport";
import { EllipsisVertical, Plus } from "lucide";
import { msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M as Messages } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { AgentsBanner, UnavailableGroup } from "./AgentsSettingsUi.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { BrowserProfiles } from "../desktop/browserImport/BrowserProfiles.ts";
import { I18n } from "../../i18n/I18n.ts";
import { isElectron } from "../../lib/desktop.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Icons } from "../Icons.ts";
import {
  Badge,
  Button,
  Input,
  inputClass,
  LucideIcon,
  NumberField,
  Settings,
  Switch,
  Tooltip,
} from "../../ui/index.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsSettingsPatch, AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";

const SEARCH_ENGINE_LABELS: Readonly<Record<BrowserSearchEngine, Marked>> = {
  duckduckgo: "DuckDuckGo",
  google: "Google",
  bing: "Bing",
  brave: "Brave Search",
  kagi: "Kagi",
  ecosia: "Ecosia",
  custom: msg({ context: "custom search engine" })`Custom`,
};

/** Browser choices are device preferences, kept with apps/web's client settings. */
class SaveClientSettings extends Command.Service<SaveClientSettings>()(
  "settings-agents/SaveBrowserClientSettings",
  {
    args: { patch: ClientSettingsPatch },
    success: Component.Noop,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ patch }) => core.updateClientSettings(patch).pipe(Effect.as(Component.noop));
    }),
  );
}

const APPEARANCE_LABELS: Readonly<Record<PreviewAppearancePreference, Marked>> = {
  system: msg({ context: "appearance follows the system" })`System`,
  light: msg({ context: "appearance" })`Light`,
  dark: msg({ context: "appearance" })`Dark`,
};

const LINK_TARGET_LABELS: Readonly<Record<BrowserLinkTarget, Marked>> = {
  system: msg("Your default browser"),
  app: "T3 Code",
};

/** What the desktop-only rows show; web clients read them but cannot change them. */
const DesktopValues = Schema.Struct({
  linkTarget: BrowserLinkTarget,
  autoShow: Schema.Boolean,
  viewport: PreviewViewportSetting,
  zoom: PreviewZoomFactor,
  appearance: PreviewAppearancePreference,
  frameRate: BrowserRecordingFrameRate,
  showKeys: Schema.Boolean,
  showMouse: Schema.Boolean,
  profiles: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  defaultProfileId: Schema.String,
});
type DesktopValues = typeof DesktopValues.Type;

const FILL_VALUE = "fill";
const RESPONSIVE_VALUE = "responsive";
const RESPONSIVE_SEED_SIZE = { width: 1280, height: 800 } as const;

const viewportSelectValue = (viewport: PreviewViewportSetting): string =>
  viewport._tag === "fill"
    ? FILL_VALUE
    : viewport._tag === "preset" &&
        PREVIEW_VIEWPORT_PRESETS.some((preset) => preset.id === viewport.presetId)
      ? viewport.presetId
      : RESPONSIVE_VALUE;

function viewportLabel(viewport: PreviewViewportSetting, m: Messages): string {
  const value = viewportSelectValue(viewport);
  if (value === FILL_VALUE) return m(msg("Fill panel"));
  if (value === RESPONSIVE_VALUE) return m(msg("Responsive"));
  return PREVIEW_VIEWPORT_PRESETS.find((preset) => preset.id === value)?.label ?? "";
}

/** The viewport a pick in the viewport select stores; a size kept when switching to Responsive. */
function pickedViewport(
  value: string,
  current: PreviewViewportSetting,
): PreviewViewportSetting | undefined {
  if (value === FILL_VALUE) return FILL_PREVIEW_VIEWPORT;
  if (value === RESPONSIVE_VALUE) {
    return current._tag === "fill"
      ? { _tag: "freeform", ...RESPONSIVE_SEED_SIZE }
      : { _tag: "freeform", width: current.width, height: current.height };
  }
  const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === value);
  return preset === undefined
    ? undefined
    : { _tag: "preset", width: preset.width, height: preset.height, presetId: preset.id };
}

const isValidDimension = (value: number) =>
  Number.isInteger(value) &&
  value >= PREVIEW_VIEWPORT_MIN_DIMENSION &&
  value <= PREVIEW_VIEWPORT_MAX_DIMENSION;

const zoomLabel = (zoomFactor: number) => `${Math.round(zoomFactor * 100)}%`;

/** apps/web's ScreenRotationIcon. */
const ScreenRotationIcon = <M>(h: Html.H<M>) =>
  h
    .el("svg")
    .attrs({
      viewBox: "0 0 24 24",
      width: "16",
      height: "16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    })
    .children(
      h.el("rect").attrs({
        x: "7.25",
        y: "7.25",
        width: "9.5",
        height: "9.5",
        rx: "1.4",
        transform: "rotate(-45 12 12)",
      }),
      ...[
        "M12.5 2a10 10 0 0 1 8.4 5.4",
        "M20.8 3.5v4h-4",
        "M11.5 22a10 10 0 0 1-8.4-5.4",
        "M3.2 20.5v-4h4",
      ].map((d) => h.el("path").key(d).attrs({ d })),
    );

type BrowserSettingsMessage = typeof BrowserSettingsMessage.Type;
class SaveAgentsSettings extends Command.Service<SaveAgentsSettings>()(
  "settings/BrowserSettings/SaveAgentsSettings",
  {
    args: { patch: AgentsSettingsPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.updateSettings(patch).pipe(Effect.asVoid);
    }),
  );
}

const BrowserSettingsMessage = UiSchema.TaggedEnum({
  ToggledAgentBrowserAccess: { enabled: Schema.Boolean },
  CompletedSaveSettings: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
  ReceivedSearchSettings: {
    engine: BrowserSearchEngine,
    customUrl: Schema.String,
    desktop: DesktopValues,
  },
  ToggledAdvanced: {},
  ChangedClientSettings: { patch: ClientSettingsPatch },
  CommittedViewportSize: {
    axis: Schema.Literals(["width", "height"]),
    value: Schema.NullOr(Schema.Number),
  },
  PickedSearchEngine: { engine: BrowserSearchEngine },
  UpdatedCustomSearchUrl: { value: Schema.String },
  CommittedCustomSearchUrl: {},
  PressedResetSearchEngine: {},
});

/** A disabled Select trigger showing `label`, as apps/web's desktop-only selects on the web. */
const DisabledSelect = <M>(h: Html.H<M>, label: string, ariaLabel: string, width = "sm:w-40") =>
  h.button
    .attr("type", "button")
    .attr("role", "combobox")
    .attr("aria-expanded", "false")
    .attr("aria-label", ariaLabel)
    .attr("data-slot", "select-trigger")
    .disabled(true)
    .class(
      inputClass({ size: "sm" }),
      "inline-flex w-full items-center justify-between gap-2 text-left",
      width,
    )
    .children(
      h.span.class("min-w-0 flex-1 truncate").children(label),
      h.span.class("inline-flex shrink-0 opacity-70").children(Icons.chevronDown(h, 12)),
    );

/** apps/web's BrowserProfilesSetting, read-only: profiles live in the desktop app. */
const BrowserProfilesRow = <M>(h: Html.H<M>, desktop: DesktopValues | null, m: Messages) => {
  const profiles = desktop?.profiles ?? [{ id: "default", name: m(msg("Default")) }];
  return Settings.Row(h, {
    id: "browser-profiles",
    title: m(msg("Browser profiles")),
    description: m(
      msg("Profiles separate cookies and logins. Incognito data is cleared when the app closes."),
    ),
    control: Button(h, { variant: "outline", size: "sm", disabled: true }).children(
      LucideIcon(h, Plus),
      m(msg("Add profile")),
    ),
    children: [
      h.div.class("mt-2 mb-2 overflow-hidden rounded-lg border border-border/60").children(
        profiles.map((profile, index) =>
          h.div
            .key(profile.id)
            .class(
              "flex items-center gap-3 px-3 py-2",
              index > 0 ? "border-t border-border/60" : "",
            )
            .children(
              h.span
                .class("flex min-w-0 flex-1 items-center gap-2")
                .children(
                  h.span
                    .class("truncate text-sm text-foreground opacity-64")
                    .attr("dir", textDirection(profile.name))
                    .children(profile.name),
                  profile.id === (desktop?.defaultProfileId ?? "default")
                    ? h.span
                        .class("flex opacity-64")
                        .children(
                          Badge(h, { variant: "default" }).children(
                            m(msg({ context: "default browser profile badge" })`Default`),
                          ),
                        )
                    : null,
                ),
              Button(h, { variant: "ghost-muted", size: "icon-xs", disabled: true })
                .attr("aria-label", m(msg`${{ name: profile.name }} options`))
                .children(LucideIcon(h, EllipsisVertical)),
            ),
        ),
      ),
    ],
  });
};

export const BrowserSettings = Html.component({
  name: "BrowserSettings",
  props: SettingsSectionProps,
  model: Schema.Struct({
    error: Schema.NullOr(Schema.String),
    engine: BrowserSearchEngine,
    customUrl: Schema.String,
    /** What the custom URL field shows while it is being edited. */
    customUrlDraft: Schema.NullOr(Schema.String),
    desktop: Schema.NullOr(DesktopValues),
    advancedOpen: Schema.Boolean,
  }),
  message: BrowserSettingsMessage,
  queries: {
    environment: {
      query: GetAgentsEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      error: null,
      engine: DEFAULT_BROWSER_SEARCH_ENGINE,
      customUrl: "",
      customUrlDraft: null,
      desktop: null,
      advancedOpen: false,
    }),
    update: {
      ToggledAdvanced: ($) => $.evolve({ advancedOpen: (open) => !open }),
      ToggledAgentBrowserAccess: ($, { enabled }) =>
        $.run(
          SaveAgentsSettings.make({ patch: { enableAgentBrowserAccess: enabled } }).pipe(
            agentsResult((error) => BrowserSettingsMessage.CompletedSaveSettings({ error })),
          ),
        ),
      CompletedSaveSettings: ($, { error }) => $.evolve({ error }),
      DismissedError: ($) => $.evolve({ error: null }),
      ReceivedSearchSettings: ($, { engine, customUrl, desktop }) =>
        $.evolve({ engine, customUrl, desktop }),
      ChangedClientSettings: ($, { patch }) => $.run(SaveClientSettings.make({ patch })),
      // Commit on blur or Enter so valid intermediate sizes are not saved per keystroke.
      CommittedViewportSize: ($, { axis, value }) => {
        const current = $.model.desktop?.viewport ?? DEFAULT_BROWSER_VIEWPORT;
        if (current._tag === "fill" || value === null || !isValidDimension(value)) return $.model;
        const width = axis === "width" ? value : current.width;
        const height = axis === "height" ? value : current.height;
        if (width * height > PREVIEW_VIEWPORT_MAX_AREA) return $.model;
        if (width === current.width && height === current.height) return $.model;
        return $.run(
          SaveClientSettings.make({
            patch: { browserDefaultViewport: { _tag: "freeform", width, height } },
          }),
        );
      },
      PickedSearchEngine: ($, { engine }) =>
        $.evolve({ engine }).run(
          SaveClientSettings.make({ patch: { browserSearchEngine: engine } }),
        ),
      UpdatedCustomSearchUrl: ($, { value }) =>
        $.evolve({ customUrlDraft: value.slice(0, BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH) }),
      CommittedCustomSearchUrl: ($) => {
        const draft = $.model.customUrlDraft;
        if (draft === null) return $.model;
        const customUrl = draft.trim();
        return $.evolve({ customUrl, customUrlDraft: null }).run(
          SaveClientSettings.make({ patch: { browserCustomSearchUrl: customUrl } }),
        );
      },
      PressedResetSearchEngine: ($) =>
        $.evolve({
          engine: DEFAULT_BROWSER_SEARCH_ENGINE,
          customUrl: "",
          customUrlDraft: null,
        }).run(
          SaveClientSettings.make({
            patch: {
              browserSearchEngine: DEFAULT_BROWSER_SEARCH_ENGINE,
              browserCustomSearchUrl: "",
            },
          }),
        ),
    },
    subscriptions: () => [
      Subscription.make(
        "browser-search-settings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.clientSettings.pipe(
              Stream.map((settings) =>
                BrowserSettingsMessage.ReceivedSearchSettings({
                  engine: settings.browserSearchEngine,
                  customUrl: settings.browserCustomSearchUrl,
                  desktop: {
                    linkTarget: settings.browserLinkTarget,
                    autoShow: settings.browserAutoShowFloatingPreview,
                    viewport: settings.browserDefaultViewport,
                    zoom: settings.browserDefaultZoomFactor,
                    appearance: settings.browserDefaultAppearance,
                    frameRate: settings.browserRecordingFrameRate,
                    showKeys: settings.browserRecordingShowKeyPresses,
                    showMouse: settings.browserRecordingShowMousePresses,
                    profiles: resolveBrowserProfiles(settings.browserProfiles)
                      .filter((profile) => profile.kind !== "incognito")
                      .map((profile) => ({ id: profile.id, name: profile.name })),
                    defaultProfileId: settings.browserDefaultProfileId,
                  },
                }),
              ),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const disabled = !isElectron;
      const desktop = model.desktop;
      const change = (patch: ClientSettingsPatch) =>
        BrowserSettingsMessage.ChangedClientSettings({ patch });
      /** apps/web's SettingsUnavailableGroup: the notice on the web, the bare rows in Electron. */
      const desktopOnly = <C extends View.Children<BrowserSettingsMessage>>(rows: C) =>
        disabled ? [UnavailableGroup(h, m(msg("Only available in the desktop app.")), rows)] : rows;
      const reset = (show: boolean, label: string, patch: ClientSettingsPatch) =>
        !disabled && show
          ? Settings.ResetButton(h, { label, onPress: change(patch), resolve: m })
          : null;
      const linkTarget = desktop?.linkTarget ?? DEFAULT_BROWSER_LINK_TARGET;
      const autoShow = desktop?.autoShow ?? DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW;
      const viewport = desktop?.viewport ?? DEFAULT_BROWSER_VIEWPORT;
      const zoom = desktop?.zoom ?? DEFAULT_PREVIEW_ZOOM_FACTOR;
      const appearance = desktop?.appearance ?? DEFAULT_PREVIEW_APPEARANCE;
      const frameRate = desktop?.frameRate ?? DEFAULT_BROWSER_RECORDING_FRAME_RATE;
      const dimensionField = (axis: "width" | "height", value: number, label: string) =>
        NumberField.Root(h, {
          key: `viewport-${axis}`,
          props: {
            value,
            min: PREVIEW_VIEWPORT_MIN_DIMENSION,
            max: PREVIEW_VIEWPORT_MAX_DIMENSION,
            format: { useGrouping: false },
            disabled,
          },
          onEmit: NumberField.events(h, {
            onUpdate: () => undefined,
            onCommit: (committed) =>
              BrowserSettingsMessage.CommittedViewportSize({ axis, value: committed }),
          }),
          view: (numberField) =>
            numberField.root(h.div.class("w-20")).children(
              NumberField.Group(h, numberField, {
                label,
                size: "sm",
                resolve: m,
                steppers: false,
              }),
            ),
        });
      return Settings.Page(h).children(
        Settings.Section(h, {
          id: "browser-agent-access",
          title: m(msg("Agent access")),
          headerAction: null,
          children: [
            AsyncResult.match(h.queries.environment, {
              onInitial: () =>
                Settings.SkeletonRows(h, { label: m(msg("Loading…")), controls: ["switch"] }),
              onFailure: () =>
                Settings.Note(h).children(
                  m(msg("Connect an environment to change browser access.")),
                ),
              onSuccess: ({ value: environment }) =>
                Settings.Row(h, {
                  id: "agent-browser-access",
                  title: m(msg("Agent browser access")),
                  badge: InheritanceBadge(h, m, h.props, environment, "enableAgentBrowserAccess"),
                  description: m(
                    msg("Allow agents to use the shared browser. Projects can override it."),
                  ),
                  control: Switch(h, {
                    checked: environment.enableAgentBrowserAccess,
                    label: m(msg("Agent browser access")),
                    onToggle: BrowserSettingsMessage.ToggledAgentBrowserAccess({
                      enabled: !environment.enableAgentBrowserAccess,
                    }),
                  }),
                }),
            }),
          ],
        }),
        Settings.Section(h, {
          id: "browser",
          title: m(msg("Browsing")),
          headerAction: null,
          children: [
            isElectron
              ? BrowserProfiles(h, {
                  props: {
                    defaultProfileReadOnly:
                      (h.props.projectScope ?? null) !== null ||
                      (h.props.checkoutScope ?? null) !== null,
                  },
                })
              : null,
            ...desktopOnly([
              isElectron ? null : BrowserProfilesRow(h, desktop, m),
              Settings.Row(h, {
                id: "browser-link-target",
                title: m(msg("Open links in")),
                description: m(
                  msg(
                    "Where links in the chat and terminal open. Hold ⌘ or Ctrl while clicking a link to open it in your default browser either way.",
                  ),
                ),
                reset: reset(
                  linkTarget !== DEFAULT_BROWSER_LINK_TARGET,
                  m(msg("Reset link target to default")),
                  { browserLinkTarget: DEFAULT_BROWSER_LINK_TARGET },
                ),
                control: disabled
                  ? DisabledSelect(h, m(LINK_TARGET_LABELS[linkTarget]), m(msg("Open links in")))
                  : SettingsSelect(h, {
                      key: "link-target",
                      label: m(msg("Open links in")),
                      width: "w-full sm:w-auto sm:min-w-40",
                      value: linkTarget,
                      options: BrowserLinkTarget.literals.map((target) => ({
                        value: target,
                        label: m(LINK_TARGET_LABELS[target]),
                      })),
                      onChange: (target) => change({ browserLinkTarget: target }),
                    }),
              }),
              Settings.Row(h, {
                id: "browser-auto-show-floating-preview",
                title: m(msg("Auto-show floating preview")),
                description: m(
                  msg(
                    "Show the floating preview when an agent opens a browser or device unless the agent says otherwise, and when you close the right panel.",
                  ),
                ),
                reset: reset(
                  autoShow !== DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW,
                  m(msg("Reset auto-show floating preview to default")),
                  { browserAutoShowFloatingPreview: DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW },
                ),
                control: Switch(h, {
                  checked: autoShow,
                  disabled,
                  label: m(msg("Auto-show floating preview")),
                  onToggle: change({ browserAutoShowFloatingPreview: !autoShow }),
                }),
              }),
            ]),
            Settings.Row(h, {
              id: "browser-search-engine",
              title: m(msg("Search engine")),
              description: m(
                msg("What the address bar searches when you type something that isn't a URL."),
              ),
              reset:
                model.engine !== DEFAULT_BROWSER_SEARCH_ENGINE || model.customUrl !== ""
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset search engine to default")),
                      onPress: BrowserSettingsMessage.PressedResetSearchEngine(),
                    })
                  : null,
              control: SettingsSelect(h, {
                key: "search-engine",
                label: m(msg("Search engine")),
                width: "w-full sm:w-40",
                value: model.engine,
                options: BrowserSearchEngine.literals.map((engine) => ({
                  value: engine,
                  label: m(SEARCH_ENGINE_LABELS[engine]),
                })),
                onChange: (engine) => BrowserSettingsMessage.PickedSearchEngine({ engine }),
              }),
            }),
            model.engine === "custom"
              ? Settings.Row(h, {
                  title: m(msg("Custom search URL")),
                  description: m(msg("Use %s where the search terms go.")),
                  // apps/web judges the saved URL, so the hint doesn't flicker while typing.
                  status: isValidSearchUrlTemplate(model.customUrl)
                    ? null
                    : m(
                        msg(
                          "Enter an http or https URL containing %s. Searches use DuckDuckGo until then.",
                        ),
                      ),
                  control: Input(h, {
                    value: model.customUrlDraft ?? model.customUrl,
                    size: "sm",
                    onUpdate: (value) => BrowserSettingsMessage.UpdatedCustomSearchUrl({ value }),
                  })
                    .attr("aria-label", m(msg("Custom search URL")))
                    .attr("placeholder", "https://example.com/search?q=%s")
                    .attr("autocapitalize", "none")
                    .attr("spellcheck", "false")
                    .attr("maxlength", String(BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH))
                    .class("w-full sm:w-64")
                    .on("blur", BrowserSettingsMessage.CommittedCustomSearchUrl())
                    .on("keydown", ({ key, composing }) =>
                      key === "Enter" && !composing
                        ? BrowserSettingsMessage.CommittedCustomSearchUrl()
                        : undefined,
                    ),
                })
              : null,
            Settings.AdvancedFold(h, {
              open: model.advancedOpen,
              onToggle: BrowserSettingsMessage.ToggledAdvanced(),
              label: m(msg("Advanced")),
              children: [
                ...desktopOnly([
                  Settings.Row(h, {
                    id: "browser-default-viewport",
                    title: m(msg("Default browser viewport")),
                    description: m(
                      msg(
                        "Tab size for you and agents. Fill fits the panel; other sizes show the device toolbar.",
                      ),
                    ),
                    reset: reset(
                      viewport._tag !== DEFAULT_BROWSER_VIEWPORT._tag,
                      m(msg("Reset default browser viewport to default")),
                      { browserDefaultViewport: DEFAULT_BROWSER_VIEWPORT },
                    ),
                    control: disabled
                      ? DisabledSelect(
                          h,
                          viewportLabel(viewport, m),
                          m(msg("Default browser viewport")),
                          "sm:w-44",
                        )
                      : h.div
                          .class("flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto")
                          .children(
                            SettingsSelect(h, {
                              key: "viewport",
                              label: m(msg("Default browser viewport")),
                              width: "w-full min-w-0 sm:w-44",
                              value: viewportSelectValue(viewport),
                              options: [
                                { value: FILL_VALUE, label: m(msg("Fill panel")) },
                                { value: RESPONSIVE_VALUE, label: m(msg("Responsive")) },
                                ...PREVIEW_VIEWPORT_PRESETS.map((preset) => ({
                                  value: preset.id,
                                  label: preset.label,
                                  detail: preset.detail,
                                  group: m(msg({ context: "standard viewport sizes" })`Standard`),
                                })),
                              ],
                              onChange: (value) => {
                                const next = pickedViewport(value, viewport);
                                return next === undefined
                                  ? undefined
                                  : change({ browserDefaultViewport: next });
                              },
                            }),
                            viewport._tag === "fill"
                              ? null
                              : h.div.class("flex min-w-0 items-center gap-1").children(
                                  dimensionField(
                                    "width",
                                    viewport.width,
                                    m(msg("Default viewport width")),
                                  ),
                                  h.span.class("text-xs text-muted-foreground").children("×"),
                                  dimensionField(
                                    "height",
                                    viewport.height,
                                    m(msg("Default viewport height")),
                                  ),
                                  Tooltip.Trigger(h, {
                                    key: "viewport-rotate",
                                    label: m(msg("Rotate")),
                                    render: (trigger) =>
                                      Button(h, {
                                        element: trigger(h.button),
                                        variant: "ghost-muted",
                                        size: "icon-sm",
                                        onPress: change({
                                          browserDefaultViewport: {
                                            ...viewport,
                                            width: viewport.height,
                                            height: viewport.width,
                                          },
                                        }),
                                      })
                                        .attr(
                                          "aria-label",
                                          viewport.height >= viewport.width
                                            ? m(msg("Rotate to landscape"))
                                            : m(msg("Rotate to portrait")),
                                        )
                                        .children(ScreenRotationIcon(h)),
                                  }),
                                ),
                          ),
                  }),
                  Settings.Row(h, {
                    id: "browser-default-zoom",
                    title: m(msg("Default browser zoom")),
                    description: m(msg("Page zoom applied to new browser tabs.")),
                    reset: reset(
                      zoom !== DEFAULT_PREVIEW_ZOOM_FACTOR,
                      m(msg("Reset default browser zoom to default")),
                      { browserDefaultZoomFactor: DEFAULT_PREVIEW_ZOOM_FACTOR },
                    ),
                    control: disabled
                      ? DisabledSelect(h, zoomLabel(zoom), m(msg("Default browser zoom")))
                      : SettingsSelect(h, {
                          key: "zoom",
                          label: m(msg("Default browser zoom")),
                          width: "w-full sm:w-40",
                          value: String(zoom),
                          options: PREVIEW_ZOOM_LEVELS.map((level) => ({
                            value: String(level),
                            label: zoomLabel(level),
                          })),
                          onChange: (value) => {
                            const next = PREVIEW_ZOOM_LEVELS.find(
                              (level) => String(level) === value,
                            );
                            return next === undefined
                              ? undefined
                              : change({ browserDefaultZoomFactor: next });
                          },
                        }),
                  }),
                  Settings.Row(h, {
                    id: "browser-default-appearance",
                    title: m(msg("Default browser appearance")),
                    description: m(
                      msg(
                        "The color scheme pages are told to prefer. System follows your OS setting.",
                      ),
                    ),
                    reset: reset(
                      appearance !== DEFAULT_PREVIEW_APPEARANCE,
                      m(msg("Reset default browser appearance to default")),
                      { browserDefaultAppearance: DEFAULT_PREVIEW_APPEARANCE },
                    ),
                    control: disabled
                      ? DisabledSelect(
                          h,
                          m(APPEARANCE_LABELS[appearance]),
                          m(msg("Default browser appearance")),
                        )
                      : SettingsSelect(h, {
                          key: "appearance",
                          label: m(msg("Default browser appearance")),
                          width: "w-full sm:w-40",
                          value: appearance,
                          options: PreviewAppearancePreference.literals.map((value) => ({
                            value,
                            label: m(APPEARANCE_LABELS[value]),
                          })),
                          onChange: (value) => change({ browserDefaultAppearance: value }),
                        }),
                  }),
                ]),
              ],
            }),
          ],
        }),
        Settings.Section(h, {
          id: "browser-recordings",
          title: m(msg("Recordings")),
          headerAction: null,
          children: [
            ...desktopOnly([
              Settings.Row(h, {
                id: "browser-recording-frame-rate",
                title: m(msg("Browser recording frame rate")),
                description: m(
                  msg("Maximum recording rate. 30 fps saves CPU and storage; 60 fps is smoother."),
                ),
                reset: reset(
                  frameRate !== DEFAULT_BROWSER_RECORDING_FRAME_RATE,
                  m(msg("Reset browser recording frame rate to default")),
                  { browserRecordingFrameRate: DEFAULT_BROWSER_RECORDING_FRAME_RATE },
                ),
                control: disabled
                  ? DisabledSelect(h, `${frameRate} fps`, m(msg("Browser recording frame rate")))
                  : SettingsSelect(h, {
                      key: "frame-rate",
                      label: m(msg("Browser recording frame rate")),
                      width: "w-full sm:w-40",
                      value: String(frameRate),
                      options: BROWSER_RECORDING_FRAME_RATES.map((rate) => ({
                        value: String(rate),
                        label: `${rate} fps`,
                      })),
                      onChange: (value) => {
                        const next = BROWSER_RECORDING_FRAME_RATES.find(
                          (rate) => String(rate) === value,
                        );
                        return next === undefined
                          ? undefined
                          : change({ browserRecordingFrameRate: next });
                      },
                    }),
              }),
              Settings.Row(h, {
                id: "browser-recording-key-presses",
                title: m(msg("Show key presses in recordings")),
                description: m(
                  msg(
                    "Show pressed keys and shortcuts in new recordings. Password fields are excluded.",
                  ),
                ),
                control: Switch(h, {
                  checked: desktop?.showKeys ?? false,
                  disabled,
                  label: m(msg("Show key presses in recordings")),
                  onToggle: change({
                    browserRecordingShowKeyPresses: !(desktop?.showKeys ?? false),
                  }),
                }),
              }),
              Settings.Row(h, {
                id: "browser-recording-mouse-presses",
                title: m(msg("Show mouse presses in recordings")),
                description: m(msg("Highlight mouse presses and held buttons in new recordings.")),
                control: Switch(h, {
                  checked: desktop?.showMouse ?? false,
                  disabled,
                  label: m(msg("Show mouse presses in recordings")),
                  onToggle: change({
                    browserRecordingShowMousePresses: !(desktop?.showMouse ?? false),
                  }),
                }),
              }),
            ]),
          ],
        }),
        model.error === null
          ? null
          : AgentsBanner(
              h,
              {
                tone: "error",
                text: model.error,
                onDismiss: BrowserSettingsMessage.DismissedError(),
              },
              m,
            ),
      );
    },
  })
  .pipe(
    Component.provide([
      GetAgentsEnvironment.layer,
      SaveAgentsSettings.layer,
      SaveClientSettings.layer,
    ]),
  );
