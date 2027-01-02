import { mcpStartupFailureRows } from "./settings/toolsSettingsLogic.ts";
import { CircleAlert } from "lucide";
import { msg, part as gtPart, plural } from "gt-i18n";
import { workspaceAreaAttrs } from "./app/workspaceFocus.ts";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { ServerSettings } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { appModalTitlebarInsets } from "../lib/nativeTitlebar.ts";
import * as Stream from "effect/Stream";

import type { M } from "gt-i18n";

import { hasCloudPublicConfig } from "../cloud/publicConfig.ts";
import { DesktopWindow, isElectron } from "../lib/desktop.ts";
import * as DesktopHost from "../services/DesktopHost.ts";
import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { ThemePaletteId } from "../lib/theme.ts";
import { ProjectItem, projectRefOf, ServerSummary } from "../model.ts";
import { AppRoute } from "../routes.ts";
import { renderSettingsSection } from "./settings/registry.ts";
import {
  REGISTERED_SETTINGS_SECTION_LABELS,
  WELCOME_SECTION,
  settingsScopeSpacing,
  settingsSectionWidth,
} from "./settings/sections.ts";
import { LiveClientSettings } from "../queries/LiveClientSettings.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { LiveShells } from "../queries/LiveShells.ts";
import { LiveTheme } from "../queries/LiveTheme.ts";
import { LiveDevicePreferences } from "../queries/LiveDevicePreferences.ts";
import { GetManagedTunnel } from "../queries/settings/GetManagedTunnel.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import { Icons } from "./Icons.ts";
import {
  resolveCopy,
  type CoreFormEvents,
  type CoreFormProps,
} from "./settings/CoreSettingsForm.ts";
import { SettingsSectionIcon } from "./settings/CoreSettingsIcons.ts";
import {
  changedDeviceSettingLabels,
  deviceDefaultsPatches,
} from "./settings/CoreSettingsRestore.ts";
import {
  SETTINGS_NAV_LABELS,
  availableSettingsSearchItems,
  type CoreSettingsSearchEntry,
  NO_ENVIRONMENT_AVAILABILITY,
  renamedSettingsSection,
  resolveSettingsSection,
  SETTINGS_BREADCRUMB_LABELS,
  SETTINGS_DETAIL_PAGE_PARENTS,
  SETTINGS_SECTION_LABELS,
  searchSettings,
  settingsNavGroups,
  isSettingsSearchScopeAvailable,
  settingsSearchShortcut,
  settingsSearchTargetScope,
} from "./settings/CoreSettingsSearch.ts";
import { PrefetchSettingsSection } from "./settings/PrefetchSettingsSection.ts";
import {
  Alert,
  Breadcrumb,
  Button,
  Dialog,
  Kbd,
  LucideIcon,
  PlainButton,
  Settings,
  Spinner,
  Toast,
} from "../ui/index.ts";
import { keybindingsOf, shortcutLabelForCommand } from "../lib/keybindings.ts";
import { FORCED_COLORS_SELECTED } from "../ui/internal.ts";
import {
  environmentPinFailedToast,
  SetEnvironmentPinned,
  setEnvironmentPinned,
} from "./settings/connections/environmentPin.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as SettingsDataAcrossEnvironments from "../services/SettingsDataAcrossEnvironments.ts";
import * as SettingsDataApi from "../services/SettingsDataApi.ts";
import { scopeProjectKey, type ScopeEnvironment } from "./settings/CoreScopeSentence.ts";
import { CoreScopeSentenceView } from "./settings/CoreScopeSentenceView.ts";
import {
  CoreScopeNotice,
  scopeEnvironmentIds,
  scopeKindOf,
  type ScopeNoticeTarget,
} from "./settings/CoreScopeNotice.ts";
import { AccessEnvironmentPicker } from "./settings/AccessEnvironmentPicker.ts";
import {
  AccessClientsSettings,
  ALL_CLIENTS_SECTION_ID,
  CREATE_LINK_TARGET,
} from "./settings/AccessClientsSettings.ts";
import {
  ACCESS_SETTINGS_SECTION_ID,
  AccessSettingsSection,
} from "./settings/AccessSettingsSection.ts";
import * as ProjectFavicons from "../services/ProjectFavicons.ts";
import { faviconTargetsKey } from "./settings/DataProjectFavicon.ts";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import { resolveAccessEnvironmentId } from "@t3tools/client-runtime/environment-access";
import { phoneAlertHoldTargets } from "@t3tools/client-runtime/phone-alert-hold";
import {
  hiddenSettingsVisible,
  isHiddenSettingsPhrase,
} from "@t3tools/client-runtime/hidden-settings";

export const SettingsProps = Schema.Struct({
  section: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  palette: ThemePaletteId,
  inAppNotifications: Schema.Boolean,
  /** A setting to bring into view, from the command palette's settings search. */
  jump: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        seq: Schema.Number,
        targetId: Schema.String,
        /** The checkout a scope notice picked along with the target. */
        checkout: Schema.optional(Schema.NullOr(Schema.String)),
        /** A scope notice's environment: only content showing it takes the jump. */
        environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
      }),
    ),
  ),
  serverSummary: Schema.NullOr(ServerSummary),
  projects: Schema.Array(ProjectItem),
  /** The environment the server's pages read and write; null is all of them. */
  scope: Schema.optional(Schema.NullOr(EnvironmentId)),
  /** The route names an environment that has since been removed. */
  scopeGone: Schema.optional(Schema.Boolean),
  /** The project in scope (its grouping key, the route's `?project=`); null is all projects. */
  projectScope: Schema.optional(Schema.NullOr(Schema.String)),
  /** The provider instance the route's `?instanceId=` opens on Providers. */
  instanceId: Schema.optional(Schema.NullOr(ProviderInstanceId)),
  /** The environments to pick from; the picker shows when there are several. */
  environments: Schema.optional(
    Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        label: Schema.String,
        primary: Schema.Boolean,
        /** This computer's own service, the default while Local is off. */
        host: Schema.optional(Schema.Boolean),
        /** Host the environment is reached at, to tell same-named machines apart. */
        address: Schema.optional(Schema.NullOr(Schema.String)),
        /** Pinned on this device: first in the scope picker, under a separator from the rest. */
        pinned: Schema.optional(Schema.Boolean),
        /** Saved but not connected: the scope picker lists it, and no page reads it. */
        offline: Schema.optional(Schema.Boolean),
        /** Not connected yet but on its way, so its pages say Loading, not Reconnect. */
        connecting: Schema.optional(Schema.Boolean),
        /** Its machine or OS icon, or the one its owner set, once its server config loads. */
        machine: Schema.optional(EnvironmentMachineKind),
        /** Switched off on this device: Sharing & access lists it only while it is chosen. */
        enabled: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
});
export type SettingsProps = typeof SettingsProps.Type;

// Pages that act on one environment, so they offer no "All environments" (apps/web's singleEnvironment).
// Sharing & access shows one machine at a time, as apps/web's "Showing access for".
const SINGLE_ENVIRONMENT_SECTIONS = new Set(["providers", "tools", "secrets", "access"]);

/** apps/web's useAccessEnvironment: the primary, the one in scope and every enabled one. */
const accessCandidatesOf = (props: SettingsProps) =>
  (props.environments ?? []).filter(
    (env) => env.primary || env.environmentId === props.scope || env.enabled !== false,
  );

/**
 * apps/web's AccessSettings: Sharing & access follows the settings filter, so a search or link
 * target opens the scope it is in. Every client is on all environments; the rest on one.
 */
const accessScopeFor = (
  props: SettingsProps,
  section: string,
  targetId: string,
): { readonly environmentId: EnvironmentId | null } | null => {
  if (section !== "access" || targetId === "" || accessCandidatesOf(props).length < 2) return null;
  const scope = props.scope ?? null;
  if (targetId === ALL_CLIENTS_SECTION_ID) return scope === null ? null : { environmentId: null };
  if (targetId === ACCESS_SETTINGS_SECTION_ID || targetId === "authorized-clients") return null;
  return scope === null ? { environmentId: primaryEnvironmentOf(props) } : null;
};

const followAccessTarget = <S extends { emit: (event: SettingsEvents) => S }>(
  step: S,
  props: SettingsProps,
  section: string,
  targetId: string,
) => {
  const scope = accessScopeFor(props, section, targetId);
  return scope === null ? step : step.emit(SettingsEvents.SelectedEnvironment(scope));
};

/** Where an all-environments target is when Sharing & access shows one environment. */
const ONE_ENVIRONMENT_TARGETS: Readonly<Record<string, string>> = {
  // Where the clients list was before it became the Clients table.
  "authorized-clients": ALL_CLIENTS_SECTION_ID,
  [CREATE_LINK_TARGET]: ALL_CLIENTS_SECTION_ID,
  [ACCESS_SETTINGS_SECTION_ID]: "connections-environment",
};

const PRIMARY_SCOPE = "\u0000primary";
type ScopeKey = "" | typeof PRIMARY_SCOPE | EnvironmentId;

/**
 * The services a page reads: all environments (""), the primary alone, or another one. With no
 * environment chosen, single-environment pages act on the primary through the parent's services,
 * which are the primary's, so moving to them keeps the content mounted.
 */
function scopeKeyOf(props: SettingsProps): ScopeKey {
  const chosen = connectedEnvironmentsOf(props).find((env) => env.environmentId === props.scope);
  if (chosen === undefined) return "";
  return chosen.primary ? PRIMARY_SCOPE : chosen.environmentId;
}

/** The environments pages can read: the scope also lists saved ones that are offline. */
const connectedEnvironmentsOf = (props: SettingsProps) =>
  (props.environments ?? []).filter((env) => env.offline !== true);

/**
 * apps/web's SettingsScopeBoundary: an offline environment in scope replaces the page with
 * "Reconnect", except on device pages and Projects.
 */
function offlineScopeOf(props: SettingsProps) {
  return (props.environments ?? []).find(
    (env) => env.environmentId === props.scope && env.offline === true,
  );
}

/** The scope as the route carries it, apps/web's `project` and `machine` search. */
const scopeSearchOf = (props: SettingsProps) => ({
  project: props.projectScope ?? undefined,
  machine: props.scope ?? undefined,
});

function primaryEnvironmentOf(props: SettingsProps): EnvironmentId | null {
  return (
    (props.environments ?? []).find((env) => env.primary)?.environmentId ??
    props.serverSummary?.environmentId ??
    null
  );
}

/** The one environment a page acts on, or null when it spans all of them. */
function scopedEnvironmentOf(props: SettingsProps): EnvironmentId | null {
  const key = scopeKeyOf(props);
  if (key === "" && !SINGLE_ENVIRONMENT_SECTIONS.has(props.section)) return null;
  if (key !== "" && key !== PRIMARY_SCOPE) return key;
  // With no primary (the hosted app), the first machine stands in for it, as the app root's
  // services do.
  const environments = connectedEnvironmentsOf(props);
  return (
    (environments.find((env) => env.primary) ?? standInEnvironment(environments))?.environmentId ??
    null
  );
}

// The app root's stand-in machine: this computer's service, else the first by name. Pinning
// reorders pickers, not this default.
const standInEnvironment = <
  E extends {
    readonly environmentId: string;
    readonly label: string;
    readonly host?: boolean | undefined;
  },
>(
  environments: ReadonlyArray<E>,
) =>
  environments.find((env) => env.host === true) ??
  environments
    .toSorted(
      (a, b) => a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId),
    )
    .at(0);

/** apps/web's Projects import bar names the environment in scope, or the primary one. */
function importEnvironmentOf(
  props: SettingsProps,
): { readonly environmentId: EnvironmentId; readonly label: string } | null {
  const environments = connectedEnvironmentsOf(props);
  const scoped = scopedEnvironmentOf(props);
  const environment =
    environments.find((env) => env.environmentId === scoped) ??
    environments.find((env) => env.primary) ??
    standInEnvironment(environments);
  return environment === undefined
    ? null
    : { environmentId: environment.environmentId, label: environment.label };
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
  // Sharing & access picks its environment on the page itself ("Showing access for").
  "access",
  "about",
  "open-source-licenses",
]);

const SettingsAvailabilityModel = Schema.Struct({
  hasEnvironment: Schema.Boolean,
  agentFeedback: Schema.Boolean,
  fastWorktreeCheckout: Schema.Boolean,
  deleteOldToolCalls: Schema.Boolean,
  textGenerators: Schema.Boolean,
  secretProviders: Schema.Boolean,
});

export const SettingsModel = Schema.Struct({
  /** Whether Sharing & access's "Showing access for" picker is open. */
  accessPickerOpen: Schema.Boolean,
  /** Sharing & access by environment, or every client across them (with several environments). */
  /** The open scope menu in the "Applying settings for" sentence. */
  scopeMenu: Schema.NullOr(Schema.Literals(["project", "environment", "checkout"])),
  /** The environments' order when the scope picker opened, so a pin does not move a row. */
  scopeEnvironmentOrder: Schema.Array(EnvironmentId),
  /** The checkout (project id) of the project in scope; null is all of them. */
  checkoutScope: Schema.NullOr(Schema.String),
  availability: SettingsAvailabilityModel,
  /** The row a search or palette jump brings into view; cleared once it is in view. */
  scrollTarget: Schema.String,
  serverSettings: Schema.NullOr(ServerSettings),
  /** The scope sentence's project icons by project id. */
  favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  restoreConfirmOpen: Schema.Boolean,
  /** apps/web's isWslSettingsRowVisible, from the desktop's WSL state (Windows desktop only). */
  wslVisible: Schema.Boolean,
  statusMessage: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type SettingsModel = typeof SettingsModel.Type;

export const SettingsMessage = UiSchema.TaggedEnum({
  OpenedMcpIssue: { environmentId: EnvironmentId },
  /** apps/web's settings `#hash`: the setting a link names, revealed once, then the hash dropped. */
  OpenedHashTarget: { targetId: Schema.String },
  /** A page's own row to bring into view, such as a waiting device's approve row. */
  RequestedScrollTarget: { targetId: Schema.String },
  ReceivedJump: {
    seq: Schema.Number,
    targetId: Schema.String,
    checkout: Schema.optional(Schema.NullOr(Schema.String)),
    environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  },
  /** A scope notice row: the scope that owns the search target, which stays in view. */
  PickedNoticeScope: {
    environmentId: Schema.NullOr(EnvironmentId),
    project: Schema.NullOr(Schema.String),
    checkout: Schema.NullOr(Schema.String),
  },
  SelectedEnvironment: { environmentId: Schema.NullOr(EnvironmentId) },
  PressedAddProject: {},
  OpenedScopeMenu: { menu: Schema.Literals(["project", "environment", "checkout"]) },
  PressedPinScopeEnvironment: { environmentId: EnvironmentId, pinned: Schema.Boolean },
  CompletedPinScopeEnvironment: { pinned: Schema.Boolean, error: Schema.NullOr(Schema.String) },
  OpenedAccessPicker: {},
  ClosedAccessPicker: {},
  /** A device waiting in the clients view: its environment, where it can be approved. */
  OpenedAccessRequest: { environmentId: EnvironmentId },
  /** The clients view's "Create link" menu: that environment's page, with the dialog open. */
  OpenedAccessCreateLink: { environmentId: EnvironmentId },
  ClosedScopeMenu: {},
  PickedScopeProject: { project: Schema.NullOr(Schema.String) },
  PickedScopeCheckout: { checkout: Schema.NullOr(Schema.String) },
  /** The pointer entered, or focus reached, a section's nav item. */
  IndicatedSection: { section: Schema.String },
  /** The nav's search picked a setting: its section opens with the setting in view. */
  JumpedToSearchResult: { section: Schema.String, targetId: Schema.String },
  /** The nav's search got the hidden-settings phrase. */
  UnlockedHiddenSettings: {},
  ReceivedServerSettings: { settings: ServerSettings },
  RevealedScrollTarget: { targetId: Schema.String },
  ReceivedFavicons: { favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) },
  ReceivedAvailability: { availability: SettingsAvailabilityModel },
  ReceivedWslVisible: { visible: Schema.Boolean },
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
  /**
   * A section to open; a search jump into one environment's setting names the environment and
   * the setting too, so they land in one navigation, as apps/web's replaced hash.
   */
  SelectedSection: {
    section: Schema.String,
    environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
    targetId: Schema.optional(Schema.String),
  },
  SelectedTheme: { theme: Schema.Literals(["dark", "light"]) },
  SelectedPalette: { palette: ThemePaletteId },
  ToggledInAppNotifications: {},
  RequestedBack: {},
  SelectedEnvironment: { environmentId: Schema.NullOr(EnvironmentId) },
  /** The content brought `jump` into view. */
  HandledJump: { seq: Schema.Number },
  RequestedAddProject: {},
};

export const SettingsEvents = UiSchema.TaggedEnum(settingsEventFields);
export type SettingsEvents = typeof SettingsEvents.Type;

/** What the content tells its dialog: the settings events, and a press of the back button. */
const SettingsContentEvents = UiSchema.TaggedEnum({
  ...settingsEventFields,
  RequestedClose: {},
  /**
   * A scope notice picked an environment; the dialog keeps the target across the content's
   * remount for that environment, as apps/web keeps it in the URL hash.
   */
  RequestedScopedJump: {
    environmentId: Schema.NullOr(EnvironmentId),
    targetId: Schema.String,
    checkout: Schema.NullOr(Schema.String),
  },
});
type SettingsContentEvents = typeof SettingsContentEvents.Type;

// Clerk's surfaces load with T3 Connect only; the footer is its own chunk.
const T3ConnectSidebarFooter = Component.lazy("T3ConnectSidebarFooter", () =>
  import("./settings/T3ConnectSidebarFooter.ts").then((module) => module.T3ConnectSidebarFooter),
);

/** apps/web's About → Welcome page: agent setup itself, past the first-run sign-in step. */
class OpenWelcomeSetup extends Command.Service<OpenWelcomeSetup>()("t3/SettingsOpenWelcome", {
  args: { environmentId: Schema.NullOr(EnvironmentId) },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) =>
        ({ environmentId }) =>
          router
            .navigate(`/welcome#agents:${encodeURIComponent(environmentId ?? "")}`)
            .pipe(Effect.as(Component.noop)),
    ),
  );
}

/** apps/web's hidden-settings phrase: shows the hidden Labs section on this device. */
class UnlockHiddenSettings extends Command.Service<UnlockHiddenSettings>()(
  "t3/settingsCore/UnlockHiddenSettings",
  { args: {}, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsCoreApi.SettingsCoreApi,
      (api) => () =>
        api.updateClientSettings({ hiddenSettingsUnlocked: true }).pipe(Effect.as(Component.noop)),
    ),
  );
}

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
            api.updateDevicePreferences(patches.device),
            api.updateClientSettings(patches.client),
            api.updateServerSettings(patches.server).pipe(Effect.ignore),
          ],
          { discard: true },
        ).pipe(Effect.as(Component.noop));
      };
    }),
  );
}

// apps/web's scrollAndFocusSettingsTarget: a section scrolls by its header (or its card when the
// title is hidden), the target takes focus, and a ring pulses twice unless motion is reduced; the
// pulse stands in for the focus outline, so only one indicator shows at a time.
function revealTarget(target: HTMLElement) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const group = target.querySelector<HTMLElement>(":scope > [data-slot=settings-group]");
  const header = target.firstElementChild;
  const scrollTarget =
    target.tagName !== "SECTION"
      ? target
      : group !== null && target.querySelector(":scope > h2.sr-only") !== null
        ? group
        : header instanceof HTMLElement
          ? header
          : target;
  scrollTarget.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  if (reduced) return;
  const pulsed = target.tagName === "SECTION" ? scrollTarget : target;
  const ring = "inset 0 0 0 2px color-mix(in oklab, var(--color-primary) 70%, transparent)";
  pulsed.animate(
    [
      { boxShadow: "inset 0 0 0 0 transparent", borderRadius: "0.75rem" },
      { boxShadow: ring, borderRadius: "0.75rem" },
      { boxShadow: "inset 0 0 0 0 transparent", borderRadius: "0.75rem" },
    ],
    { duration: 650, easing: "ease-in-out", iterations: 2 },
  );
  target.style.outline = "none";
  target.addEventListener("blur", () => target.style.removeProperty("outline"), { once: true });
}

/**
 * Brings the row a search result names into view once its page renders it, then reports it.
 * The row belongs to the page's own instance, so an `Html.ref` here can't name it (a ref resolves
 * only within the instance that issues the Command); the mount watches its own subtree instead.
 * A new target, or none, drops the wait for the last one.
 */
export const RevealSettingsTarget = Mount.makeStream(
  "RevealSettingsTarget",
  { args: { targetId: Schema.String } },
  (node: HTMLElement, _args, changes) =>
    changes.pipe(
      Stream.map(({ targetId }) => targetId),
      Stream.changes,
      Stream.switchMap((targetId) =>
        targetId.length === 0
          ? Stream.empty
          : Stream.fromEffect(
              Effect.callback<string>((resume) => {
                const reveal = () => {
                  const target = node.querySelector<HTMLElement>(`[id="${CSS.escape(targetId)}"]`);
                  // apps/web replays a link's target once the Labs warning is accepted: settings
                  // drawn inert behind it wait until they are live.
                  if (!target || target.closest("[inert]") !== null) return false;
                  revealTarget(target);
                  return true;
                };
                if (reveal()) return resume(Effect.succeed(targetId));
                const observer = new MutationObserver(() => {
                  if (!reveal()) return;
                  observer.disconnect();
                  resume(Effect.succeed(targetId));
                });
                observer.observe(node, {
                  childList: true,
                  subtree: true,
                  attributes: true,
                  attributeFilter: ["inert"],
                });
                return Effect.sync(() => observer.disconnect());
              }),
            ),
      ),
    ),
);

// apps/web's SettingsSidebarNav shortcut: "/" and Cmd/Ctrl+F select the settings search. The
// dialog is itself a modal, so a document listener would hear `modal: true` for every press; this
// listens on the popup instead, which a nested dialog or menu (drawn in its own portal) is outside.
const SearchShortcut = Mount.makeStream(
  "SettingsSearchShortcut",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing) return;
            const shortcut = settingsSearchShortcut(event);
            if (shortcut === null) return;
            const slash = shortcut === "slash";
            const target = event.target;
            if (
              target instanceof HTMLElement &&
              ((slash &&
                (target.tagName === "INPUT" ||
                  target.tagName === "TEXTAREA" ||
                  target.isContentEditable)) ||
                target.closest("[data-keybinding-capture]") !== null)
            )
              return;
            const search = node.querySelector<HTMLInputElement>("input[data-settings-search]");
            if (search === null) return;
            event.preventDefault();
            search.focus();
            search.select();
          };
          node.addEventListener("keydown", onKeyDown);
          return onKeyDown;
        }),
        (onKeyDown) => Effect.sync(() => node.removeEventListener("keydown", onKeyDown)),
      ),
    ),
);

/** Each environment's agentFeedback capability, once every asked config has loaded. */
function agentFeedbackSupport(
  configs: Component.KeyedResults<typeof LiveServerConfig>,
): ReadonlyMap<EnvironmentId, boolean> | null {
  if (configs.length === 0) return null;
  const support = new Map<EnvironmentId, boolean>();
  for (const entry of configs) {
    if (AsyncResult.isSuccess(entry.result)) {
      support.set(
        entry.args.environmentId,
        entry.result.value.environment.capabilities.agentFeedback === true,
      );
    } else if (AsyncResult.isFailure(entry.result)) {
      // An environment whose config can't load can't answer for it, as apps/web's unconnected ones.
      support.set(entry.args.environmentId, false);
    } else return null;
  }
  return support;
}

/** apps/web's settingsScopeEnvironmentAddress: the host of a URL, or the text as given. */
function hostOf(address: string) {
  try {
    return new URL(address).host || address;
  } catch {
    return address;
  }
}

/**
 * apps/web's SettingsScopeBoundary: a search target the picked scope can't show replaces the page
 * with why, and the scopes that own it; a pick keeps the target. Null shows the page.
 */
function searchTargetNotice(
  h: Html.H<SettingsMessage>,
  m: M,
  props: SettingsProps,
  model: SettingsModel,
  environments: ReadonlyArray<ScopeEnvironment & { readonly offline?: boolean | undefined }>,
  /** Each environment's agentFeedback capability; null until every config has loaded. */
  capabilities: { readonly agentFeedback: ReadonlyMap<EnvironmentId, boolean> | null },
) {
  const target = model.scrollTarget === "" ? null : settingsSearchTargetScope(model.scrollTarget);
  if (target === null) return null;
  const scope = {
    project: props.projectScope ?? null,
    checkout: model.checkoutScope,
    environment:
      offlineScopeOf(props)?.environmentId ??
      (scopeKeyOf(props) === "" ? null : (props.scope ?? null)),
  };
  const kind = scopeKindOf(scope);
  const title = m(target.title);
  const notice = (
    message: string,
    noticeTarget: ScopeNoticeTarget,
    eligibleEnvironmentIds?: ReadonlyArray<EnvironmentId>,
  ) =>
    CoreScopeNotice(h, m, {
      message,
      target: noticeTarget,
      projects: props.projects,
      environments,
      eligibleEnvironmentIds,
      primaryEnvironmentId: primaryEnvironmentOf(props),
      project: scope.project,
      environment: scope.environment,
      favicons: model.favicons,
      onPick: (pick) => SettingsMessage.PickedNoticeScope(pick),
    });
  if (target.agentFeedbackOnly && capabilities.agentFeedback !== null) {
    // apps/web's agent feedback availability: every environment in scope must support it.
    const support = capabilities.agentFeedback;
    const eligible = environments
      .map((environment) => environment.environmentId)
      .filter((id) => support.get(id) === true);
    const selected = scopeEnvironmentIds(scope, props.projects, environments);
    if (selected.length === 0 || !selected.every((id) => support.get(id) === true)) {
      return notice(
        eligible.length > 0
          ? m(msg`${{ title }} requires a supporting environment. Choose one to continue.`)
          : m(
              msg`${{ title }} requires a supporting environment. Connect or update an environment to continue.`,
            ),
        "environment",
        eligible,
      );
    }
  } else if (target.requiresThreadAutoSettlement) {
    // apps/web's getThreadAutoSettlementSearchAvailability: the scope's environments must all
    // be connected ones.
    const eligible = environments
      .filter((environment) => environment.offline !== true)
      .map((environment) => environment.environmentId);
    const selected = scopeEnvironmentIds(scope, props.projects, environments);
    if (selected.length === 0 || !selected.every((id) => eligible.includes(id))) {
      return notice(
        eligible.length > 0
          ? m(msg`${{ title }} requires a supporting environment. Choose one to continue.`)
          : m(
              msg`${{ title }} requires a supporting environment. Connect or update an environment to continue.`,
            ),
        "environment",
        eligible,
      );
    }
  }
  if (isSettingsSearchScopeAvailable(target.scope, kind)) return null;
  return notice(
    m(
      msg`${{ title }} is not available for the selected target. Choose its owning scope to continue.`,
    ),
    target.scope === "environment" || target.scope === "project" || target.scope === "checkout"
      ? target.scope
      : "all",
  );
}

/** The page a route section shows; renamed sections show their new page, as apps/web redirects. */
function resolveActiveSection(section: string): string {
  const renamed = renamedSettingsSection(section);
  if (renamed !== undefined) return renamed;
  return Object.hasOwn(SETTINGS_BREADCRUMB_LABELS, section) ||
    Object.hasOwn(REGISTERED_SETTINGS_SECTION_LABELS, section)
    ? section
    : "general";
}

function sectionLabel(section: string, m: M, labels = SETTINGS_BREADCRUMB_LABELS): string {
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
  reads: { i18n: I18n, desktop: DesktopWindow },
  queries: {
    client: { query: LiveClientSettings, args: () => ({}) },
    theme: { query: LiveTheme, args: () => ({}) },
    device: { query: LiveDevicePreferences, args: () => ({}) },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => {
        const environmentId = scopedEnvironmentOf(props) ?? primaryEnvironmentOf(props);
        return environmentId === null ? undefined : { environmentId };
      },
    },
    // apps/web reads each environment's capabilities for an agent feedback search target, to
    // offer the ones that support it.
    environmentConfigs: {
      queryMany: LiveServerConfig,
      args: ({ props, model }) =>
        model.scrollTarget !== "" &&
        settingsSearchTargetScope(model.scrollTarget)?.agentFeedbackOnly === true
          ? connectedEnvironmentsOf(props).map((env) => ({ environmentId: env.environmentId }))
          : [],
    },
    // Every connected environment's config: Secrets and Tools show when any one offers them.
    connectedConfigs: {
      queryMany: LiveServerConfig,
      args: ({ props }) =>
        connectedEnvironmentsOf(props).map((env) => ({ environmentId: env.environmentId })),
    },
    // T3 Connect rows that need the primary's tunnel; older servers imply it from `linked`.
    tunnel: {
      query: GetManagedTunnel,
      args: ({ props }) => {
        const environmentId = primaryEnvironmentOf(props);
        return hasCloudPublicConfig() && environmentId !== null ? { environmentId } : undefined;
      },
    },
  },
});

const loaded = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
  AsyncResult.isSuccess(result) ? result.value : null;

/** What the server offers, plus T3 Connect and the primary's managed tunnel. */
function availabilityOf(
  model: SettingsModel,
  queries: {
    readonly tunnel: AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult | null, unknown>;
    readonly connectedConfigs: Component.KeyedResults<typeof LiveServerConfig>;
  },
  props: SettingsProps,
) {
  const state = loaded(queries.tunnel);
  const configs = queries.connectedConfigs.flatMap((entry) => {
    const config = loaded(entry.result);
    return config === null ? [] : [config];
  });
  return {
    ...model.availability,
    // apps/web's useHasSecretProvidersEnvironment: any environment.
    secretProviders:
      model.availability.secretProviders ||
      configs.some((config) => config.featureFlags?.secretProviders === true),
    cloud: hasCloudPublicConfig(),
    wsl: model.wslVisible,
    managedTunnel:
      state !== null && state.linkRevoked !== true && (state.managedTunnelActive ?? state.linked),
    phoneAlertHold:
      phoneAlertHoldTargets(
        queries.connectedConfigs.flatMap((entry) => {
          const serverConfig = loaded(entry.result);
          return serverConfig === null
            ? []
            : [
                {
                  environmentId: entry.args.environmentId,
                  label: serverConfig.environment.label,
                  connection: { phase: "connected" as const },
                  serverConfig,
                },
              ];
        }),
        () => true,
        state?.publishAgentActivity === true ? primaryEnvironmentOf(props) : null,
      ).length > 0,
  };
}

/** Warms a section's reads; the section reads through this content's services. */
const prefetchSection = (props: SettingsProps, section: string) => {
  const target = { ...props, section: resolveSettingsSection(section) };
  return PrefetchSettingsSection.make({
    section: target.section,
    environmentId: scopedEnvironmentOf(target),
  });
};

const SettingsSearchInput = Html.ref("SettingsSearch", "input");
const CompactSearchButton = Html.ref("SettingsCompactSearch", "button");
/** `/` and the find shortcut select the search field's text, as apps/web's does. */
const focusSearch = [
  HtmlCommand.focus(SettingsSearchInput, () => Component.noop),
  HtmlCommand.select(SettingsSearchInput, () => Component.noop),
] as const;

const NavAvailability = Schema.Struct({
  ...SettingsAvailabilityModel.fields,
  cloud: Schema.optional(Schema.Boolean),
  managedTunnel: Schema.optional(Schema.Boolean),
  wsl: Schema.optional(Schema.Boolean),
  hiddenSettings: Schema.optional(Schema.Boolean),
  phoneAlertHold: Schema.optional(Schema.Boolean),
});

const NavMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { value: Schema.String },
  PressedKeyInSearch: { key: Schema.String },
  PressedClearSearch: {},
  PressedCompactSearch: {},
  FocusedSearch: {},
  /** Focus left the nav for somewhere outside it, or moved within it. */
  LeftNav: { within: Schema.Boolean },
  /** A keydown while searching: whether it was a Tab that moves focus. */
  PressedKeyWhileSearching: { tab: Schema.Boolean },
  PressedEscapeInNav: {},
  ChangedNarrow: { narrow: Schema.Boolean },
  HoveredSearchResult: { index: Schema.Number },
  /** The pointer entered, or focus reached, a section's nav item. */
  IndicatedSection: { section: Schema.String },
  PickedSearchResult: { id: Schema.String },
  SelectedSection: { section: Schema.String },
  PressedMcpIssue: { environmentId: EnvironmentId },
});

const NavEvents = UiSchema.TaggedEnum({
  SelectedSection: { section: Schema.String },
  /** Warms the section's reads before it opens. */
  IndicatedSection: { section: Schema.String },
  PickedSearchResult: { section: Schema.String, targetId: Schema.String },
  /** The search was the hidden-settings phrase, which unlocks Labs' hidden section. */
  TypedHiddenSettingsPhrase: {},
  /** apps/web: Tools, scoped to the machine whose MCP servers need attention. */
  OpenedMcpIssue: { environmentId: EnvironmentId },
});

const McpIssue = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  count: Schema.Number,
});

/** apps/web's SettingsSidebarNav notice: each connected environment's failed MCP servers. */
function mcpIssuesOf(
  props: SettingsProps,
  configs: Component.KeyedResults<typeof LiveServerConfig>,
): ReadonlyArray<typeof McpIssue.Type> {
  return configs.flatMap((entry) => {
    const config = loaded(entry.result);
    const environment = connectedEnvironmentsOf(props).find(
      (env) => env.environmentId === entry.args.environmentId,
    );
    if (config === null || environment === undefined) return [];
    const count = new Set(
      mcpStartupFailureRows(config).map(({ definedBy, projectId, name }) =>
        JSON.stringify([definedBy, projectId, name]),
      ),
    ).size;
    return count === 0
      ? []
      : [{ environmentId: environment.environmentId, label: environment.label, count }];
  });
}

const NavDef = Html.component({
  name: "SettingsNav",
  props: Schema.Struct({
    navSection: Schema.String,
    availability: NavAvailability,
    mcpIssues: Schema.Array(McpIssue),
  }),
  model: Schema.Struct({
    search: Schema.String,
    searchResultIndex: Schema.Number,
    /** Below md the nav is an icon rail; searching expands it over the page. */
    compactSearchOpen: Schema.Boolean,
    /** Below md, where the nav is an icon rail. */
    narrow: Schema.Boolean,
    /** The latest key while searching was a Tab, so the next focus move came from it. */
    tabPressed: Schema.Boolean,
  }),
  message: NavMessage,
  events: NavEvents,
  reads: { i18n: I18n },
});

const navResults = ($: {
  readonly model: { readonly search: string };
  readonly props: { readonly availability: typeof NavAvailability.Type };
  readonly reads: { readonly i18n: { readonly locale: string | undefined } };
}) =>
  searchSettings(
    $.model.search,
    availableSettingsSearchItems($.props.availability),
    messagesFor($.reads.i18n.locale),
  );

const jumpToSearchResult = (picked: CoreSettingsSearchEntry) =>
  NavDef.update(($) =>
    // The narrow nav collapses to an icon strip with no room for results.
    $.evolve({
      ...($.model.narrow ? { search: "", searchResultIndex: 0 } : {}),
      compactSearchOpen: false,
    }).emit(
      NavEvents.PickedSearchResult({ section: picked.to, targetId: picked.targetId ?? picked.id }),
    ),
  );

/**
 * apps/web's SettingsSidebarNav, which keeps its search as its own state: typing in it redraws the
 * nav, not the page.
 */
const SettingsNav = NavDef.make({
  init: () => ({
    search: "",
    searchResultIndex: 0,
    compactSearchOpen: false,
    narrow: false,
    tabPressed: false,
  }),
  update: {
    UpdatedSearch: ($, { value }) =>
      isHiddenSettingsPhrase(value)
        ? // apps/web clears the search and opens the section it unlocks.
          $.evolve({ search: "", searchResultIndex: 0, compactSearchOpen: false })
            .emit(NavEvents.TypedHiddenSettingsPhrase())
            .emit(NavEvents.PickedSearchResult({ section: "labs", targetId: "hidden-settings" }))
        : $.evolve({ search: value, searchResultIndex: 0 }),
    PressedKeyInSearch: ($, { key }) => {
      const results = navResults($);
      if (results.length === 0) return $;
      const index = Math.min($.model.searchResultIndex, results.length - 1);
      if (key === "ArrowDown" || key === "ArrowUp") {
        const next = (index + (key === "ArrowDown" ? 1 : results.length - 1)) % results.length;
        return $.evolve({ searchResultIndex: next }).emit(
          NavEvents.IndicatedSection({ section: results[next]!.to }),
        );
      }
      const picked = results[index];
      return key === "Enter" && picked ? $.combine(jumpToSearchResult(picked)) : $;
    },
    PressedClearSearch: ($) =>
      $.evolve({
        search: "",
        searchResultIndex: 0,
      }).run(...focusSearch),
    PressedCompactSearch: ($) => $.evolve({ compactSearchOpen: true }).run(...focusSearch),
    FocusedSearch: ($) => ($.model.compactSearchOpen ? $ : $.evolve({ compactSearchOpen: true })),
    PressedKeyWhileSearching: ($, { tab }) => $.evolve({ tabPressed: tab }),
    LeftNav: ($, { within }) => {
      const movedByTab = $.model.tabPressed;
      const step = movedByTab ? $.evolve({ tabPressed: false }) : $;
      if (within) return step;
      // Tabbing out drops a search so it does not cover the focused control. Focus that moves
      // any other way, such as to a toast or the command palette, keeps the typed text.
      if ($.model.search.trim() === "") {
        return $.model.compactSearchOpen ? step.evolve({ compactSearchOpen: false }) : step;
      }
      if (!movedByTab) return step;
      // The narrow rail has no room for the results, so apps/web clears them as it closes.
      return step.evolve({
        compactSearchOpen: false,
        ...($.model.narrow ? { search: "", searchResultIndex: 0 } : {}),
      });
    },
    PressedEscapeInNav: ($) =>
      $.model.search.trim() !== ""
        ? $.evolve({ search: "", searchResultIndex: 0 }).run(...focusSearch)
        : $.evolve({ compactSearchOpen: false }).run(
            HtmlCommand.focus(CompactSearchButton, () => Component.noop),
          ),
    ChangedNarrow: ($, { narrow }) =>
      narrow && !$.model.compactSearchOpen && $.model.search !== ""
        ? $.evolve({ narrow, search: "", searchResultIndex: 0 })
        : $.evolve({ narrow }),
    HoveredSearchResult: ($, { index }) => {
      const result = navResults($)[index];
      const step = $.evolve({ searchResultIndex: index });
      return result ? step.emit(NavEvents.IndicatedSection({ section: result.to })) : step;
    },
    IndicatedSection: ($, { section }) => $.emit(NavEvents.IndicatedSection({ section })),
    PickedSearchResult: ($, { id }) => {
      const picked = navResults($).find((item) => item.id === id);
      return picked ? $.combine(jumpToSearchResult(picked)) : $;
    },
    SelectedSection: ($, { section }) =>
      $.evolve({ compactSearchOpen: false }).emit(NavEvents.SelectedSection({ section })),
    PressedMcpIssue: ($, { environmentId }) =>
      $.evolve({ compactSearchOpen: false }).emit(NavEvents.OpenedMcpIssue({ environmentId })),
  },
  subscriptions: ({ model }) => [
    HtmlSubscription.onMediaQuery("(width < 48rem)", (narrow) =>
      NavMessage.ChangedNarrow({ narrow }),
    ),
    // The search field's own keydown handler takes its keys, so Tab is read on the document.
    model.search.trim() !== "" &&
      HtmlSubscription.onDocument(
        "keydown",
        ({ key, ctrl, composing }) => {
          const tab = key === "Tab" && !ctrl && !composing;
          return tab === model.tabPressed
            ? undefined
            : NavMessage.PressedKeyWhileSearching({ tab });
        },
        { capture: true },
      ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const { navSection, availability } = h.props;
    const query = model.search.trim();
    const results =
      query.length > 0 ? searchSettings(query, availableSettingsSearchItems(availability), m) : [];
    const resultIndex = Math.min(model.searchResultIndex, Math.max(results.length - 1, 0));
    const compactOpen = model.compactSearchOpen || query.length > 0;
    return (
      h.nav
        .attrs(workspaceAreaAttrs("settings-nav", 0))
        .attr("aria-label", m(msg("Settings sections")))
        // Escape clears a search from anywhere in the nav (its Clear button too), then closes the
        // narrow search, before it would reach the dialog and close Settings.
        .on(
          "keydown",
          ({ key, composing }) =>
            key === "Escape" &&
            !composing &&
            (query.length > 0 || (model.compactSearchOpen && model.narrow))
              ? NavMessage.PressedEscapeInNav()
              : undefined,
          { preventDefault: true },
        )
        .on("focusout", ({ within }) =>
          within && !model.tabPressed ? undefined : NavMessage.LeftNav({ within }),
        )
        .class(
          "flex w-60 shrink-0 flex-col border-r border-border bg-sidebar text-sidebar-foreground max-md:w-14",
          compactOpen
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
                  // Kept focusable, so the "/" shortcut can open the narrow search.
                  compactOpen ? "" : "max-md:sr-only",
                )
                .children(
                  Icons.search(h, 16),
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
                      "min-w-0 flex-1 bg-transparent text-base sm:text-sm font-medium leading-normal text-sidebar-foreground outline-none placeholder:text-sidebar-muted-foreground",
                    )
                    .attr("data-settings-search", "")
                    .ref(SettingsSearchInput)
                    .on("focus", () => NavMessage.FocusedSearch())
                    .value(model.search)
                    .on("input", ({ value }) => NavMessage.UpdatedSearch({ value }))
                    .on(
                      "keydown",
                      ({ key, composing }) =>
                        !composing && (key === "ArrowDown" || key === "ArrowUp" || key === "Enter")
                          ? NavMessage.PressedKeyInSearch({ key })
                          : undefined,
                      { preventDefault: true },
                    ),
                  query.length > 0
                    ? Button(h, {
                        variant: "ghost-muted",
                        size: "icon-micro",
                        onPress: NavMessage.PressedClearSearch(),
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
                    .class("flex w-full min-w-0 flex-col gap-1")
                    .children(
                      results.map((item, index) =>
                        h.li
                          .key(item.id)
                          .attr("role", "presentation")
                          .children(
                            PlainButton(h, {
                              onPress: NavMessage.PickedSearchResult({ id: item.id }),
                            })
                              .attr("id", `settings-search-result-${item.id}`)
                              .attr("role", "option")
                              .attr("aria-selected", index === resultIndex ? "true" : "false")
                              .attr("tabindex", "-1")
                              .class(
                                "flex h-auto min-h-10 w-full items-start gap-[var(--sidebar-control-gap)] overflow-hidden rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-2 text-left text-xs font-medium focus-visible:outline-hidden transition-[width,height,padding]",
                                index === resultIndex
                                  ? `bg-sidebar-row-selected text-sidebar-foreground ${FORCED_COLORS_SELECTED}`
                                  : "text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                              )
                              .on("pointerenter", NavMessage.HoveredSearchResult({ index }))
                              .children(
                                h.span
                                  .class(
                                    "flex h-5 shrink-0 items-center",
                                    index === resultIndex
                                      ? "text-sidebar-foreground"
                                      : "text-(--sidebar-icon-color)",
                                  )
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
                                        "block truncate text-2xs text-sidebar-muted-foreground/75",
                                      )
                                      .children(sectionLabel(item.to, m)),
                                  ),
                              ),
                          ),
                      ),
                    )
                : h.div.class("flex flex-col gap-4").children(
                    h.props.mcpIssues.map((issue) => {
                      const message = m(
                        msg`${plural(
                          { count: issue.count },
                          {
                            one: gtPart`${{ count: issue.count }} MCP server needs attention`,
                            other: gtPart`${{ count: issue.count }} MCP servers need attention`,
                          },
                        )}`,
                      );
                      const several = h.props.mcpIssues.length > 1;
                      return PlainButton(h, {
                        onPress: NavMessage.PressedMcpIssue({ environmentId: issue.environmentId }),
                      })
                        .key(`mcp-issue:${issue.environmentId}`)
                        .attr("aria-label", several ? `${message} (${issue.label})` : message)
                        .class(
                          "flex min-h-8 w-full items-center gap-[var(--sidebar-control-gap)] rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-1.5 text-left hover:bg-sidebar-row-hover",
                        )
                        .children(
                          h.span
                            .class("shrink-0 text-warning")
                            .children(LucideIcon(h, CircleAlert, { size: 16 })),
                          h.span
                            .class("min-w-0 text-xs", compactOpen ? "" : "max-md:sr-only")
                            .children(
                              h.span
                                .class("block whitespace-normal leading-tight")
                                .children(message),
                              several &&
                                h.span
                                  .class("block truncate text-sidebar-muted-foreground")
                                  .children(issue.label),
                            ),
                        );
                    }),
                    compactOpen
                      ? null
                      : PlainButton(h, { onPress: NavMessage.PressedCompactSearch() })
                          .ref(CompactSearchButton)
                          .attr("aria-label", m(msg("Search settings")))
                          .class(
                            "flex h-8 w-full items-center rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground md:hidden",
                          )
                          .children(Icons.search(h, 16)),
                    ...settingsNavGroups(availability).map((group, groupIndex) =>
                      h.div
                        .key(group.heading)
                        .class("flex flex-col gap-1")
                        .children(
                          h.h3
                            .attr("id", `settings-nav-group-${groupIndex}`)
                            .class(
                              "px-2 text-xs font-medium text-sidebar-muted-foreground/80",
                              group.headingHidden ? "sr-only" : compactOpen ? "" : "max-md:sr-only",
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
                                const indicated = NavMessage.IndicatedSection({ section });
                                return (
                                  PlainButton(h, {
                                    onPress: NavMessage.SelectedSection({ section }),
                                  })
                                    .key(section)
                                    .on("pointerenter", indicated)
                                    .on("focus", indicated)
                                    // Safari and macOS Firefox don't focus a clicked button, so the
                                    // search's blur would close the overlay before the click lands.
                                    .on("mousedown", () => undefined, {
                                      preventDefault: compactOpen ? "always" : false,
                                    })
                                    .attr("aria-current", isActive ? "page" : undefined)
                                    .attr("data-settings-section", section)
                                    .attr("title", label)
                                    .class(
                                      "group/nav-item flex h-8 w-full items-center gap-2 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] text-left text-sm font-medium transition",
                                      isActive
                                        ? `bg-sidebar-row-selected text-sidebar-foreground ${FORCED_COLORS_SELECTED}`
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
                                      h.span
                                        .class("truncate", compactOpen ? "" : "max-md:sr-only")
                                        .children(label),
                                    )
                                );
                              }),
                            ),
                        ),
                    ),
                  ),
            ),
          hasCloudPublicConfig()
            ? T3ConnectSidebarFooter(h, {})
            : h.div.attr("aria-hidden", "true").class("h-3 shrink-0 max-md:hidden"),
        )
    );
  },
});

const SettingsViewBase = SettingsDef.make({
  init: ($) => {
    const step = $.set({
      accessPickerOpen: false,
      scopeMenu: null,
      scopeEnvironmentOrder: [],
      checkoutScope: null,
      availability: NO_ENVIRONMENT_AVAILABILITY,
      scrollTarget: "",
      serverSettings: null,
      favicons: {},
      restoreConfirmOpen: false,
      wslVisible: false,
      statusMessage: null,
      error: null,
    });
    const renamed = renamedSettingsSection($.props.section);
    return renamed === undefined
      ? step
      : step.run(
          Router.replace(
            AppRoute,
            AppRoute.SettingsSection({
              params: { section: renamed },
              search: scopeSearchOf($.props),
            }),
          ).pipe(Command.asNoop),
        );
  },
  update: {
    OpenedHashTarget: ($, { targetId }) =>
      followAccessTarget(
        $.evolve({ scrollTarget: targetId }).run(
          Router.replace(
            AppRoute,
            AppRoute.SettingsSection({
              params: { section: $.props.section },
              search: scopeSearchOf($.props),
            }),
          ).pipe(Command.asNoop),
        ),
        $.props,
        resolveActiveSection($.props.section),
        targetId,
      ),
    RequestedScrollTarget: ($, { targetId }) => $.evolve({ scrollTarget: targetId }),
    OpenedMcpIssue: ($, { environmentId }) =>
      $.run(
        Router.replace(
          AppRoute,
          AppRoute.SettingsSection({
            params: { section: "tools" },
            search: { machine: environmentId },
          }),
        ).pipe(Command.asNoop),
      ),
    OpenedAccessRequest: ($, { environmentId }) =>
      $.emit(
        SettingsContentEvents.RequestedScopedJump({
          environmentId,
          targetId: "connect-devices",
          checkout: null,
        }),
      ),
    OpenedAccessCreateLink: ($, { environmentId }) =>
      $.emit(
        SettingsContentEvents.RequestedScopedJump({
          environmentId,
          targetId: CREATE_LINK_TARGET,
          checkout: null,
        }),
      ),
    OpenedAccessPicker: ($) => $.evolve({ accessPickerOpen: true }),
    ClosedAccessPicker: ($) => $.evolve({ accessPickerOpen: false }),
    SelectedEnvironment: ($, { environmentId }) =>
      $.evolve({ scopeMenu: null, accessPickerOpen: false }).emit(
        SettingsEvents.SelectedEnvironment({ environmentId }),
      ),
    PressedAddProject: ($) => $.emit(SettingsEvents.RequestedAddProject()),
    OpenedScopeMenu: ($, { menu }) =>
      $.evolve({
        scopeMenu: menu,
        scopeEnvironmentOrder: ($.props.environments ?? []).map((env) => env.environmentId),
      }),
    PressedPinScopeEnvironment: ($, { environmentId, pinned }) =>
      $.run(
        setEnvironmentPinned(environmentId, pinned, (error) =>
          SettingsMessage.CompletedPinScopeEnvironment({ pinned, error }),
        ),
      ),
    CompletedPinScopeEnvironment: ($, { pinned, error }) =>
      error === null
        ? $.model
        : $.send(
            Toast.Owner,
            environmentPinFailedToast(pinned, error, messagesFor($.reads.i18n.locale)),
          ),
    ClosedScopeMenu: ($) => $.evolve({ scopeMenu: null }),
    PickedScopeCheckout: ($, { checkout }) =>
      $.evolve({ scopeMenu: null, checkoutScope: checkout }),
    // The route's `?project=` holds the scope, as apps/web's does.
    PickedScopeProject: ($, { project }) =>
      $.evolve({ scopeMenu: null, checkoutScope: null }).run(
        Router.patchSearch(
          AppRoute,
          AppRoute.SettingsSection({
            params: { section: $.props.section },
            search: scopeSearchOf($.props),
          }),
          { project: project ?? undefined },
        ).pipe(Command.asNoop),
      ),
    // Content still showing the old environment leaves a notice's jump for its remount.
    ReceivedJump: ($, { seq, targetId, checkout, environmentId }) =>
      environmentId !== undefined && environmentId !== ($.props.scope ?? null)
        ? $
        : followAccessTarget(
            $.evolve({
              scrollTarget: targetId,
              checkoutScope: checkout === undefined ? $.model.checkoutScope : checkout,
            }).emit(SettingsEvents.HandledJump({ seq })),
            $.props,
            resolveActiveSection($.props.section),
            targetId,
          ),
    PickedNoticeScope: ($, { environmentId, project, checkout }) => {
      const step =
        project === ($.props.projectScope ?? null)
          ? $
          : $.run(
              Router.patchSearch(
                AppRoute,
                AppRoute.SettingsSection({
                  params: { section: $.props.section },
                  search: scopeSearchOf($.props),
                }),
                { project: project ?? undefined },
              ).pipe(Command.asNoop),
            );
      return step.emit(
        SettingsContentEvents.RequestedScopedJump({
          environmentId,
          targetId: $.model.scrollTarget,
          checkout,
        }),
      );
    },
    RevealedScrollTarget: ($, { targetId }) =>
      $.model.scrollTarget === targetId ||
      ONE_ENVIRONMENT_TARGETS[$.model.scrollTarget] === targetId
        ? $.evolve({ scrollTarget: "" })
        : $.model,
    IndicatedSection: ($, { section }) => $.run(prefetchSection($.props, section)),
    JumpedToSearchResult: ($, { section, targetId }) => {
      const step = $.evolve({ scrollTarget: targetId });
      if (resolveActiveSection($.props.section) === section) {
        return followAccessTarget(step, $.props, section, targetId);
      }
      const scope = accessScopeFor($.props, section, targetId);
      return step.emit(
        SettingsEvents.SelectedSection(
          scope === null ? { section } : { section, environmentId: scope.environmentId, targetId },
        ),
      );
    },
    UnlockedHiddenSettings: ($) => $.run(UnlockHiddenSettings.make({})),
    ReceivedServerSettings: ($, { settings }) => $.evolve({ serverSettings: settings }),
    ReceivedFavicons: ($, { favicons }) => $.evolve({ favicons }),
    ReceivedWslVisible: ($, { visible }) => $.evolve({ wslVisible: visible }),
    PressedRestoreDefaults: ($) => $.evolve({ restoreConfirmOpen: true }),
    PressedCancelRestore: ($) => $.evolve({ restoreConfirmOpen: false }),
    PressedConfirmRestore: ($) =>
      $.evolve({
        restoreConfirmOpen: false,
        statusMessage: msg("Device defaults restored."),
      }).run(RestoreDeviceDefaults.make({})),
    SelectedSection: ($, { section }) =>
      section === WELCOME_SECTION
        ? $.run(OpenWelcomeSetup.make({ environmentId: primaryEnvironmentOf($.props) }))
        : $.evolve({
            restoreConfirmOpen: false,
            statusMessage: null,
            error: null,
            scrollTarget: "",
          }).emit(SettingsEvents.SelectedSection({ section })),
    ReceivedAvailability: ($, { availability }) => {
      const next = $.evolve({ availability });
      // apps/web's secrets route sends to General once every environment has reported and none
      // enables secret providers. Its Tools route never redirects.
      const configs = $.queries.connectedConfigs;
      const allReported = configs.every((entry) => !AsyncResult.isInitial(entry.result));
      return availability.hasEnvironment &&
        resolveActiveSection($.props.section) === "secrets" &&
        allReported &&
        !availabilityOf({ ...$.model, availability }, $.queries, $.props).secretProviders
        ? next.run(
            Router.replace(
              AppRoute,
              AppRoute.SettingsSection({
                params: { section: "general" },
                search: scopeSearchOf($.props),
              }),
            ).pipe(Command.asNoop),
          )
        : next;
    },
    SelectedTheme: ($, { theme }) => $.emit(SettingsEvents.SelectedTheme({ theme })),
    SelectedPalette: ($, { palette }) => $.emit(SettingsEvents.SelectedPalette({ palette })),
    ToggledInAppNotifications: ($) => $.emit(SettingsEvents.ToggledInAppNotifications()),
    PressedBack: ($) => $.emit(SettingsContentEvents.RequestedClose()),
    FailedAction: ($, { message }) => $.evolve({ error: message }),
  },
  subscriptions: ($) => [
    Subscription.make(
      "settings-hash-target",
      Stream.unwrap(Effect.map(Router.Router, (router) => router.changes)).pipe(
        Stream.map((location) => location.hash.replace(/^#/, "")),
        Stream.filter((targetId) => targetId !== ""),
        Stream.map((targetId) => SettingsMessage.OpenedHashTarget({ targetId })),
      ),
    ),
    // apps/web's WSL backend row shows once the desktop reports WSL, or a failure to read it;
    // search offers it on the same terms.
    isElectron &&
      Subscription.make(
        "desktop-wsl-state",
        Stream.fromEffect(
          Effect.flatMap(DesktopHost.DesktopHost, (host) => host.wsl.getState).pipe(
            Effect.match({
              onSuccess: (state) =>
                SettingsMessage.ReceivedWslVisible({
                  visible: state.available || state.enabled || state.wslOnly,
                }),
              onFailure: () => SettingsMessage.ReceivedWslVisible({ visible: true }),
            }),
          ),
        ),
      ),
    // App holds a palette jump until the content reports it, so a remount never repeats one.
    $.props.jump != null &&
      Subscription.make(
        `jump:${$.props.jump.seq}`,
        Stream.succeed(SettingsMessage.ReceivedJump($.props.jump)),
      ),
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
                  deleteOldToolCalls: state.deleteOldToolCalls,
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
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const client = loaded(h.queries.client);
    const captainsEnabled = h.queries.connectedConfigs.some(
      (entry) => loaded(entry.result)?.settings.captainsEnabled === true,
    );
    const availability = {
      ...availabilityOf(model, h.queries, h.props),
      desktop: h.reads.desktop,
      hiddenSettings: client !== null && hiddenSettingsVisible({ ...client, captainsEnabled }),
    };
    const activeSection = resolveActiveSection(h.props.section);
    const navSection =
      SETTINGS_DETAIL_PAGE_PARENTS[activeSection] ??
      renamedSettingsSection(activeSection) ??
      activeSection;
    const summary = h.props.serverSummary;
    const activeSectionLabel = sectionLabel(activeSection, m);
    const showScope = !DEVICE_ONLY_SECTIONS.has(activeSection);
    const changedDefaults = changedDeviceSettingLabels({
      client: loaded(h.queries.client),
      server: model.serverSettings,
      theme: loaded(h.queries.theme),
      device: loaded(h.queries.device),
    });
    const config = loaded(h.queries.config);
    const machine = config === null ? null : resolveEnvironmentMachineKind(config);
    const configEnvironment = scopedEnvironmentOf(h.props) ?? primaryEnvironmentOf(h.props);
    // apps/web's resolveEnvironmentMachineKind for each environment; this page's own config
    // answers for its environment until App has read it.
    const scopeEnvironments = (
      model.scopeMenu === "environment"
        ? keepScopeOrder(h.props.environments ?? [], model.scopeEnvironmentOrder)
        : (h.props.environments ?? [])
    ).map((env) => ({
      ...env,
      machine:
        env.machine ??
        (env.environmentId === configEnvironment ? machine : null) ??
        ("server" as const),
      address: hostOf(
        env.address ?? (env.primary ? globalThis.location?.host : undefined) ?? env.environmentId,
      ),
      displayUrl: env.address ?? null,
      pinned: env.pinned === true,
    }));
    const connectedScopeEnvironments = scopeEnvironments.filter((env) => env.offline !== true);
    // apps/web's useAccessEnvironment: the primary, the requested one and every enabled one,
    // offline or not.
    const accessCandidates = scopeEnvironments
      .filter((env) => env.primary || env.environmentId === h.props.scope || env.enabled !== false)
      .map((env) => ({
        environmentId: env.environmentId,
        label: env.label,
        machine: env.machine,
        address: env.address,
        connected: env.offline !== true,
      }));
    const accessEnvironment = resolveAccessEnvironmentId({
      environments: accessCandidates,
      selected: h.props.scope ?? null,
      primaryEnvironmentId: scopeEnvironments.find((env) => env.primary)?.environmentId ?? null,
    });
    const severalAccess = activeSection === "access" && accessCandidates.length > 1;
    // apps/web: Sharing & access follows the settings filter; All environments lists every client.
    const showsClients = severalAccess && (h.props.scope ?? null) === null;
    // apps/web: a link or Back can name an environment that has since been removed.
    const accessGone = activeSection === "access" && h.props.scopeGone === true;
    const accessBar = severalAccess
      ? h.div.class("flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2 px-3 sm:px-4").children(
          AccessEnvironmentPicker(h, m, {
            candidates: accessCandidates,
            selected: showsClients ? null : accessEnvironment,
            open: model.accessPickerOpen,
            onOpen: () => SettingsMessage.OpenedAccessPicker(),
            onClose: () => SettingsMessage.ClosedAccessPicker(),
            onPick: (environmentId) => SettingsMessage.SelectedEnvironment({ environmentId }),
          }),
        )
      : null;
    // apps/web's SettingsScopeBoundary renders device pages, Projects and Scheduled tasks, which
    // shows disconnected machines itself and keeps an open editor's draft, whatever the scope.
    const offlineScope =
      showScope && activeSection !== "projects" && activeSection !== "scheduled-tasks"
        ? offlineScopeOf(h.props)
        : undefined;
    // apps/web's configPending: the scope's machine is still connecting, or connected with its
    // config on the way, so the page says Loading rather than Reconnect or unsupported. The config
    // is this view's own scoped read, the one the page renders from, so Loading ends with it.
    const configPending =
      offlineScope?.connecting === true ||
      (showScope &&
        activeSection !== "projects" &&
        activeSection !== "scheduled-tasks" &&
        scopeKeyOf(h.props) !== "" &&
        AsyncResult.isInitial(h.queries.config));
    const targetNotice = configPending
      ? null
      : searchTargetNotice(h, m, h.props, model, scopeEnvironments, {
          agentFeedback: agentFeedbackSupport(h.queries.environmentConfigs),
        });
    const offlineNotice = configPending
      ? h.p
          .attr("role", "status")
          .class("inline-flex items-center gap-2 text-sm text-muted-foreground")
          .children(Spinner(h, { tone: "muted" }).attr("aria-hidden", "true"), m(msg("Loading…")))
      : targetNotice === null && offlineScope !== undefined
        ? h.p
            .class("text-sm text-muted-foreground")
            .children(m(msg`Reconnect ${{ label: offlineScope.label }} to change its settings.`))
        : null;
    // apps/web's notice pages are readable-width, under the sentence.
    const noticePage = targetNotice !== null || offlineNotice !== null;
    const formProps: CoreFormProps = {
      serverSummary: summary,
      projects: h.props.projects,
      environmentId: scopedEnvironmentOf(h.props),
      projectScope: h.props.projectScope ?? null,
      checkoutScope: model.checkoutScope,
      // A jump to a row in a page's Advanced fold opens it, as apps/web's AdvancedSettings does.
      searchTarget: model.scrollTarget,
      machine,
      theme: h.props.theme,
      palette: h.props.palette,
      inAppNotifications: h.props.inAppNotifications,
      captainsEnabled,
    };
    const section = renderSettingsSection(h, activeSection, {
      onSelectEnvironment: (environmentId) =>
        SettingsMessage.SelectedEnvironment({ environmentId }),
      onAddProject: () => SettingsMessage.PressedAddProject(),
      onScrollTo: (targetId) => SettingsMessage.RequestedScrollTarget({ targetId }),
      props: {
        importEnvironment: importEnvironmentOf(h.props),
        environments: connectedScopeEnvironments.map(
          ({ environmentId, label, machine, address }) => ({
            environmentId,
            label,
            machine,
            address,
          }),
        ),
        serverSummary: summary,
        projects: h.props.projects,
        projectScope: h.props.projectScope ?? null,
        checkoutScope: model.checkoutScope,
        searchTarget: model.scrollTarget,
        machine,
        environmentId:
          activeSection === "access" ? accessEnvironment : scopedEnvironmentOf(h.props),
        instanceId: h.props.instanceId ?? null,
      },
      formProps,
      onCoreEvent: coreFormEventMessage,
    });

    const body = h.div.class("relative flex min-h-0 flex-1").children(
      // Section rail and search, as apps/web's SettingsSidebarNav draws them.
      SettingsNav(h, {
        props: {
          navSection,
          availability,
          mcpIssues: mcpIssuesOf(h.props, h.queries.connectedConfigs),
        },
        onEmit: (event) => {
          switch (event._tag) {
            case "SelectedSection":
              return SettingsMessage.SelectedSection({ section: event.section });
            case "IndicatedSection":
              return SettingsMessage.IndicatedSection({ section: event.section });
            case "PickedSearchResult":
              return SettingsMessage.JumpedToSearchResult({
                section: event.section,
                targetId: event.targetId,
              });
            case "OpenedMcpIssue":
              return SettingsMessage.OpenedMcpIssue({ environmentId: event.environmentId });
            case "TypedHiddenSettingsPhrase":
              return SettingsMessage.UnlockedHiddenSettings();
          }
        },
      }),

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
            RevealSettingsTarget({
              // With one environment the clients list and the settings are its own sections.
              targetId: showsClients
                ? model.scrollTarget
                : (ONE_ENVIRONMENT_TARGETS[model.scrollTarget] ?? model.scrollTarget),
            }).pipe(Mount.map((targetId) => SettingsMessage.RevealedScrollTarget({ targetId }))),
          )
          .children(
            h.div.class("flex w-full flex-col").children(
              showScope ||
                targetNotice !== null ||
                accessBar !== null ||
                model.error ||
                model.statusMessage
                ? Settings.Page(h, {
                    width: noticePage ? undefined : settingsSectionWidth(activeSection),
                    ...(noticePage
                      ? {}
                      : settingsScopeSpacing(
                          activeSection,
                          (h.props.projectScope ?? null) !== null,
                        )),
                  }).children(
                    accessBar,
                    !showScope
                      ? null
                      : CoreScopeSentenceView(h, {
                          props: {
                            projects: h.props.projects,
                            project: h.props.projectScope ?? null,
                            checkout: model.checkoutScope,
                            favicons: model.favicons,
                            environments: scopeEnvironments,
                            primaryEnvironmentId:
                              (h.props.environments ?? []).find((env) => env.primary)
                                ?.environmentId ??
                              h.props.serverSummary?.environmentId ??
                              null,
                            environment:
                              offlineScopeOf(h.props)?.environmentId ??
                              scopedEnvironmentOf(h.props),
                            singleEnvironment: SINGLE_ENVIRONMENT_SECTIONS.has(activeSection),
                            openMenu: model.scopeMenu,
                            pinShortcut: shortcutLabelForCommand("thread.pin", {
                              keybindings: keybindingsOf(h.queries.config),
                            }),
                            keybindings: keybindingsOf(h.queries.config),
                          },
                          onEmit: (event) => {
                            switch (event._tag) {
                              case "OpenedMenu":
                                return SettingsMessage.OpenedScopeMenu({ menu: event.menu });
                              case "ClosedMenu":
                                return SettingsMessage.ClosedScopeMenu();
                              case "PickedProject":
                                return SettingsMessage.PickedScopeProject({
                                  project: event.project,
                                });
                              case "PickedEnvironment":
                                return SettingsMessage.SelectedEnvironment({
                                  environmentId: event.environmentId,
                                });
                              case "PickedCheckout":
                                return SettingsMessage.PickedScopeCheckout({
                                  checkout: event.checkout,
                                });
                              case "PressedPinEnvironment":
                                return SettingsMessage.PressedPinScopeEnvironment({
                                  environmentId: event.environmentId,
                                  pinned: event.pinned,
                                });
                            }
                          },
                        }),
                    model.error
                      ? Alert(h, { variant: "error" }).children(resolveCopy(m, model.error))
                      : null,
                    model.statusMessage
                      ? Alert(h, { variant: "success" }).children(
                          resolveCopy(m, model.statusMessage),
                        )
                      : null,
                    targetNotice,
                    offlineNotice,
                  )
                : null,
              targetNotice !== null || offlineNotice !== null
                ? null
                : accessGone
                  ? Settings.Page(h, { width: settingsSectionWidth(activeSection) }).children(
                      h.div
                        .class(
                          "flex flex-wrap items-center gap-3 px-3 text-sm text-muted-foreground sm:px-4",
                        )
                        .children(
                          h.p.children(m(msg("This environment is no longer available."))),
                          Button(h, {
                            size: "xs",
                            variant: "outline",
                            onPress: SettingsMessage.SelectedEnvironment({ environmentId: null }),
                          }).children(m(msg("All environments"))),
                        ),
                    )
                  : showsClients
                    ? Settings.Page(h, { width: settingsSectionWidth(activeSection) }).children(
                        AccessClientsSettings(h, {
                          props: { environmentId: null },
                          onEmit: (event) =>
                            event._tag === "OpenedRequest"
                              ? SettingsMessage.OpenedAccessRequest({
                                  environmentId: event.environmentId,
                                })
                              : event._tag === "PressedCreateLink"
                                ? SettingsMessage.OpenedAccessCreateLink({
                                    environmentId: event.environmentId,
                                  })
                                : undefined,
                        }),
                        AccessSettingsSection(h, { props: {} }),
                      )
                    : section,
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
                                msg`This will reset: ${{ settings: changedDefaults.map((label) => m(label)).join(", ") }}.`,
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
            ),
          ),
      ),
    );
    return body;
  },
}).pipe(
  Component.provide([
    RestoreDeviceDefaults.layer,
    UnlockHiddenSettings.layer,
    OpenWelcomeSetup.layer,
    PrefetchSettingsSection.layer,
    SetEnvironmentPinned.layer,
  ]),
);

/** apps/web's keepOrder: `items` in `order`, any it does not name after, in their own order. */
const keepScopeOrder = <T extends { readonly environmentId: EnvironmentId }>(
  items: ReadonlyArray<T>,
  order: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<T> => {
  const rank = new Map(order.map((id, index) => [id, index]));
  return items
    .map((item, index) => ({ item, rank: rank.get(item.environmentId) ?? order.length + index }))
    .toSorted((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
};

/**
 * The server's settings pages read and write the chosen environment. Sections that act on one
 * environment and those that span all of them have different scopes, so only this content
 * remounts when moving between them; the dialog around it stays.
 */
const SettingsContent = Component.provide(SettingsViewBase, {
  key: scopeKeyOf,
  layer: scopeLayer,
});

const PendingJump = Schema.Struct({
  seq: Schema.Number,
  targetId: Schema.String,
  checkout: Schema.NullOr(Schema.String),
  environmentId: Schema.NullOr(EnvironmentId),
});

const SettingsDialogMessage = UiSchema.TaggedEnum({
  RequestedCloseDialog: {},
  ReportedScopedJump: {
    environmentId: Schema.NullOr(EnvironmentId),
    targetId: Schema.String,
    checkout: Schema.NullOr(Schema.String),
  },
  SettledClosedDialog: {},
  ReportedContentEvent: { event: SettingsEvents },
});
type SettingsDialogMessage = typeof SettingsDialogMessage.Type;

const contentMessage = (event: SettingsContentEvents): SettingsDialogMessage =>
  event._tag === "RequestedClose"
    ? SettingsDialogMessage.RequestedCloseDialog()
    : event._tag === "RequestedScopedJump"
      ? SettingsDialogMessage.ReportedScopedJump({
          environmentId: event.environmentId,
          targetId: event.targetId,
          checkout: event.checkout,
        })
      : SettingsDialogMessage.ReportedContentEvent({ event });

// apps/web's AppRouteModal: a full-window dialog that a backdrop press, Escape or the close
// button dismisses, closing with the popup's fade before the route changes.
const SettingsViewDialog = Html.component({
  name: "SettingsView",
  props: SettingsProps,
  model: Schema.Struct({
    /** The dialog plays its exit before App leaves the route. */
    closing: Schema.Boolean,
    /** A scope notice's target, handed to the content as a jump until it reports it. */
    pendingJump: Schema.NullOr(PendingJump),
    /** How many notice jumps were handed over, so each has its own seq. */
    noticeJumps: Schema.Number,
  }),
  message: SettingsDialogMessage,
  events: SettingsEvents,
  reads: { i18n: I18n },
}).make({
  init: () => ({ closing: false, pendingJump: null, noticeJumps: 0 }),
  update: {
    RequestedCloseDialog: ($) => $.evolve({ closing: true }),
    SettledClosedDialog: ($) => $.emit(SettingsEvents.RequestedBack()),
    // Negative, so it never matches one of App's jumps.
    ReportedScopedJump: ($, { environmentId, targetId, checkout }) =>
      $.evolve({
        noticeJumps: $.model.noticeJumps + 1,
        pendingJump: { seq: -($.model.noticeJumps + 1), targetId, checkout, environmentId },
      }).emit(SettingsEvents.SelectedEnvironment({ environmentId })),
    ReportedContentEvent: ($, { event }) =>
      event._tag === "HandledJump" && event.seq < 0
        ? $.model.pendingJump?.seq === event.seq
          ? $.evolve({ pendingJump: null })
          : $
        : $.emit(event),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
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
                  .attr("style", appModalTitlebarInsets())
                  .class(
                    "fixed inset-0 z-50 flex items-center justify-center sm:p-6 sm:pt-(--app-modal-sm-top) lg:p-10 lg:pt-(--app-modal-lg-top)",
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
                        .onMount(SearchShortcut({}))
                        .class(
                          "relative flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground outline-none transition-[opacity,scale] duration-150 ease-out data-ending-style:scale-[0.985] data-ending-style:opacity-0 data-starting-style:scale-[0.985] data-starting-style:opacity-0 sm:max-h-[60rem] sm:max-w-[80rem] sm:rounded-2xl sm:border sm:border-border sm:shadow-2xl/40",
                        ),
                    ),
                  )
                  .children(
                    SettingsContent(h, {
                      props:
                        model.pendingJump === null
                          ? h.props
                          : { ...h.props, jump: model.pendingJump },
                      onEmit: contentMessage,
                    }),
                  ),
              ),
          ) ?? null,
        ),
    });
  },
});

/**
 * The content's queries route by `environmentId`, so their Layers are built here, above the
 * content's keyed environment provide, where the primary's services are the root's own.
 */
export const SettingsView = SettingsViewDialog.pipe(
  Component.provide(
    Layer.mergeAll(
      LiveClientSettings.layer,
      LiveTheme.layer,
      LiveDevicePreferences.layer,
      LiveServerConfig.layer,
      LiveShells.layer,
      GetManagedTunnel.layer,
    ),
  ),
);
