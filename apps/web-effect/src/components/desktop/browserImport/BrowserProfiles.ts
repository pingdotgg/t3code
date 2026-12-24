import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  BROWSER_PROFILE_MAX_COUNT,
  BROWSER_PROFILE_NAME_MAX_LENGTH,
  findBrowserProfile,
  isBuiltInBrowserProfileId,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";
import { BrowserImportSource } from "@t3tools/contracts/browserImport";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { EllipsisVertical, Plus } from "lucide";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as Environments from "../../../services/Environments.ts";
import * as ServerConfig from "../../../services/ServerConfig.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import {
  Badge,
  Button,
  Dialog,
  Input,
  LucideIcon,
  Menu,
  Settings,
  Toast,
} from "../../../ui/index.ts";
import {
  BrowserProfileChange,
  ClearBrowserProfileData,
  ListBrowserImportSources,
  SaveBrowserProfiles,
} from "./browserImport.ts";
import { BrowserImportWizard } from "./BrowserImportWizard.ts";

// apps/web's BrowserProfilesSetting in the desktop app: add, rename, set default, clear, remove
// and import a browser's cookies into a profile.

const Profile = Schema.Struct({ id: Schema.String, name: Schema.String });
type Profile = typeof Profile.Type;

const BrowserProfilesProps = Schema.Struct({
  /** The default profile is a device preference, which a project cannot override. */
  defaultProfileReadOnly: Schema.Boolean,
});

const PrimaryEnvironment = Schema.Struct({ environmentId: EnvironmentId, name: Schema.String });

const BrowserProfilesModel = Schema.Struct({
  /** Null until client settings load. */
  profiles: Schema.NullOr(Schema.Array(Profile)),
  userProfileCount: Schema.Number,
  defaultProfileId: Schema.String,
  sources: Schema.NullOr(Schema.Array(BrowserImportSource)),
  addMenuOpen: Schema.Boolean,
  rowMenu: Schema.NullOr(Schema.String),
  renaming: Schema.NullOr(Schema.Struct({ id: Schema.String, value: Schema.String })),
  importing: Schema.NullOr(
    Schema.Struct({ source: BrowserImportSource, environment: PrimaryEnvironment }),
  ),
  pendingRemoval: Schema.NullOr(Profile),
  removing: Schema.Boolean,
  removalError: Schema.NullOr(Schema.String),
  pendingClear: Schema.NullOr(Profile),
  policy: Schema.NullOr(ManagedPolicySummary),
  serverBrowser: Schema.Boolean,
  environmentsReady: Schema.Boolean,
  environmentCount: Schema.Number,
  primary: Schema.NullOr(PrimaryEnvironment),
});
type BrowserProfilesModel = typeof BrowserProfilesModel.Type;

const BrowserProfilesMessage = UiSchema.TaggedEnum({
  ReceivedProfiles: {
    profiles: Schema.Array(Profile),
    userProfileCount: Schema.Number,
    defaultProfileId: Schema.String,
  },
  ReceivedPrimaryConfig: {
    policy: Schema.NullOr(ManagedPolicySummary),
    serverBrowser: Schema.Boolean,
  },
  ReceivedEnvironments: { count: Schema.Number, primary: Schema.NullOr(PrimaryEnvironment) },
  RequestedOpenAddMenu: {},
  RequestedCloseAddMenu: {},
  PickedAddMenuItem: { value: Schema.String },
  CompletedListSources: { sources: Schema.Array(BrowserImportSource) },
  RequestedOpenRowMenu: { id: Schema.String },
  RequestedCloseRowMenu: {},
  PickedRowMenuItem: { profile: Profile, value: Schema.String },
  UpdatedRenameDraft: { id: Schema.String, value: Schema.String },
  BlurredRenameInput: {},
  RequestedCloseRemoval: {},
  PressedConfirmRemoval: {},
  CompletedClearForRemoval: { ok: Schema.Boolean },
  RequestedCloseClear: {},
  PressedConfirmClear: {},
  CompletedClear: { profile: Profile, ok: Schema.Boolean },
  ClosedImportWizard: {},
  RefreshedImportSources: { sources: Schema.Array(BrowserImportSource) },
});
type BrowserProfilesMessage = typeof BrowserProfilesMessage.Type;

const GENERIC_LOCAL_LABELS = new Set(["local", "local environment"]);

const removalAvailable = (model: BrowserProfilesModel) =>
  model.environmentsReady && model.environmentCount > 0;

const save = (change: BrowserProfileChange) => SaveBrowserProfiles.make({ change });

const clearToast = (profile: Profile, ok: boolean, m: M) =>
  Toast.add({
    id: `browser-profile-clear:${profile.id}`,
    variant: ok ? "success" : "error",
    title: ok
      ? m(msg`Cleared ${{ name: profile.name }}'s cookies and cache`)
      : m(msg`Could not clear ${{ name: profile.name }}'s data`),
  });

const importableSources = (sources: ReadonlyArray<BrowserImportSource>) =>
  sources.filter(
    (source) =>
      source.unavailable !== "notInstalled" && source.unavailable !== "unsupportedPlatform",
  );

type H = Html.H<BrowserProfilesMessage>;

const AddProfileMenu = (h: H, model: BrowserProfilesModel, m: M) => {
  const hydrated = model.profiles !== null;
  const atLimit = model.userProfileCount >= BROWSER_PROFILE_MAX_COUNT;
  const denial = managedCapabilityDenial(model.policy ?? undefined, "browserCookieImport", m);
  const sources = model.sources === null ? null : importableSources(model.sources);
  const notes =
    denial !== undefined
      ? [{ value: "note:denied", label: denial }]
      : sources === null
        ? [{ value: "note:looking", label: m(msg("Looking for browsers…")) }]
        : sources.length === 0
          ? [{ value: "note:none", label: m(msg("No supported browsers found")) }]
          : [];
  const sourceItems =
    denial !== undefined || sources === null
      ? []
      : sources.map((source) => ({
          value: `source:${source.id}`,
          label: source.name,
          disabled: !hydrated || model.primary === null,
        }));
  const items = [
    { value: "blank", label: m(msg("Blank profile")), disabled: !hydrated || atLimit },
    ...(atLimit
      ? [{ value: "note:limit", label: m(msg("You’ve reached the profile limit")), disabled: true }]
      : []),
    ...notes.map((note) => ({ ...note, disabled: true })),
    ...sourceItems,
    ...(sourceItems.length > 0 && model.primary === null
      ? [
          {
            value: "note:connect",
            label: m(msg("Connect to an environment to import cookies")),
            disabled: true,
          },
        ]
      : []),
  ];
  return Menu.Root(h, {
    key: "add-profile",
    props: { open: model.addMenuOpen, items, side: "bottom", align: "end" },
    onEmit: Menu.events(h, {
      onOpen: () => BrowserProfilesMessage.RequestedOpenAddMenu(),
      onClose: () => BrowserProfilesMessage.RequestedCloseAddMenu(),
      onPick: (value) => BrowserProfilesMessage.PickedAddMenuItem({ value }),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "outline",
          size: "sm",
          disabled: !hydrated,
          element: menu.trigger({ element: h.button }),
        }).children(LucideIcon(h, Plus), m(msg("Add profile"))),
        Menu.Popup(h, menu).children(
          items.flatMap((item, index) => [
            ...(index === 1 + (atLimit ? 1 : 0)
              ? [
                  Menu.Separator(h, menu).key("separator"),
                  Menu.GroupLabel(h, menu, { group: "import" })
                    ?.key("import-label")
                    .children(m(msg("Import from"))) ?? null,
                ]
              : []),
            Menu.Item(h, menu, { value: item.value }).key(item.value).children(item.label),
          ]),
        ),
      ),
  });
};

const RowMenu = (
  h: H,
  model: BrowserProfilesModel,
  profile: Profile,
  options: { readonly isDefault: boolean; readonly defaultReadOnly: boolean },
  m: M,
) => {
  const { isDefault } = options;
  const hydrated = model.profiles !== null;
  const available = removalAvailable(model);
  const items = [
    {
      value: "default",
      label: m(msg("Set as default")),
      disabled: !hydrated || isDefault || options.defaultReadOnly,
    },
    { value: "clear", label: m(msg("Clear cookies and cache")), disabled: !hydrated || !available },
    ...(isBuiltInBrowserProfileId(profile.id)
      ? []
      : [
          {
            value: "remove",
            label: m(msg("Remove profile and data")),
            disabled: !hydrated || !available,
          },
        ]),
    ...(available
      ? []
      : [
          {
            value: "note",
            label: model.environmentsReady
              ? m(msg("Connect to an environment to clear profile data"))
              : m(msg("Checking environments…")),
            disabled: true,
          },
        ]),
  ];
  return Menu.Root(h, {
    key: `profile-menu:${profile.id}`,
    props: { open: model.rowMenu === profile.id, items, side: "bottom", align: "end" },
    onEmit: Menu.events(h, {
      onOpen: () => BrowserProfilesMessage.RequestedOpenRowMenu({ id: profile.id }),
      onClose: () => BrowserProfilesMessage.RequestedCloseRowMenu(),
      onPick: (value) => BrowserProfilesMessage.PickedRowMenuItem({ profile, value }),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          disabled: !hydrated,
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", m(msg`${{ name: profile.name }} options`))
          .children(LucideIcon(h, EllipsisVertical)),
        Menu.Popup(h, menu).children(
          items.flatMap((item) => [
            item.value === "note" ? Menu.Separator(h, menu).key("separator") : null,
            Menu.Item(h, menu, {
              value: item.value,
              variant: item.value === "remove" ? "destructive" : "default",
            })
              .key(item.value)
              .children(item.label),
          ]),
        ),
      ),
  });
};

const ConfirmDialog = (
  h: H,
  options: {
    readonly key: string;
    readonly title: string;
    readonly description: string;
    readonly notes: ReadonlyArray<{ readonly text: string; readonly error: boolean }>;
    readonly confirm: string;
    readonly busy: boolean;
    readonly disabled: boolean;
    readonly onClose: BrowserProfilesMessage;
    readonly onConfirm: BrowserProfilesMessage;
    readonly m: M;
  },
) =>
  Dialog.AlertRoot(h, {
    key: options.key,
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => (options.busy ? undefined : options.onClose) }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(options.title),
            Dialog.Description(h, dialog).children(options.description),
            ...options.notes.map((note) =>
              h.p
                .attr("aria-live", note.error ? "polite" : undefined)
                .class(note.error ? "text-sm text-destructive" : "text-sm text-muted-foreground")
                .children(note.text),
            ),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              disabled: options.busy,
              onPress: options.onClose,
            }).children(options.m(msg("Cancel"))),
            Button(h, {
              variant: "destructive",
              disabled: options.busy || options.disabled,
              onPress: options.onConfirm,
            }).children(options.confirm),
          ),
        ],
      }),
  });

export const BrowserProfiles = Html.component({
  name: "BrowserProfiles",
  props: BrowserProfilesProps,
  model: BrowserProfilesModel,
  message: BrowserProfilesMessage,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: (): BrowserProfilesModel => ({
      profiles: null,
      userProfileCount: 0,
      defaultProfileId: "default",
      sources: null,
      addMenuOpen: false,
      rowMenu: null,
      renaming: null,
      importing: null,
      pendingRemoval: null,
      removing: false,
      removalError: null,
      pendingClear: null,
      policy: null,
      serverBrowser: false,
      environmentsReady: false,
      environmentCount: 0,
      primary: null,
    }),
    subscriptions: () => [
      Subscription.make(
        "browser-profiles-settings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.clientSettings.pipe(
              Stream.map((settings) => {
                const profiles = resolveBrowserProfiles(settings.browserProfiles).filter(
                  (profile) => profile.kind !== "incognito",
                );
                return BrowserProfilesMessage.ReceivedProfiles({
                  profiles: profiles.map(({ id, name }) => ({ id, name })),
                  userProfileCount: settings.browserProfiles.length,
                  defaultProfileId:
                    findBrowserProfile(profiles, settings.browserDefaultProfileId)?.id ?? "default",
                });
              }),
            ),
          ),
        ),
      ),
      // Cookie import runs on this desktop, whose policy the primary environment reports.
      Subscription.make(
        "browser-profiles-primary-config",
        Stream.unwrap(
          Effect.map(ServerConfig.ServerConfig, (server) =>
            server.config.pipe(
              Stream.map((config) =>
                BrowserProfilesMessage.ReceivedPrimaryConfig({
                  policy: config.managedPolicy ?? null,
                  serverBrowser: config.environment.capabilities.serverBrowser === true,
                }),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "browser-profiles-environments",
        Stream.unwrap(
          Effect.map(Environments.Environments, (environments) =>
            environments.entries.pipe(
              Stream.map((entries) => {
                const primary = entries.find((entry) => entry.primary) ?? null;
                const label = primary?.label.trim() ?? "";
                return BrowserProfilesMessage.ReceivedEnvironments({
                  count: entries.length,
                  primary:
                    primary === null
                      ? null
                      : {
                          environmentId: primary.environmentId,
                          // apps/web's resolveEnvironmentOptionLabel for the primary.
                          name:
                            label === "" || GENERIC_LOCAL_LABELS.has(label.toLowerCase())
                              ? ""
                              : label,
                        },
                });
              }),
            ),
          ),
        ),
      ),
    ],
    update: {
      ReceivedProfiles: ($, payload) => $.evolve(payload),
      ReceivedPrimaryConfig: ($, payload) => $.evolve(payload),
      ReceivedEnvironments: ($, { count, primary }) =>
        $.evolve({ environmentsReady: true, environmentCount: count, primary }),
      RequestedOpenAddMenu: ($) =>
        $.evolve({ addMenuOpen: true }).run(
          ListBrowserImportSources.make().pipe(
            Command.map((sources) => BrowserProfilesMessage.CompletedListSources({ sources })),
          ),
        ),
      RequestedCloseAddMenu: ($) => $.evolve({ addMenuOpen: false }),
      CompletedListSources: ($, { sources }) => $.evolve({ sources }),
      RefreshedImportSources: ($, { sources }) => $.evolve({ sources }),
      PickedAddMenuItem: ($, { value }) => {
        const step = $.evolve({ addMenuOpen: false });
        const m = messagesFor($.reads.i18n.locale);
        if (value === "blank") {
          return $.model.profiles === null || $.model.userProfileCount >= BROWSER_PROFILE_MAX_COUNT
            ? step
            : step.run(save({ _tag: "Create", baseName: m(msg("New profile")) }));
        }
        const source = $.model.sources?.find((candidate) => `source:${candidate.id}` === value);
        const primary = $.model.primary;
        if (source === undefined || primary === null || $.model.profiles === null) return step;
        return step.evolve({
          importing: {
            source,
            environment: { ...primary, name: primary.name || m(msg("This device")) },
          },
        });
      },
      ClosedImportWizard: ($) => $.evolve({ importing: null }),
      RequestedOpenRowMenu: ($, { id }) => $.evolve({ rowMenu: id }),
      RequestedCloseRowMenu: ($) => $.evolve({ rowMenu: null }),
      PickedRowMenuItem: ($, { profile, value }) => {
        const step = $.evolve({ rowMenu: null });
        if ($.model.profiles === null) return step;
        if (value === "default") {
          return $.props.defaultProfileReadOnly
            ? step
            : step.run(save({ _tag: "SetDefault", id: profile.id }));
        }
        if (value === "remove") return step.evolve({ pendingRemoval: profile, removalError: null });
        if (value !== "clear") return step;
        if (!removalAvailable($.model)) {
          const m = messagesFor($.reads.i18n.locale);
          return step.send(
            Toast.Owner,
            Toast.add({
              id: `browser-profile-clear:${profile.id}`,
              variant: "error",
              title: m(msg`Could not clear ${{ name: profile.name }}'s data`),
              description: m(msg("You're not connected to a server yet.")),
            }),
          );
        }
        // Server browser tabs close when their profile clears, so that asks first.
        return $.model.serverBrowser
          ? step.evolve({ pendingClear: profile })
          : step.run(
              ClearBrowserProfileData.make({ profileId: profile.id }).pipe(
                Command.map((ok) => BrowserProfilesMessage.CompletedClear({ profile, ok })),
              ),
            );
      },
      RequestedCloseClear: ($) => $.evolve({ pendingClear: null }),
      PressedConfirmClear: ($) => {
        const profile = $.model.pendingClear;
        return profile === null
          ? $.model
          : $.evolve({ pendingClear: null }).run(
              ClearBrowserProfileData.make({ profileId: profile.id }).pipe(
                Command.map((ok) => BrowserProfilesMessage.CompletedClear({ profile, ok })),
              ),
            );
      },
      CompletedClear: ($, { profile, ok }) =>
        $.send(Toast.Owner, clearToast(profile, ok, messagesFor($.reads.i18n.locale))),
      RequestedCloseRemoval: ($) =>
        $.model.removing ? $.model : $.evolve({ pendingRemoval: null, removalError: null }),
      PressedConfirmRemoval: ($) => {
        const profile = $.model.pendingRemoval;
        if (profile === null || $.model.removing || $.model.profiles === null) return $.model;
        if (!removalAvailable($.model)) {
          return $.evolve({
            removalError: messagesFor($.reads.i18n.locale)(
              msg("Connect to an environment before removing this profile."),
            ),
          });
        }
        return $.evolve({ removing: true, removalError: null }).run(
          ClearBrowserProfileData.make({ profileId: profile.id }).pipe(
            Command.map((ok) => BrowserProfilesMessage.CompletedClearForRemoval({ ok })),
          ),
        );
      },
      CompletedClearForRemoval: ($, { ok }) => {
        const profile = $.model.pendingRemoval;
        if (!ok || profile === null) {
          return $.evolve({
            removing: false,
            removalError: messagesFor($.reads.i18n.locale)(
              msg("Profile data could not be deleted. Try again."),
            ),
          });
        }
        return $.evolve({ removing: false, pendingRemoval: null }).run(
          save({ _tag: "Remove", id: profile.id }),
        );
      },
      UpdatedRenameDraft: ($, { id, value }) =>
        $.evolve({ renaming: { id, value: value.slice(0, BROWSER_PROFILE_NAME_MAX_LENGTH) } }),
      BlurredRenameInput: ($) => {
        const renaming = $.model.renaming;
        if (renaming === null) return $.model;
        const step = $.evolve({ renaming: null });
        return renaming.value.trim() === ""
          ? step
          : step.run(save({ _tag: "Rename", id: renaming.id, name: renaming.value }));
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const profiles = model.profiles ?? [{ id: "default", name: m(msg("Default")) }];
      const hydrated = model.profiles !== null;
      const available = removalAvailable(model);
      return h.div.class("contents").children(
        Settings.Row(h, {
          id: "browser-profiles",
          title: m(msg("Browser profiles")),
          description: m(
            msg(
              "Profiles separate cookies and logins. Incognito data is cleared when the app closes.",
            ),
          ),
          control: AddProfileMenu(h, model, m),
          children: [
            h.div.class("mt-2 mb-2 overflow-hidden rounded-lg border border-border/60").children(
              profiles.map((profile, index) => {
                const isDefault = profile.id === model.defaultProfileId;
                return h.div
                  .key(profile.id)
                  .class(
                    "flex items-center gap-3 px-3 py-2",
                    index > 0 ? "border-t border-border/60" : "",
                  )
                  .children(
                    h.span.class("flex min-w-0 flex-1 items-center gap-2").children(
                      isBuiltInBrowserProfileId(profile.id)
                        ? h.span
                            .class("truncate text-sm text-foreground", hydrated ? "" : "opacity-64")
                            .children(profile.name)
                        : Input(h, {
                            size: "sm",
                            disabled: !hydrated,
                            value:
                              model.renaming?.id === profile.id
                                ? model.renaming.value
                                : profile.name,
                            onUpdate: (value) =>
                              BrowserProfilesMessage.UpdatedRenameDraft({ id: profile.id, value }),
                          })
                            .attr("aria-label", m(msg`Rename ${{ name: profile.name }}`))
                            .attr("maxlength", String(BROWSER_PROFILE_NAME_MAX_LENGTH))
                            .class("w-full max-w-56")
                            .on("blur", BrowserProfilesMessage.BlurredRenameInput())
                            .on("keydown", ({ key }) =>
                              key === "Enter"
                                ? BrowserProfilesMessage.BlurredRenameInput()
                                : undefined,
                            ),
                      isDefault
                        ? h.span
                            .class("flex", hydrated ? "" : "opacity-64")
                            .children(
                              Badge(h, { variant: "default" }).children(
                                m(msg({ context: "default browser profile badge" })`Default`),
                              ),
                            )
                        : null,
                    ),
                    RowMenu(
                      h,
                      model,
                      profile,
                      { isDefault, defaultReadOnly: h.props.defaultProfileReadOnly },
                      m,
                    ),
                  );
              }),
            ),
          ],
        }),
        model.pendingRemoval === null
          ? null
          : ConfirmDialog(h, {
              key: "remove-profile",
              title: m(msg`Remove “${{ name: model.pendingRemoval.name }}”?`),
              description: m(
                msg(
                  "Its cookies and logins are deleted. Desktop tabs already open in this profile stay open until you close them; server browser tabs close now.",
                ),
              ),
              notes: [
                ...(model.removalError === null ? [] : [{ text: model.removalError, error: true }]),
                ...(available
                  ? []
                  : [
                      {
                        text: m(
                          msg("Connect to an environment to remove this profile and its data."),
                        ),
                        error: false,
                      },
                    ]),
              ],
              confirm: model.removing ? m(msg("Removing…")) : m(msg("Remove profile")),
              busy: model.removing,
              disabled: !hydrated || !available,
              onClose: BrowserProfilesMessage.RequestedCloseRemoval(),
              onConfirm: BrowserProfilesMessage.PressedConfirmRemoval(),
              m,
            }),
        model.pendingClear === null
          ? null
          : ConfirmDialog(h, {
              key: "clear-profile",
              title: m(msg`Clear “${{ name: model.pendingClear.name }}”’s cookies and cache?`),
              description: m(
                msg(
                  "You are signed out of its sites. Server browser tabs open in this profile close now.",
                ),
              ),
              notes: [],
              confirm: m(msg("Clear data")),
              busy: false,
              disabled: false,
              onClose: BrowserProfilesMessage.RequestedCloseClear(),
              onConfirm: BrowserProfilesMessage.PressedConfirmClear(),
              m,
            }),
        model.importing === null
          ? null
          : BrowserImportWizard(h, {
              key: model.importing.source.id,
              props: {
                source: model.importing.source,
                environmentId: model.importing.environment.environmentId,
                destinationEnvironmentName: model.importing.environment.name,
                targetProfiles: profiles,
                canCreateProfile: hydrated && model.userProfileCount < BROWSER_PROFILE_MAX_COUNT,
              },
              onEmit: {
                RequestedClose: () => BrowserProfilesMessage.ClosedImportWizard(),
                RefreshedSources: ({ sources }) =>
                  BrowserProfilesMessage.RefreshedImportSources({ sources }),
              },
            }),
      );
    },
  })
  .pipe(
    Component.provide([
      ListBrowserImportSources.layer,
      SaveBrowserProfiles.layer,
      ClearBrowserProfileData.layer,
    ]),
  );
