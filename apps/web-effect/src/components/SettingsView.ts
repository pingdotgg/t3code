import { msg } from "gt-i18n";
import { Command, Component, Mount, Router, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlSubscription } from "@effect/ui/html";
import {
  ClientSettingsSchema,
  EnvironmentMachineKind,
  resolveEnvironmentMachineKind,
  ServerSettings,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { MFunctionType } from "gt-i18n/types";

import { hasCloudPublicConfig } from "../cloud/publicConfig.ts";
import * as CloudAuth from "../services/CloudAuth.ts";
import { cloudAuthSubscription } from "./cloud/t3ConnectCommands.ts";
import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { ThemePaletteId } from "../lib/theme.ts";
import { ProjectItem, projectRefOf, ServerSummary } from "../model.ts";
import { AppRoute } from "../routes.ts";
import { renderRegisteredSettingsSection } from "./settings/registry.ts";
import {
  REGISTERED_SETTINGS_SECTION_LABELS,
  settingsScopeSpacing,
  settingsSectionWidth,
} from "./settings/sections.ts";
import * as Environments from "../services/Environments.ts";
import * as ServerConfig from "../services/ServerConfig.ts";
import * as T3Connect from "../services/T3Connect.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import { Icons } from "./Icons.ts";
import { AboutSettings, WELCOME_SECTION } from "./settings/AboutSettings.ts";
import { AppearanceSettings } from "./settings/AppearanceSettings.ts";
import { ChatSettings } from "./settings/ChatSettings.ts";
import {
  EMPTY_SETTINGS_SNAPSHOT,
  resolveCopy,
  SettingsSnapshot,
  type CoreFormEvents,
  type CoreFormProps,
} from "./settings/CoreSettingsForm.ts";
import { SettingsSectionIcon } from "./settings/CoreSettingsIcons.ts";
import {
  changedDeviceSettingLabels,
  deviceDefaultsPatches,
} from "./settings/CoreSettingsRestore.ts";
import { CoreThemeState } from "./settings/CoreThemes.ts";
import {
  SETTINGS_NAV_LABELS,
  availableSettingsSearchItems,
  type CoreSettingsSearchEntry,
  NO_ENVIRONMENT_AVAILABILITY,
  RENAMED_SETTINGS_SECTIONS,
  resolveSettingsSection,
  SETTINGS_BREADCRUMB_LABELS,
  SETTINGS_DETAIL_PAGE_PARENTS,
  SETTINGS_SECTION_LABELS,
  searchSettings,
  settingsNavGroups,
} from "./settings/CoreSettingsSearch.ts";
import { PrefetchSettingsSection } from "./settings/PrefetchSettingsSection.ts";
import { ProvidersSettingsLayers } from "./settings/ProvidersSettings.ts";
import { DiffsSettings } from "./settings/DiffsSettings.ts";
import { GeneralSettings } from "./settings/GeneralSettings.ts";
import { KeybindingsSettings } from "./settings/KeybindingsSettings.ts";
import { LabsSettings } from "./settings/LabsSettings.ts";
import { OpenSourceLicensesSettings } from "./settings/OpenSourceLicensesSettings.ts";
import { VoiceSettings } from "./settings/VoiceSettings.ts";
import { Alert, Breadcrumb, Button, Dialog, Kbd, PlainButton, Settings } from "../ui/index.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as SettingsDataAcrossEnvironments from "../services/SettingsDataAcrossEnvironments.ts";
import * as SettingsDataApi from "../services/SettingsDataApi.ts";
import { CoreScopeSentence, scopeProjectKey } from "./settings/CoreScopeSentence.ts";
import * as ProjectFavicons from "../services/ProjectFavicons.ts";
import { faviconTargetsKey } from "./settings/DataProjectFavicon.ts";
import { projectKey } from "@t3tools/client-runtime/state/entities";

export const SettingsProps = Schema.Struct({
  section: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  palette: ThemePaletteId,
  inAppNotifications: Schema.Boolean,
  /** A setting to bring into view, from the command palette's settings search. */
  jump: Schema.optional(Schema.Struct({ targetId: Schema.String, request: Schema.Number })),
  /** The dialog's settings, which a section mounted later starts from. */
  initialSettings: Schema.optionalKey(SettingsSnapshot),
  /** The dialog's T3 Connect sign-in state, so a remounted sidebar footer starts from it. */
  initialCloudAuth: Schema.optionalKey(CloudAuth.CloudAuthState),
  serverSummary: Schema.NullOr(ServerSummary),
  projects: Schema.Array(ProjectItem),
  /** The environment the server's pages read and write; null is all of them. */
  scope: Schema.optional(Schema.NullOr(EnvironmentId)),
  /** The project in scope (its grouping key, the route's `?project=`); null is all projects. */
  projectScope: Schema.optional(Schema.NullOr(Schema.String)),
  /** The environments to pick from; the picker shows when there are several. */
  environments: Schema.optional(
    Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        label: Schema.String,
        primary: Schema.Boolean,
        /** Host the environment is reached at, to tell same-named machines apart. */
        address: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
export type SettingsProps = typeof SettingsProps.Type;

// Pages that act on one environment, so they offer no "All environments" (apps/web's singleEnvironment).
// Sharing & access shows one machine at a time, as apps/web's "Showing access for".
const SINGLE_ENVIRONMENT_SECTIONS = new Set(["providers", "secrets", "access"]);

const PRIMARY_SCOPE = "\u0000primary";
type ScopeKey = "" | typeof PRIMARY_SCOPE | EnvironmentId;

/**
 * The services a page reads: all environments (""), the primary alone, or another one. With no
 * environment chosen, single-environment pages act on the primary through the parent's services,
 * which are the primary's, so moving to them keeps the content mounted.
 */
function scopeKeyOf(props: SettingsProps): ScopeKey {
  const environments = props.environments ?? [];
  const chosen = environments.find((env) => env.environmentId === props.scope);
  if (chosen === undefined) return "";
  return chosen.primary ? PRIMARY_SCOPE : chosen.environmentId;
}

/** The one environment a page acts on, or null when it spans all of them. */
function scopedEnvironmentOf(props: SettingsProps): EnvironmentId | null {
  const key = scopeKeyOf(props);
  if (key === "" && !SINGLE_ENVIRONMENT_SECTIONS.has(props.section)) return null;
  if (key !== "" && key !== PRIMARY_SCOPE) return key;
  return (props.environments ?? []).find((env) => env.primary)?.environmentId ?? null;
}

function scopeLayer(
  key: ScopeKey,
): Layer.Layer<
  EnvironmentServices.EnvironmentServiceSet,
  never,
  | EnvironmentServices.EnvironmentServiceSet
  | EnvironmentServices.EnvironmentServices
  | SettingsDataAcrossEnvironments.PrimarySettingsDataApi
> {
  if (key === "") return EnvironmentServices.parentLayer;
  if (key !== PRIMARY_SCOPE) return EnvironmentServices.environmentLayer(key);
  // The primary alone: its own data service in place of the one that spans every environment.
  return Layer.merge(
    EnvironmentServices.parentLayer,
    Layer.effect(
      SettingsDataApi.SettingsDataApi,
      Effect.service(SettingsDataAcrossEnvironments.PrimarySettingsDataApi),
    ),
  );
}

// Pages about this device and app, not any environment, as apps/web's SETTINGS_DEVICE_ONLY_PATHS.
const DIALOG_BACKDROP =
  "dialog-backdrop fixed inset-0 z-50 transition-all duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0";

const DEVICE_ONLY_SECTIONS = new Set([
  "general",
  "appearance",
  "chat",
  "diffs",
  "snap-shot",
  "connections",
  "about",
]);

const SettingsAvailabilityModel = Schema.Struct({
  hasEnvironment: Schema.Boolean,
  agentFeedback: Schema.Boolean,
  fastWorktreeCheckout: Schema.Boolean,
  textGenerators: Schema.Boolean,
  secretProviders: Schema.Boolean,
  cloud: Schema.optional(Schema.Boolean),
  managedTunnel: Schema.optional(Schema.Boolean),
});

export const SettingsModel = Schema.Struct({
  /** The open scope menu in the "Applying settings for" sentence. */
  scopeMenu: Schema.NullOr(Schema.Literals(["project", "environment", "checkout"])),
  /** The filter typed into a long scope menu. */
  scopeQuery: Schema.String,
  /** The checkout (project id) of the project in scope; null is all of them. */
  checkoutScope: Schema.NullOr(Schema.String),
  availability: SettingsAvailabilityModel,
  search: Schema.String,
  searchResultIndex: Schema.Number,
  searchFocusRequest: Schema.Number,
  scrollTarget: Schema.String,
  scrollRequest: Schema.Number,
  clientSettings: Schema.NullOr(ClientSettingsSchema),
  serverSettings: Schema.NullOr(ServerSettings),
  themeState: Schema.NullOr(CoreThemeState),
  machine: Schema.NullOr(EnvironmentMachineKind),
  /** The scope sentence's project icons by project id. */
  favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  restoreConfirmOpen: Schema.Boolean,
  statusMessage: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type SettingsModel = typeof SettingsModel.Type;

export const SettingsMessage = UiSchema.TaggedEnum({
  SelectedEnvironment: { environmentId: Schema.NullOr(EnvironmentId) },
  OpenedScopeMenu: { menu: Schema.Literals(["project", "environment", "checkout"]) },
  ClosedScopeMenu: {},
  UpdatedScopeQuery: { query: Schema.String },
  PickedScopeProject: { project: Schema.NullOr(Schema.String) },
  PickedScopeCheckout: { checkout: Schema.NullOr(Schema.String) },
  UpdatedSearch: { value: Schema.String },
  PressedKeyInSearch: { key: Schema.String },
  PressedClearSearch: {},
  PressedSearchShortcut: {},
  HoveredSearchResult: { index: Schema.Number },
  /** The pointer entered, or focus reached, a section's nav item. */
  IndicatedSection: { section: Schema.String },
  PickedSearchResult: { id: Schema.String },
  ReceivedClientSettings: { settings: ClientSettingsSchema },
  ReceivedServerSettings: { settings: ServerSettings },
  ReceivedThemeState: { theme: CoreThemeState },
  ReceivedMachineKind: { machine: EnvironmentMachineKind },
  ReceivedFavicons: { favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) },
  ReceivedAvailability: { availability: SettingsAvailabilityModel },
  ReceivedManagedTunnel: { active: Schema.Boolean },
  PressedRestoreDefaults: {},
  PressedCancelRestore: {},
  PressedConfirmRestore: {},
  SelectedSection: { section: Schema.String },
  SelectedTheme: { theme: Schema.Literals(["dark", "light"]) },
  SelectedPalette: { palette: ThemePaletteId },
  ToggledInAppNotifications: {},
  PressedBack: {},
  FailedAction: { message: Schema.String },
});
export type SettingsMessage = typeof SettingsMessage.Type;

const settingsEventFields = {
  SelectedSection: { section: Schema.String },
  SelectedTheme: { theme: Schema.Literals(["dark", "light"]) },
  SelectedPalette: { palette: ThemePaletteId },
  ToggledInAppNotifications: {},
  RequestedBack: {},
  SelectedEnvironment: { environmentId: Schema.NullOr(EnvironmentId) },
};

export const SettingsEvents = UiSchema.TaggedEnum(settingsEventFields);
export type SettingsEvents = typeof SettingsEvents.Type;

/** What the content tells its dialog: the settings events, and a press of the back button. */
const SettingsContentEvents = UiSchema.TaggedEnum({ ...settingsEventFields, RequestedClose: {} });
type SettingsContentEvents = typeof SettingsContentEvents.Type;

// Clerk's surfaces load with T3 Connect only; the footer is its own chunk.
const T3ConnectSidebarFooter = Component.lazy("T3ConnectSidebarFooter", () =>
  import("./settings/T3ConnectSidebarFooter.ts").then((module) => module.T3ConnectSidebarFooter),
);

class RestoreDeviceDefaults extends Command.Service<RestoreDeviceDefaults>()(
  "t3/settingsCore/RestoreDeviceDefaults",
  { args: {}, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return () => {
        const patches = deviceDefaultsPatches();
        return Effect.all(
          [
            api.updateThemeState(patches.theme),
            api.updateClientSettings(patches.client),
            api.updateServerSettings(patches.server).pipe(Effect.ignore),
          ],
          { discard: true },
        ).pipe(Effect.as(Component.noop));
      };
    }),
  );
}

/** Brings the row a search result names into view once its page has rendered it. */
const ScrollToSettingsTarget = Mount.makeStream(
  "ScrollToSettingsTarget",
  { args: { targetId: Schema.String, request: Schema.Number } },
  (node: HTMLElement, _args, changes) =>
    changes.pipe(
      Stream.filter(({ targetId }) => targetId.length > 0),
      Stream.mapEffect(({ targetId }) =>
        Effect.callback<void>((resume) => {
          const reveal = () => {
            const target = node.querySelector<HTMLElement>(`[id="${CSS.escape(targetId)}"]`);
            if (!target) return false;
            target.scrollIntoView({ block: "center" });
            target.animate(
              [{ backgroundColor: "var(--t3-accent-surface)" }, { backgroundColor: "transparent" }],
              { duration: 1200 },
            );
            return true;
          };
          if (reveal()) return resume(Effect.void);
          const observer = new MutationObserver(() => {
            if (!reveal()) return;
            observer.disconnect();
            resume(Effect.void);
          });
          observer.observe(node, { childList: true, subtree: true });
          return Effect.sync(() => observer.disconnect());
        }).pipe(
          // The page's rows render once its settings arrive; stop waiting after a few seconds.
          Effect.timeoutOption("3 seconds"),
        ),
      ),
      Stream.drain,
      Stream.map(() => Component.noop),
    ),
);

/** Focuses the search field when `/` or the find shortcut asks for it. */
const FocusSettingsSearch = Mount.makeStream(
  "FocusSettingsSearch",
  { args: { request: Schema.Number } },
  (node: HTMLInputElement, _args, changes) =>
    changes.pipe(
      Stream.drop(1),
      Stream.mapEffect(() =>
        Effect.sync(() => {
          node.focus();
          node.select();
        }),
      ),
      Stream.drain,
      Stream.map(() => Component.noop),
    ),
);

/** The page a route section shows; renamed sections show their new page, as apps/web redirects. */
function resolveActiveSection(section: string): string {
  const renamed = RENAMED_SETTINGS_SECTIONS[section];
  if (renamed !== undefined) return renamed;
  return section in SETTINGS_BREADCRUMB_LABELS || section in REGISTERED_SETTINGS_SECTION_LABELS
    ? section
    : "general";
}

function sectionLabel(
  section: string,
  m: MFunctionType,
  labels = SETTINGS_BREADCRUMB_LABELS,
): string {
  return m(
    labels[section] ??
      REGISTERED_SETTINGS_SECTION_LABELS[section] ??
      SETTINGS_SECTION_LABELS.general!,
  );
}

function coreFormEventMessage(event: CoreFormEvents): SettingsMessage {
  switch (event._tag) {
    case "SelectedTheme":
      return SettingsMessage.SelectedTheme({ theme: event.theme });
    case "SelectedPalette":
      return SettingsMessage.SelectedPalette({ palette: event.palette });
    case "ToggledInAppNotifications":
      return SettingsMessage.ToggledInAppNotifications();
    case "SelectedSection":
      return SettingsMessage.SelectedSection({ section: event.section });
  }
}

const SettingsDef = Html.component({
  name: "SettingsContent",
  props: SettingsProps,
  model: SettingsModel,
  message: SettingsMessage,
  events: SettingsContentEvents,
  // Optional so a page renders English when mounted without App, as in its tests.
  reads: { i18n: { owner: I18n, optional: true } },
});

/** Warms a section's reads; the section reads through this content's services. */
const prefetchSection = (props: SettingsProps, section: string) => {
  const target = { ...props, section: resolveSettingsSection(section) };
  return PrefetchSettingsSection.make({
    section: target.section,
    environmentId: scopedEnvironmentOf(target),
  });
};

const jumpToSearchResult = (picked: CoreSettingsSearchEntry) =>
  SettingsDef.update(($) => {
    const step = $.evolve({
      search: "",
      searchResultIndex: 0,
      scrollTarget: picked.targetId ?? picked.id,
      scrollRequest: (request) => request + 1,
    });
    return resolveActiveSection($.props.section) === picked.to
      ? step
      : step.emit(SettingsEvents.SelectedSection({ section: picked.to }));
  });

const SettingsViewBase = SettingsDef.make({
  init: ($) => {
    const step = $.set({
      scopeMenu: null,
      scopeQuery: "",
      checkoutScope: null,
      availability: NO_ENVIRONMENT_AVAILABILITY,
      search: "",
      searchResultIndex: 0,
      searchFocusRequest: 0,
      scrollTarget: "",
      scrollRequest: 0,
      clientSettings: $.props.initialSettings?.client ?? null,
      serverSettings: null,
      themeState: $.props.initialSettings?.theme ?? null,
      machine: null,
      favicons: {},
      restoreConfirmOpen: false,
      statusMessage: null,
      error: null,
    });
    const renamed = RENAMED_SETTINGS_SECTIONS[$.props.section];
    return renamed === undefined
      ? step
      : step.run(
          Router.replace(
            AppRoute,
            AppRoute.SettingsSection({
              params: { section: renamed },
              search: { project: $.props.projectScope ?? undefined },
            }),
          ).pipe(Command.asNoop),
        );
  },
  update: {
    SelectedEnvironment: ($, { environmentId }) =>
      $.evolve({ scopeMenu: null }).emit(SettingsEvents.SelectedEnvironment({ environmentId })),
    OpenedScopeMenu: ($, { menu }) => $.evolve({ scopeMenu: menu, scopeQuery: "" }),
    ClosedScopeMenu: ($) => $.evolve({ scopeMenu: null, scopeQuery: "" }),
    UpdatedScopeQuery: ($, { query }) => $.evolve({ scopeQuery: query }),
    PickedScopeCheckout: ($, { checkout }) =>
      $.evolve({ scopeMenu: null, scopeQuery: "", checkoutScope: checkout }),
    // The route's `?project=` holds the scope, as apps/web's does.
    PickedScopeProject: ($, { project }) =>
      $.evolve({ scopeMenu: null, scopeQuery: "", checkoutScope: null }).run(
        Router.patchSearch(
          AppRoute,
          AppRoute.SettingsSection({
            params: { section: $.props.section },
            search: { project: $.props.projectScope ?? undefined },
          }),
          { project: project ?? undefined },
        ).pipe(Command.asNoop),
      ),
    UpdatedSearch: ($, { value }) => $.evolve({ search: value, searchResultIndex: 0 }),
    PressedKeyInSearch: ($, { key }) => {
      const results = searchSettings(
        $.model.search,
        availableSettingsSearchItems($.model.availability),
        messagesFor($.reads.i18n?.locale),
      );
      if (key === "Escape") return $.evolve({ search: "", searchResultIndex: 0 });
      if (results.length === 0) return $;
      const index = Math.min($.model.searchResultIndex, results.length - 1);
      if (key === "ArrowDown" || key === "ArrowUp") {
        const next = (index + (key === "ArrowDown" ? 1 : results.length - 1)) % results.length;
        return $.evolve({ searchResultIndex: next }).run(
          prefetchSection($.props, results[next]!.to),
        );
      }
      const picked = results[index];
      return key === "Enter" && picked ? $.combine(jumpToSearchResult(picked)) : $;
    },
    PressedClearSearch: ($) =>
      $.evolve({
        search: "",
        searchResultIndex: 0,
        searchFocusRequest: (request) => request + 1,
      }),
    PressedSearchShortcut: ($) => $.evolve({ searchFocusRequest: (request) => request + 1 }),
    HoveredSearchResult: ($, { index }) => {
      const result = searchSettings(
        $.model.search,
        availableSettingsSearchItems($.model.availability),
        messagesFor($.reads.i18n?.locale),
      )[index];
      const step = $.evolve({ searchResultIndex: index });
      return result ? step.run(prefetchSection($.props, result.to)) : step;
    },
    IndicatedSection: ($, { section }) => $.run(prefetchSection($.props, section)),
    PickedSearchResult: ($, { id }) => {
      const picked = searchSettings(
        $.model.search,
        availableSettingsSearchItems($.model.availability),
        messagesFor($.reads.i18n?.locale),
      ).find((item) => item.id === id);
      return picked ? $.combine(jumpToSearchResult(picked)) : $;
    },
    ReceivedClientSettings: ($, { settings }) => $.evolve({ clientSettings: settings }),
    ReceivedServerSettings: ($, { settings }) => $.evolve({ serverSettings: settings }),
    ReceivedThemeState: ($, { theme }) => $.evolve({ themeState: theme }),
    ReceivedMachineKind: ($, { machine }) => $.evolve({ machine }),
    ReceivedFavicons: ($, { favicons }) => $.evolve({ favicons }),
    PressedRestoreDefaults: ($) => $.evolve({ restoreConfirmOpen: true }),
    PressedCancelRestore: ($) => $.evolve({ restoreConfirmOpen: false }),
    PressedConfirmRestore: ($) =>
      $.evolve({
        restoreConfirmOpen: false,
        statusMessage: msg("Device defaults restored."),
      }).run(RestoreDeviceDefaults.make({})),
    SelectedSection: ($, { section }) =>
      section === WELCOME_SECTION
        ? $.run(Router.push(AppRoute, AppRoute.Welcome()).pipe(Command.asNoop))
        : $.evolve({ restoreConfirmOpen: false, statusMessage: null, error: null }).emit(
            SettingsEvents.SelectedSection({ section }),
          ),
    ReceivedAvailability: ($, { availability }) =>
      $.evolve({
        availability: {
          ...availability,
          cloud: hasCloudPublicConfig(),
          managedTunnel: $.model.availability.managedTunnel ?? false,
        },
      }),
    ReceivedManagedTunnel: ($, { active }) =>
      $.evolve({ availability: (current) => ({ ...current, managedTunnel: active }) }),
    SelectedTheme: ($, { theme }) => $.emit(SettingsEvents.SelectedTheme({ theme })),
    SelectedPalette: ($, { palette }) => $.emit(SettingsEvents.SelectedPalette({ palette })),
    ToggledInAppNotifications: ($) => $.emit(SettingsEvents.ToggledInAppNotifications()),
    PressedBack: ($) => $.emit(SettingsContentEvents.RequestedClose()),
    FailedAction: ($, { message }) => $.evolve({ error: message }),
  },
  subscriptions: ($) => [
    // The scope sentence's project icons; device-only pages draw no sentence.
    ...(DEVICE_ONLY_SECTIONS.has(resolveActiveSection($.props.section))
      ? []
      : (() => {
          // Keyed by `projectKey`, as the scope sentence looks icons up. Like apps/web, only the
          // open project menu and the chosen project's trigger draw icons, so only they ask.
          const scope = $.props.projectScope ?? null;
          const shown =
            $.model.scopeMenu === "project"
              ? $.props.projects
              : scope === null
                ? []
                : $.props.projects.filter((project) => scopeProjectKey(project) === scope);
          const targets = shown.map((project) => ({
            id: projectKey(projectRefOf(project)),
            environmentId: project.environmentId,
            cwd: project.workspaceRoot,
            faviconPath: project.faviconPath ?? null,
          }));
          return targets.length === 0
            ? []
            : [
                Subscription.make("project-favicons", faviconTargetsKey(targets), () =>
                  Stream.unwrap(
                    Effect.map(ProjectFavicons.ProjectFavicons, (favicons) =>
                      favicons.stream(targets),
                    ),
                  ).pipe(Stream.map((favicons) => SettingsMessage.ReceivedFavicons({ favicons }))),
                ),
              ];
        })()),
    Subscription.make(
      "client-settings",
      Stream.unwrap(
        Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
          api.clientSettings.pipe(
            Stream.map((settings) => SettingsMessage.ReceivedClientSettings({ settings })),
          ),
        ),
      ),
    ),
    Subscription.make(
      "machine-kind",
      Stream.unwrap(
        Effect.map(ServerConfig.ServerConfig, (server) =>
          server.config.pipe(
            Stream.map(resolveEnvironmentMachineKind),
            Stream.changes,
            Stream.map((machine) => SettingsMessage.ReceivedMachineKind({ machine })),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
    Subscription.make(
      "theme-state",
      Stream.unwrap(
        Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
          api.themeState.pipe(Stream.map((theme) => SettingsMessage.ReceivedThemeState({ theme }))),
        ),
      ),
    ),
    Subscription.make(
      "server-settings",
      Stream.unwrap(
        Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
          api.serverState.pipe(
            Stream.map((state) => state.settings),
            Stream.changes,
            Stream.map((settings) => SettingsMessage.ReceivedServerSettings({ settings })),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
    Subscription.make(
      "server-availability",
      Stream.unwrap(
        Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
          api.serverState.pipe(
            Stream.map((state) =>
              SettingsMessage.ReceivedAvailability({
                availability: {
                  hasEnvironment: true,
                  agentFeedback: state.agentFeedback,
                  fastWorktreeCheckout: state.fastWorktreeCheckout,
                  textGenerators: state.textGenerators,
                  secretProviders: state.secretProviders,
                },
              }),
            ),
            Stream.catch(() =>
              Stream.succeed(
                SettingsMessage.ReceivedAvailability({
                  availability: NO_ENVIRONMENT_AVAILABILITY,
                }),
              ),
            ),
          ),
        ),
      ),
    ),
    // T3 Connect rows that need the primary's tunnel; older servers imply it from `linked`.
    hasCloudPublicConfig()
      ? Subscription.make(
          "managed-tunnel",
          Stream.unwrap(
            Effect.map(
              Effect.all([Environments.Environments, T3Connect.T3Connect]),
              ([environments, connect]) =>
                Stream.fromEffect(
                  Effect.flatMap(environments.primaryId, (id) => connect.linkState(id)),
                ).pipe(
                  Stream.map((state) =>
                    SettingsMessage.ReceivedManagedTunnel({
                      active:
                        state !== null &&
                        state.linkRevoked !== true &&
                        (state.managedTunnelActive ?? state.linked),
                    }),
                  ),
                  Stream.catch(() => Stream.empty),
                ),
            ),
          ),
        )
      : null,
    // "/" and Cmd/Ctrl+F jump to the settings search, as SettingsSidebarNav does, but not from
    // behind an open dialog or menu, such as an archived thread's context menu.
    HtmlSubscription.onDocument(
      "keydown",
      ({ key, meta, ctrl, alt, shift, editable, defaultPrevented, modal }) => {
        if (defaultPrevented || modal) return undefined;
        const find = key.toLowerCase() === "f" && (meta || ctrl) && !alt && !shift;
        const slash = key === "/" && !meta && !ctrl && !alt && !editable;
        return find || slash ? SettingsMessage.PressedSearchShortcut() : undefined;
      },
      { preventDefault: true },
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n?.locale);
    const activeSection = resolveActiveSection(h.props.section);
    const navSection =
      SETTINGS_DETAIL_PAGE_PARENTS[activeSection] ??
      RENAMED_SETTINGS_SECTIONS[activeSection] ??
      activeSection;
    const summary = h.props.serverSummary;
    const activeSectionLabel = sectionLabel(activeSection, m);
    const showScope = !DEVICE_ONLY_SECTIONS.has(activeSection);
    const query = model.search.trim();
    const results =
      query.length > 0
        ? searchSettings(query, availableSettingsSearchItems(model.availability), m)
        : [];
    const resultIndex = Math.min(model.searchResultIndex, Math.max(results.length - 1, 0));
    const changedDefaults = changedDeviceSettingLabels({
      client: model.clientSettings,
      server: model.serverSettings,
      theme: model.themeState,
    });
    const formProps: CoreFormProps = {
      ...(h.props.initialSettings ? { initialSettings: h.props.initialSettings } : {}),
      serverSummary: summary,
      projects: h.props.projects,
      environmentId: scopedEnvironmentOf(h.props),
      projectScope: h.props.projectScope ?? null,
      checkoutScope: model.checkoutScope,
      machine: model.machine,
      theme: h.props.theme,
      palette: h.props.palette,
      inAppNotifications: h.props.inAppNotifications,
    };
    const coreSection = (() => {
      switch (activeSection) {
        case "general":
          return GeneralSettings(h, { props: formProps, onEmit: coreFormEventMessage });
        case "appearance":
          return AppearanceSettings(h, { props: formProps, onEmit: coreFormEventMessage });
        case "chat":
          return ChatSettings(h, { props: formProps, onEmit: coreFormEventMessage });
        case "diffs":
          return DiffsSettings(h, { props: formProps, onEmit: coreFormEventMessage });
        case "voice":
          return VoiceSettings(h, { props: formProps, onEmit: coreFormEventMessage });
        case "labs":
          return LabsSettings(h, { props: formProps, onEmit: coreFormEventMessage });
        case "about":
          return AboutSettings(h, { props: formProps, onEmit: coreFormEventMessage });
        case "keybindings":
          return KeybindingsSettings(h, {});
        case "open-source-licenses":
          return OpenSourceLicensesSettings(h, {
            props: {
              serverSummary: summary,
              projects: h.props.projects,
              environmentId: scopedEnvironmentOf(h.props),
            },
          });
        default:
          return null;
      }
    })();

    const body = h.div.class("relative flex min-h-0 flex-1").children(
      // Section rail and search, as apps/web's SettingsSidebarNav draws them.
      h.nav
        .attr("aria-label", m(msg("Settings sections")))
        .class(
          "flex w-60 shrink-0 flex-col border-r border-border bg-sidebar text-sidebar-foreground max-md:w-14",
          query.length > 0
            ? "max-md:absolute max-md:inset-y-0 max-md:start-0 max-md:z-10 max-md:w-full"
            : "",
        )
        .children(
          // apps/web's SidebarContent: a scroller whose rows fade out at its bottom edge, above
          // the (empty here) sidebar footer.
          h.div
            .class(
              "flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden p-2 [scrollbar-width:none] [mask-image:linear-gradient(to_bottom,black_calc(100%-0.75rem),transparent)]",
            )
            .children(
              h.div
                .class(
                  "flex h-8 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover",
                )
                .children(
                  Icons.search(h, 15),
                  h.input
                    .attr("type", "text")
                    .attr("placeholder", m(msg("Search")))
                    .attr("aria-label", m(msg("Search settings")))
                    .attr("role", "combobox")
                    .attr("aria-autocomplete", "list")
                    .attr("aria-expanded", results.length > 0 ? "true" : "false")
                    .attr(
                      "aria-controls",
                      results.length > 0 ? "settings-search-results" : undefined,
                    )
                    .attr(
                      "aria-activedescendant",
                      results[resultIndex]
                        ? `settings-search-result-${results[resultIndex].id}`
                        : undefined,
                    )
                    .class(
                      "min-w-0 flex-1 bg-transparent text-sm text-sidebar-foreground outline-none placeholder:text-sidebar-muted-foreground",
                    )
                    .onMount(FocusSettingsSearch({ request: model.searchFocusRequest }))
                    .value(model.search)
                    .on("input", ({ value }) => SettingsMessage.UpdatedSearch({ value }))
                    .on(
                      "keydown",
                      ({ key, composing }) =>
                        !composing &&
                        (key === "ArrowDown" ||
                          key === "ArrowUp" ||
                          key === "Enter" ||
                          (key === "Escape" && model.search.length > 0))
                          ? SettingsMessage.PressedKeyInSearch({ key })
                          : undefined,
                      { preventDefault: true },
                    ),
                  query.length > 0
                    ? Button(h, {
                        variant: "ghost-muted",
                        size: "icon-micro",
                        onPress: SettingsMessage.PressedClearSearch(),
                      })
                        .attr("aria-label", m(msg("Clear settings search")))
                        .children(Icons.x(h, 11))
                    : Kbd(h).class("max-md:hidden").children("/"),
                ),
              query.length > 0 && results.length === 0
                ? h.p
                    .attr("role", "status")
                    .class("px-2 py-6 text-center text-xs text-sidebar-muted-foreground")
                    .children(m(msg("No settings found")))
                : null,
              query.length > 0
                ? h.ul
                    .attr("id", results.length > 0 ? "settings-search-results" : undefined)
                    .attr("role", results.length > 0 ? "listbox" : undefined)
                    .attr(
                      "aria-label",
                      results.length > 0 ? m(msg("Settings search results")) : undefined,
                    )
                    .class("flex flex-col gap-0.5")
                    .children(
                      results.map((item, index) =>
                        h.li
                          .key(item.id)
                          .attr("role", "presentation")
                          .children(
                            PlainButton(h, {
                              onPress: SettingsMessage.PickedSearchResult({ id: item.id }),
                            })
                              .attr("id", `settings-search-result-${item.id}`)
                              .attr("role", "option")
                              .attr("aria-selected", index === resultIndex ? "true" : "false")
                              .attr("tabindex", "-1")
                              .class(
                                "flex min-h-10 w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none transition",
                                index === resultIndex
                                  ? "bg-sidebar-row-selected"
                                  : "hover:bg-sidebar-row-hover",
                              )
                              .on("pointerenter", SettingsMessage.HoveredSearchResult({ index }))
                              .children(
                                h.span
                                  .class("mt-0.5 text-sidebar-muted-foreground")
                                  .children(SettingsSectionIcon(h, item.to, 16)),
                                h.span
                                  .class("min-w-0 flex-1")
                                  .children(
                                    h.span
                                      .class(
                                        "block truncate text-sm font-medium text-sidebar-foreground",
                                      )
                                      .children(m(item.title)),
                                    h.span
                                      .class(
                                        "block truncate text-[11px] text-sidebar-muted-foreground/75",
                                      )
                                      .children(sectionLabel(item.to, m)),
                                  ),
                              ),
                          ),
                      ),
                    )
                : h.div.class("flex flex-col gap-4").children(
                    settingsNavGroups(model.availability).map((group, groupIndex) =>
                      h.div
                        .key(group.heading)
                        .class("flex flex-col gap-1")
                        .children(
                          h.h3
                            .attr("id", `settings-nav-group-${groupIndex}`)
                            .class(
                              "px-2 text-xs font-medium text-sidebar-muted-foreground/80",
                              group.headingHidden ? "sr-only" : "max-md:sr-only",
                            )
                            .children(m(group.heading)),
                          h.div
                            .attr("role", "group")
                            .attr("aria-labelledby", `settings-nav-group-${groupIndex}`)
                            .class("flex flex-col gap-1")
                            .children(
                              group.sections.map((section) => {
                                const isActive = navSection === section;
                                const label = sectionLabel(section, m, SETTINGS_NAV_LABELS);
                                const indicated = SettingsMessage.IndicatedSection({ section });
                                return PlainButton(h, {
                                  onPress: SettingsMessage.SelectedSection({ section }),
                                })
                                  .key(section)
                                  .on("pointerenter", indicated)
                                  .on("focus", indicated)
                                  .attr("aria-current", isActive ? "page" : undefined)
                                  .attr("data-settings-section", section)
                                  .attr("title", label)
                                  .class(
                                    "group/nav-item flex h-8 w-full items-center gap-2 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] text-left text-sm font-medium transition",
                                    isActive
                                      ? "bg-sidebar-row-selected text-sidebar-foreground"
                                      : "text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                                  )
                                  .children(
                                    h.span
                                      .class(
                                        "flex shrink-0",
                                        isActive
                                          ? "text-sidebar-foreground"
                                          : "text-(--sidebar-icon-color) group-hover/nav-item:text-sidebar-foreground",
                                      )
                                      .children(SettingsSectionIcon(h, section, 16)),
                                    h.span.class("truncate max-md:sr-only").children(label),
                                  );
                              }),
                            ),
                        ),
                    ),
                  ),
            ),
          hasCloudPublicConfig()
            ? T3ConnectSidebarFooter(h, {
                props: { initialAuth: h.props.initialCloudAuth ?? null },
              })
            : h.div.attr("aria-hidden", "true").class("h-3 shrink-0 max-md:hidden"),
        ),

      h.div.class("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background").children(
        h.header
          .class("flex h-12 shrink-0 items-center gap-3 border-b border-border ps-5 pe-2")
          .children(
            Breadcrumb.Root(h, {
              label: m(msg("Settings breadcrumb")),
              children: [
                Breadcrumb.Item(h).children(m(msg("Settings"))),
                Breadcrumb.Separator(h),
                Breadcrumb.Item(h, { current: true })
                  .class("truncate")
                  .children(h.h1.class("truncate").children(activeSectionLabel)),
              ],
            }),
            h.div.class("ms-auto flex shrink-0 items-center gap-1").children(
              activeSection === "general"
                ? Button(h, {
                    variant: "ghost",
                    size: "xs",
                    disabled: changedDefaults.length === 0,
                    onPress: SettingsMessage.PressedRestoreDefaults(),
                  }).children(
                    Icons.rotateCcw(h, 14),
                    h.span.class("max-sm:sr-only").children(m(msg("Restore device defaults"))),
                  )
                : null,
              Button(h, {
                variant: "ghost-muted",
                size: "icon-sm",
                onPress: SettingsMessage.PressedBack(),
              })
                .attr("aria-label", m(msg("Close settings")))
                .children(Icons.x(h, 15)),
            ),
          ),

        h.div
          .class(
            "topbar-scroll-fade min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]",
          )
          .onMount(
            ScrollToSettingsTarget({
              targetId: model.scrollTarget,
              request: model.scrollRequest,
            }),
          )
          .children(
            h.div
              .class("flex w-full flex-col")
              .onMount(ScrollToSettingsTarget(h.props.jump ?? { targetId: "", request: 0 }))
              .children(
                showScope || model.error || model.statusMessage
                  ? Settings.Page(h, { width: settingsSectionWidth(activeSection) })
                      .class(
                        settingsScopeSpacing(
                          activeSection,
                          (h.props.projectScope ?? null) !== null,
                        ),
                      )
                      .children(
                        !showScope
                          ? null
                          : CoreScopeSentence(h, m, {
                              projects: h.props.projects,
                              project: h.props.projectScope ?? null,
                              checkout: model.checkoutScope,
                              favicons: model.favicons,
                              // Only the primary's server config reaches this page; others read as servers.
                              environments: (h.props.environments ?? []).map((env) => ({
                                ...env,
                                machine: (env.primary ? model.machine : null) ?? "server",
                                address:
                                  env.address ??
                                  (env.primary ? globalThis.location?.host : undefined) ??
                                  env.environmentId,
                              })),
                              primaryEnvironmentId:
                                (h.props.environments ?? []).find((env) => env.primary)
                                  ?.environmentId ??
                                h.props.serverSummary?.environmentId ??
                                null,
                              environment: scopedEnvironmentOf(h.props),
                              singleEnvironment: SINGLE_ENVIRONMENT_SECTIONS.has(activeSection),
                              openMenu: model.scopeMenu,
                              query: model.scopeQuery,
                              onOpen: (menu) => SettingsMessage.OpenedScopeMenu({ menu }),
                              onClose: () => SettingsMessage.ClosedScopeMenu(),
                              onQuery: (query) => SettingsMessage.UpdatedScopeQuery({ query }),
                              onPickCheckout: (checkout) =>
                                SettingsMessage.PickedScopeCheckout({ checkout }),
                              onPickProject: (project) =>
                                SettingsMessage.PickedScopeProject({ project }),
                              onPickEnvironment: (environmentId) =>
                                SettingsMessage.SelectedEnvironment({ environmentId }),
                            }),
                        model.error
                          ? Alert(h, { variant: "error" }).children(resolveCopy(m, model.error))
                          : null,
                        model.statusMessage
                          ? Alert(h, { variant: "success" }).children(
                              resolveCopy(m, model.statusMessage),
                            )
                          : null,
                      )
                  : null,
                coreSection,
                model.restoreConfirmOpen
                  ? Dialog.AlertRoot(h, {
                      key: "restore-defaults",
                      props: { open: true },
                      onEmit: Dialog.events(h, {
                        onClose: () => SettingsMessage.PressedCancelRestore(),
                      }),
                      view: (dialog) =>
                        // apps/web asks through its shared confirm dialog: no close button, "Confirm".
                        Dialog.AlertContent(h, dialog, {
                          children: [
                            Dialog.Header(h).children(
                              Dialog.Title(h, dialog).children(m(msg("Restore default settings?"))),
                              Dialog.Description(h, dialog).children(
                                m(
                                  msg("This will reset: {settings}.", {
                                    settings: changedDefaults.map((label) => m(label)).join(", "),
                                  }),
                                ),
                              ),
                            ),
                            Dialog.Footer(h).children(
                              Button(h, {
                                variant: "outline",
                                onPress: SettingsMessage.PressedCancelRestore(),
                              }).children(m(msg("Cancel"))),
                              Button(h, {
                                variant: "destructive",
                                onPress: SettingsMessage.PressedConfirmRestore(),
                              }).children(m(msg("Confirm"))),
                            ),
                          ],
                        }),
                    })
                  : null,

                coreSection === null
                  ? renderRegisteredSettingsSection(h, activeSection, {
                      serverSummary: summary,
                      projects: h.props.projects,
                      projectScope: h.props.projectScope ?? null,
                      checkoutScope: model.checkoutScope,
                      searchTarget: model.scrollTarget,
                      machine: model.machine,
                      environmentId: scopedEnvironmentOf(h.props),
                    })
                  : null,
              ),
          ),
      ),
    );
    return body;
  },
}).pipe(
  Component.provide([
    RestoreDeviceDefaults.layer,
    PrefetchSettingsSection.layer,
    ...ProvidersSettingsLayers,
  ]),
);

/**
 * The server's settings pages read and write the chosen environment. Sections that act on one
 * environment and those that span all of them have different scopes, so only this content
 * remounts when moving between them; the dialog around it stays.
 */
const SettingsContent = Component.provide(SettingsViewBase, {
  key: scopeKeyOf,
  layer: scopeLayer,
});

const SettingsDialogMessage = UiSchema.TaggedEnum({
  RequestedCloseDialog: {},
  SettledClosedDialog: {},
  ReportedContentEvent: { event: SettingsEvents },
  ReceivedSettingsSnapshot: { settings: SettingsSnapshot },
  ReceivedCloudAuth: { auth: CloudAuth.CloudAuthState },
});
type SettingsDialogMessage = typeof SettingsDialogMessage.Type;

const contentMessage = (event: SettingsContentEvents): SettingsDialogMessage =>
  event._tag === "RequestedClose"
    ? SettingsDialogMessage.RequestedCloseDialog()
    : SettingsDialogMessage.ReportedContentEvent({ event });

// apps/web's AppRouteModal: a full-window dialog that a backdrop press, Escape or the close
// button dismisses, closing with the popup's fade before the route changes.
export const SettingsView = Html.component({
  name: "SettingsView",
  props: SettingsProps,
  model: Schema.Struct({
    /** The dialog plays its exit before App leaves the route. */
    closing: Schema.Boolean,
    /** Read here, where navigation never remounts, so each section starts with them. */
    settings: SettingsSnapshot,
    cloudAuth: Schema.NullOr(CloudAuth.CloudAuthState),
  }),
  message: SettingsDialogMessage,
  events: SettingsEvents,
  reads: { i18n: { owner: I18n, optional: true } },
}).make({
  init: () => ({ closing: false, settings: EMPTY_SETTINGS_SNAPSHOT, cloudAuth: null }),
  update: {
    ReceivedSettingsSnapshot: ($, { settings }) => $.evolve({ settings }),
    ReceivedCloudAuth: ($, { auth }) => $.evolve({ cloudAuth: auth }),
    RequestedCloseDialog: ($) => $.evolve({ closing: true }),
    SettledClosedDialog: ($) => $.emit(SettingsEvents.RequestedBack()),
    ReportedContentEvent: ($, { event }) => $.emit(event),
  },
  subscriptions: () => [
    Subscription.make(
      "settings-snapshot",
      Stream.unwrap(
        Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
          Stream.zipLatestAll(
            api.clientSettings,
            api.devicePreferences,
            api.themeState,
            api.systemDark,
          ).pipe(
            Stream.map(([client, device, theme, systemDark]) =>
              SettingsDialogMessage.ReceivedSettingsSnapshot({
                settings: { client, device, theme, systemDark },
              }),
            ),
          ),
        ),
      ),
    ),
    hasCloudPublicConfig()
      ? cloudAuthSubscription("settings-cloud-auth", (auth) =>
          SettingsDialogMessage.ReceivedCloudAuth({ auth }),
        )
      : null,
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n?.locale);
    return Dialog.Root(h, {
      key: "settings",
      props: { open: !model.closing },
      onEmit: (event) =>
        event._tag === "RequestedClose"
          ? SettingsDialogMessage.RequestedCloseDialog()
          : event._tag === "Settled" && !event.open
            ? SettingsDialogMessage.SettledClosedDialog()
            : undefined,
      view: (dialog) =>
        h.div.class("contents").children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.attr("data-slot", "dialog-backdrop").class(DIALOG_BACKDROP)) ??
              null,
            dialog
              .viewport(
                h.div
                  .attr("data-slot", "dialog-viewport")
                  .class(
                    "fixed inset-0 z-50 flex items-center justify-center [--app-modal-sm-top:1.5rem] sm:p-6 sm:pt-(--app-modal-sm-top) lg:p-10",
                  ),
              )
              .children(
                // apps/web focuses the popup, not the search, so `/` reaches its shortcut.
                dialog
                  .initialFocus(
                    dialog.popup(
                      h.div
                        .attr("data-slot", "dialog-popup")
                        .attr("data-app-modal", "")
                        .attr("aria-label", m(msg("Settings")))
                        .class(
                          "relative flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground outline-none transition-[opacity,scale] duration-150 ease-out data-ending-style:scale-[0.985] data-ending-style:opacity-0 data-starting-style:scale-[0.985] data-starting-style:opacity-0 sm:max-h-[60rem] sm:max-w-[80rem] sm:rounded-2xl sm:border sm:border-border sm:shadow-2xl/40",
                        ),
                    ),
                  )
                  .children(
                    SettingsContent(h, {
                      props: {
                        ...h.props,
                        initialSettings: model.settings,
                        ...(model.cloudAuth ? { initialCloudAuth: model.cloudAuth } : {}),
                      },
                      onEmit: contentMessage,
                    }),
                  ),
              ),
          ) ?? null,
        ),
    });
  },
});
