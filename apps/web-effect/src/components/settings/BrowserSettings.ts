import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH,
  BrowserSearchEngine,
  DEFAULT_BROWSER_SEARCH_ENGINE,
  PreviewViewportSetting,
  resolveBrowserProfiles,
} from "@t3tools/contracts";
import { isValidSearchUrlTemplate } from "@t3tools/shared/preview";
import { PREVIEW_VIEWPORT_PRESETS } from "@t3tools/shared/previewViewport";
import { EllipsisVertical, Plus } from "lucide";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";

import { SaveAgentsSettings } from "./AgentsCommands.ts";
import { GetAgentsEnvironment } from "./AgentsQueries.ts";
import { AgentsBanner, UnavailableGroup } from "./AgentsSettingsUi.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Icons } from "../Icons.ts";
import { Badge, Button, Input, inputClass, LucideIcon, Settings, Switch } from "../../ui/index.ts";
import { SettingsSelect } from "./DataSelect.ts";

const SEARCH_ENGINE_LABELS: Readonly<Record<BrowserSearchEngine, string>> = {
  duckduckgo: "DuckDuckGo",
  google: "Google",
  bing: "Bing",
  brave: "Brave Search",
  kagi: "Kagi",
  ecosia: "Ecosia",
  custom: msg("Custom", { $context: "custom search engine" }),
};

/** Search engine choices are a device preference, kept with apps/web's client settings. */
class SaveSearchSettings extends Command.Service<SaveSearchSettings>()(
  "settings-agents/SaveSearchSettings",
  {
    args: {
      engine: Schema.optionalKey(BrowserSearchEngine),
      customUrl: Schema.optionalKey(Schema.String),
    },
    success: Component.Noop,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ engine, customUrl }) =>
        core
          .updateClientSettings({
            ...(engine === undefined ? {} : { browserSearchEngine: engine }),
            ...(customUrl === undefined ? {} : { browserCustomSearchUrl: customUrl }),
          })
          .pipe(Effect.as(Component.noop));
    }),
  );
}

const APPEARANCE_LABELS: Readonly<Record<string, string>> = {
  system: msg("System", { $context: "appearance follows the system" }),
  light: msg("Light", { $context: "appearance" }),
  dark: msg("Dark", { $context: "appearance" }),
};

const LINK_TARGET_LABELS: Readonly<Record<string, string>> = {
  system: msg("Your default browser"),
  app: "T3 Code",
};

/** What the desktop-only rows show; web clients read them but cannot change them. */
const DesktopValues = Schema.Struct({
  linkTarget: Schema.String,
  autoShow: Schema.Boolean,
  viewport: PreviewViewportSetting,
  zoom: Schema.Number,
  appearance: Schema.String,
  frameRate: Schema.Number,
  showKeys: Schema.Boolean,
  showMouse: Schema.Boolean,
  profiles: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  defaultProfileId: Schema.String,
});
type DesktopValues = typeof DesktopValues.Type;

function viewportLabel(viewport: PreviewViewportSetting, m: MFunctionType): string {
  if (viewport._tag === "fill") return m(msg("Fill panel"));
  if (viewport._tag === "preset") {
    const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === viewport.presetId);
    if (preset) return preset.label;
  }
  return m(msg("Responsive"));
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
  PickedSearchEngine: { engine: BrowserSearchEngine },
  UpdatedCustomSearchUrl: { value: Schema.String },
  BlurredCustomSearchUrl: {},
  PressedResetSearchEngine: {},
});

/** A disabled Select trigger showing `label`, as apps/web's desktop-only selects on the web. */
const DisabledSelect = <M>(h: Html.H<M>, label: string, ariaLabel: string, width = "sm:w-40") =>
  h.button
    .attr("type", "button")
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
const BrowserProfilesRow = <M>(h: Html.H<M>, desktop: DesktopValues | null, m: MFunctionType) => {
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
                    .children(profile.name),
                  profile.id === (desktop?.defaultProfileId ?? "default")
                    ? h.span
                        .class("flex opacity-64")
                        .children(
                          Badge(h, { variant: "default" }).children(
                            m(msg("Default", { $context: "default browser profile badge" })),
                          ),
                        )
                    : null,
                ),
              Button(h, { variant: "ghost-muted", size: "icon-xs", disabled: true })
                .attr("aria-label", m(msg("{name} options", { name: profile.name })))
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
            Command.map((error) => BrowserSettingsMessage.CompletedSaveSettings({ error })),
          ),
        ),
      CompletedSaveSettings: ($, { error }) => $.evolve({ error }),
      DismissedError: ($) => $.evolve({ error: null }),
      ReceivedSearchSettings: ($, { engine, customUrl, desktop }) =>
        $.evolve({ engine, customUrl, desktop }),
      PickedSearchEngine: ($, { engine }) =>
        $.evolve({ engine }).run(SaveSearchSettings.make({ engine })),
      UpdatedCustomSearchUrl: ($, { value }) =>
        $.evolve({ customUrlDraft: value.slice(0, BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH) }),
      BlurredCustomSearchUrl: ($) => {
        const draft = $.model.customUrlDraft;
        if (draft === null) return $.model;
        const customUrl = draft.trim();
        return $.evolve({ customUrl, customUrlDraft: null }).run(
          SaveSearchSettings.make({ customUrl }),
        );
      },
      PressedResetSearchEngine: ($) =>
        $.evolve({
          engine: DEFAULT_BROWSER_SEARCH_ENGINE,
          customUrl: "",
          customUrlDraft: null,
        }).run(SaveSearchSettings.make({ engine: DEFAULT_BROWSER_SEARCH_ENGINE, customUrl: "" })),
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
      return Settings.Page(h).children(
        Settings.Section(h, {
          id: "browser-agent-access",
          title: m(msg("Agent access")),
          headerAction: null,
          children: [
            AsyncResult.match(h.queries.environment, {
              onInitial: () => Settings.Note(h).children(m(msg("Loading…"))),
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
            UnavailableGroup(h, m(msg("Only available in the desktop app.")), [
              BrowserProfilesRow(h, model.desktop, m),
              Settings.Row(h, {
                id: "browser-link-target",
                title: m(msg("Open links in")),
                description: m(
                  msg(
                    "Where links in the chat and terminal open. Hold ⌘ or Ctrl while clicking a link to open it in your default browser either way.",
                  ),
                ),
                control: DisabledSelect(
                  h,
                  m(LINK_TARGET_LABELS[model.desktop?.linkTarget ?? "system"] ?? ""),
                  m(msg("Open links in")),
                ),
              }),
              Settings.Row(h, {
                id: "browser-auto-show-floating-preview",
                title: m(msg("Auto-show floating preview")),
                description: m(
                  msg(
                    "Show the floating preview when an agent opens a browser or device unless the agent says otherwise.",
                  ),
                ),
                control: Switch(h, {
                  checked: model.desktop?.autoShow ?? true,
                  disabled: true,
                  label: m(msg("Auto-show floating preview")),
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
                  status: isValidSearchUrlTemplate(model.customUrlDraft ?? model.customUrl)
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
                    .class("w-full sm:w-64")
                    .on("blur", BrowserSettingsMessage.BlurredCustomSearchUrl()),
                })
              : null,
            Settings.AdvancedFold(h, {
              open: model.advancedOpen,
              onToggle: BrowserSettingsMessage.ToggledAdvanced(),
              label: m(msg("Advanced")),
              children: [
                UnavailableGroup(h, m(msg("Only available in the desktop app.")), [
                  Settings.Row(h, {
                    title: m(msg("Default browser viewport")),
                    description: m(
                      msg(
                        "Tab size for you and agents. Fill fits the panel; other sizes show the device toolbar.",
                      ),
                    ),
                    control: DisabledSelect(
                      h,
                      model.desktop
                        ? viewportLabel(model.desktop.viewport, m)
                        : m(msg("Fill panel")),
                      m(msg("Default browser viewport")),
                      "sm:w-44",
                    ),
                  }),
                  Settings.Row(h, {
                    title: m(msg("Default browser zoom")),
                    description: m(msg("Page zoom applied to new browser tabs.")),
                    control: DisabledSelect(
                      h,
                      `${Math.round((model.desktop?.zoom ?? 1) * 100)}%`,
                      m(msg("Default browser zoom")),
                    ),
                  }),
                  Settings.Row(h, {
                    title: m(msg("Default browser appearance")),
                    description: m(
                      msg(
                        "The color scheme pages are told to prefer. System follows your OS setting.",
                      ),
                    ),
                    control: DisabledSelect(
                      h,
                      m(APPEARANCE_LABELS[model.desktop?.appearance ?? "system"] ?? ""),
                      m(msg("Default browser appearance")),
                    ),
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
            UnavailableGroup(h, m(msg("Only available in the desktop app.")), [
              Settings.Row(h, {
                id: "browser-recording-frame-rate",
                title: m(msg("Browser recording frame rate")),
                description: m(
                  msg("Maximum recording rate. 30 fps saves CPU and storage; 60 fps is smoother."),
                ),
                control: DisabledSelect(
                  h,
                  `${model.desktop?.frameRate ?? 30} fps`,
                  m(msg("Browser recording frame rate")),
                ),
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
                  checked: model.desktop?.showKeys ?? true,
                  disabled: true,
                  label: m(msg("Show key presses in recordings")),
                }),
              }),
              Settings.Row(h, {
                id: "browser-recording-mouse-presses",
                title: m(msg("Show mouse presses in recordings")),
                description: m(msg("Highlight mouse presses and held buttons in new recordings.")),
                control: Switch(h, {
                  checked: model.desktop?.showMouse ?? true,
                  disabled: true,
                  label: m(msg("Show mouse presses in recordings")),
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
      SaveSearchSettings.layer,
    ]),
  );
