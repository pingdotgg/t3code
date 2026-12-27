import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Subscription from "effect/ui/Subscription";
import * as Html from "effect/ui/html/Html";
import {
  type AccessEnvironment,
  permissionRows,
  permissionsSummary,
} from "@t3tools/client-runtime/access-matrix";
import {
  ACCESS_SETTINGS,
  type AccessSettingId,
  accessSettingPresence,
  accessSettingTarget,
  type AccessSettingsEnvironment,
  isAccessSettingSaving,
  tunnelOffQuestion,
  tunnelProblems,
} from "@t3tools/client-runtime/access-settings";
import {
  environmentWriteFailure,
  matrixState,
  matrixStateLabel,
} from "@t3tools/client-runtime/environment-matrix";
import { MarkedText, resolveMarkedText } from "@t3tools/client-runtime/errors";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { AuthRelayReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Clock from "effect/Clock";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { CloudConfigured } from "../../cloud/publicConfig.ts";
import { isManagedTunnelActive } from "@t3tools/client-runtime/t3-connect-state";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  AccessMember,
  GetAccessAcrossEnvironments,
} from "../../queries/settings/GetAccessAcrossEnvironments.ts";
import {
  AccessSettingsMember,
  CloudLinkRead,
  GetAccessSettings,
  GetCloudLinkStates,
} from "../../queries/settings/GetAccessSettings.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import {
  Button,
  ConfirmDialog,
  Dialog,
  Settings,
  Spinner,
  Switch,
  Table,
  Toast,
} from "../../ui/index.ts";
import {
  CloudLinkTag,
  cloudAuthSubscription,
  OpenCloudSignIn,
} from "../cloud/t3ConnectCommands.ts";
import {
  AccessSettingId as AccessSettingIdSchema,
  AccessSettingRetries,
  accessSettingRetryToastId,
  parseAccessSettingRetryToastId,
} from "./accessSettingRetry.ts";

/** The settings search target of the switches that write to every environment at once. */
export const ACCESS_SETTINGS_SECTION_ID = "access-settings";

const SaveTarget = Schema.Struct({ environmentId: EnvironmentId, throughTunnel: Schema.Boolean });

const SaveResult = Schema.Struct({
  saved: Schema.Array(EnvironmentId),
  failed: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, reason: MarkedText })),
});

const OUT_OF_TUNNELS: MarkedText = [msg("Your T3 Connect account is out of tunnels.")];
const UNREAD: MarkedText = [msg("Wait until the current T3 Connect settings can be read.")];

/** apps/web's createAccessSettingWriter: one write per environment, all at once. */
class SaveAccessSetting extends Command.Service<SaveAccessSetting>()(
  "settings/AccessSettingsSection/SaveAccessSetting",
  {
    args: { id: AccessSettingIdSchema, on: Schema.Boolean, targets: Schema.Array(SaveTarget) },
    success: SaveResult,
    // A link write sends the settings it doesn't change too, so each waits for the one before.
    mode: "queue",
    invalidates: () => [CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      const context = yield* Effect.context<
        EnvironmentServices.EnvironmentServices | SettingsAgentsApi.SettingsAgentsApi
      >();
      const saveSetting = (environmentId: EnvironmentId, id: "approval" | "preview", on: boolean) =>
        EnvironmentServices.inEnvironment(environmentId)(
          Effect.flatMap(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) =>
            api.saveServerSettings(
              id === "approval"
                ? { requireConnectDeviceApproval: on }
                : { enablePreviewTunnel: on },
            ),
          ),
        ).pipe(
          Effect.provideContext(context),
          Effect.as(null),
          Effect.catch((error) =>
            Effect.succeed<MarkedText>([SettingsAgentsApi.settingsAgentsErrorText(error)]),
          ),
        );
      const saveLink = Effect.fn("SaveAccessSetting.saveLink")(function* (
        environmentId: EnvironmentId,
        id: "tunnel" | "activity" | "webhooks",
        on: boolean,
        throughTunnel: boolean,
      ) {
        // Read again first, so the write can't put back what another device changed.
        const link = Option.getOrNull(yield* connect.linkState(environmentId).pipe(Effect.option));
        if (link === null) return UNREAD;
        const discovered = Option.getOrNull(yield* Stream.runHead(connect.discovery));
        const kind = discovered?.environments.get(environmentId)?.environment.endpoint.providerKind;
        const outcome = yield* connect.reconcile(environmentId, {
          managedTunnel: id === "tunnel" ? on : isManagedTunnelActive(link, kind),
          publish: id === "activity" ? on : link.publishAgentActivity,
          ...(id === "webhooks" ? { holdWebhooksWhileOffline: on } : {}),
          throughTunnel: id === "tunnel" && !on && throughTunnel,
        });
        if (outcome.ok) return null;
        if (outcome.tunnelLimit !== null) return OUT_OF_TUNNELS;
        return outcome.reason ?? outcome.error ?? [msg("Could not update T3 Connect access.")];
      });
      return ({ id, on, targets }) =>
        Effect.forEach(
          targets,
          ({ environmentId, throughTunnel }) =>
            Effect.map(
              id === "approval" || id === "preview"
                ? saveSetting(environmentId, id, on)
                : saveLink(environmentId, id, on, throughTunnel),
              (reason) => ({ environmentId, reason }),
            ),
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map((results) => ({
            saved: results.flatMap(({ environmentId, reason }) =>
              reason === null ? [environmentId] : [],
            ),
            failed: results.flatMap(({ environmentId, reason }) =>
              reason === null ? [] : [{ environmentId, reason }],
            ),
          })),
        );
    }),
  );
}

/** Reads every link again; one that failed shows its row until it answers. */
class RetryLinks extends Command.Service<RetryLinks>()(
  "settings/AccessSettingsSection/RetryLinks",
  { invalidates: () => [CloudLinkTag] },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.void));
}

/**
 * A switch's new value, shown from the tap on. Once saved it applies only while the environment
 * still reports `settledOver`, what it reported before, so the row changes once and not twice.
 */
const PendingChange = Schema.Struct({
  save: Schema.Number,
  id: AccessSettingIdSchema,
  environmentId: EnvironmentId,
  on: Schema.Boolean,
  saving: Schema.Boolean,
  settledOver: Schema.optional(Schema.Unknown),
});
type PendingChange = typeof PendingChange.Type;

const TunnelOff = Schema.Struct({ environmentIds: Schema.Array(EnvironmentId) });

const AccessSettingsSectionMessage = UiSchema.TaggedEnum({
  ReceivedCloudAuth: { auth: CloudAuth.CloudAuthState },
  PressedSignIn: {},
  ToggledSetting: { id: AccessSettingIdSchema, on: Schema.Boolean },
  ConfirmedTunnelOff: {},
  CancelledTunnelOff: {},
  CompletedSave: {
    save: Schema.Number,
    id: AccessSettingIdSchema,
    on: Schema.Boolean,
    result: SaveResult,
  },
  PressedRetryLinks: {},
  PressedRetrySave: { toastId: Schema.String },
  TurnedSlow: { id: AccessSettingIdSchema, at: Schema.Number },
  EndedSlow: { id: AccessSettingIdSchema },
  PressedShowPermissions: {},
  ClosedPermissions: {},
});
type Msg = typeof AccessSettingsSectionMessage.Type;
type H = Html.H<Msg>;

const AccessSettingsSectionModel = Schema.Struct({
  auth: Schema.NullOr(CloudAuth.CloudAuthState),
  pending: Schema.Array(PendingChange),
  /** Numbers each save, so a late answer settles only its own changes. */
  saves: Schema.Number,
  confirmTunnelOff: ConfirmDialog.State(TunnelOff),
  permissionsOpen: Schema.Boolean,
  /** apps/web's delayed spinner: a save still running after a moment, and when it showed. */
  slow: Schema.Array(Schema.Struct({ id: AccessSettingIdSchema, since: Schema.Number })),
});
type Model = typeof AccessSettingsSectionModel.Type;

const environmentOf = (member: AccessMember): AccessEnvironment => ({
  ...member,
  failure: member.failure === null ? null : { error: member.failure },
  retrying: false,
  approvalRequired: member.approvalRequired ?? undefined,
});

/** What a switch is read from: it is replaced when the environment reports again. */
const settingSource = (id: AccessSettingId, { config, link }: AccessSettingsEnvironment): unknown =>
  id === "approval" || id === "preview" ? (config?.settings ?? null) : link;

/** apps/web's createAccessSettingsAtom: each connected environment, with the values picked here. */
export const settingsEntries = (input: {
  readonly members: ReadonlyArray<AccessMember>;
  readonly settings: ReadonlyArray<AccessSettingsMember>;
  readonly links: AsyncResult.AsyncResult<ReadonlyArray<CloudLinkRead>, unknown>;
  readonly pending: ReadonlyArray<PendingChange>;
  readonly cloud: boolean;
  readonly resolve: Messages;
}): ReadonlyArray<AccessSettingsEnvironment> => {
  const reads = Option.getOrElse(AsyncResult.value(input.links), () => []);
  return input.members.flatMap((member): AccessSettingsEnvironment[] => {
    const reported = input.settings.find(
      ({ environmentId }) => environmentId === member.environmentId,
    );
    if (!member.online || reported === undefined) return [];
    const environment = environmentOf(member);
    const readsLink = input.cloud && member.scopes?.includes(AuthRelayReadScope) === true;
    const read = readsLink
      ? reads.find(({ environmentId }) => environmentId === member.environmentId)
      : undefined;
    const entry: AccessSettingsEnvironment = {
      environment,
      config: reported.config,
      link: read?.link ?? null,
      linkPending: readsLink && read === undefined,
      linkFailure:
        read?.failure == null
          ? null
          : {
              error: resolveMarkedText(read.failure, input.resolve),
              retrying: input.links.waiting,
            },
      relayProviderKind: reported.relayProviderKind,
      connection: reported.connection,
    };
    const picked = input.pending.flatMap((change) =>
      change.environmentId === member.environmentId &&
      (change.saving || Equal.equals(change.settledOver, settingSource(change.id, entry)))
        ? [[change.id, { on: change.on, saving: change.saving }] as const]
        : [],
    );
    return [picked.length === 0 ? entry : { ...entry, pending: new Map(picked) }];
  });
};

const DESCRIPTIONS = {
  approval: msg(
    "Devices that sign in to your T3 Connect account wait until someone already connected approves them.",
  ),
  tunnel: msg("Makes environments available to your other devices through T3 Connect."),
  preview: msg(
    "Lets other devices open an environment's local servers. Off: browser tabs stream from it instead.",
  ),
  activity: msg(
    "Sends activity to mobile notifications and Live Activities. Works without T3 Connect.",
  ),
  webhooks: msg(
    "Keeps webhook requests for up to 24 hours while an environment is offline, then delivers them.",
  ),
} as const satisfies Record<AccessSettingId, unknown>;

/** The settings search rows' titles, which the rows share. */
const TITLES = {
  approval: msg("Require approval for new devices"),
  tunnel: "T3 Connect",
  preview: msg("Preview tunnel"),
  activity: msg("Publish agent activity"),
  webhooks: msg("Hold webhooks while offline"),
} as const satisfies Record<AccessSettingId, unknown>;

const SLOW_SAVE_MS = 500;
const SLOW_MIN_VISIBLE_MS = 400;

/** Starts a save: the picked value shows at once and the writes go out. */
const startSave = (
  model: Model,
  entries: ReadonlyArray<AccessSettingsEnvironment>,
  id: AccessSettingId,
  on: boolean,
  environmentIds: ReadonlyArray<EnvironmentId>,
) => {
  const save = model.saves + 1;
  const ids = new Set(environmentIds);
  return {
    model: {
      ...model,
      saves: save,
      pending: [
        ...model.pending.filter((change) => change.id !== id || !ids.has(change.environmentId)),
        ...environmentIds.map((environmentId) => ({
          save,
          id,
          environmentId,
          on,
          saving: true,
        })),
      ],
    },
    command: SaveAccessSetting.make({
      id,
      on,
      targets: entries
        .filter(({ environment }) => ids.has(environment.environmentId))
        .map(({ environment, connection }) => ({
          environmentId: environment.environmentId,
          throughTunnel: connection.throughTunnel,
        })),
    }).pipe(
      Command.map((result) => AccessSettingsSectionMessage.CompletedSave({ save, id, on, result })),
    ),
  };
};

/** Switches that write to every environment at once, and what this client may do on each. */
export const AccessSettingsSection = Html.component({
  name: "AccessSettingsSection",
  props: Schema.Struct({}),
  model: AccessSettingsSectionModel,
  message: AccessSettingsSectionMessage,
  reads: { i18n: I18n, cloud: CloudConfigured },
  queries: {
    access: { query: GetAccessAcrossEnvironments, args: () => ({ connected: [] }) },
    settings: {
      query: GetAccessSettings,
      args: ({ queries }) => ({
        connected: Option.getOrElse(AsyncResult.value(queries.access), () => [])
          .filter(({ online }) => online)
          .map(({ environmentId }) => environmentId),
      }),
    },
    links: {
      query: GetCloudLinkStates,
      args: ({ queries, reads }) =>
        reads.cloud
          ? {
              environmentIds: Option.getOrElse(AsyncResult.value(queries.access), () => [])
                .filter(({ online, scopes }) => online && scopes?.includes(AuthRelayReadScope))
                .map(({ environmentId }) => environmentId),
            }
          : undefined,
    },
  },
  restore: (model) => ({ ...model, confirmTunnelOff: null, permissionsOpen: false, slow: [] }),
})
  .make({
    init: () => ({
      auth: null,
      pending: [],
      saves: 0,
      confirmTunnelOff: null,
      permissionsOpen: false,
      slow: [],
    }),
    subscriptions: ({ model }) => [
      cloudAuthSubscription("access-settings-auth", (auth) =>
        AccessSettingsSectionMessage.ReceivedCloudAuth({ auth }),
      ),
      Subscription.make(
        "access-settings-retries",
        Stream.unwrap(
          Effect.map(AccessSettingRetries, (retries) =>
            retries.retries.pipe(
              Stream.map((toastId) => AccessSettingsSectionMessage.PressedRetrySave({ toastId })),
            ),
          ),
        ),
      ),
      ...ACCESS_SETTINGS.map(({ id }) => {
        const saving = model.pending.some((change) => change.id === id && change.saving);
        const slow = model.slow.find((entry) => entry.id === id);
        if (saving && slow === undefined) {
          return Subscription.make("access-settings-slow", id, (id) =>
            Stream.fromEffect(
              Effect.sleep(SLOW_SAVE_MS).pipe(
                Effect.andThen(Clock.currentTimeMillis),
                Effect.map((at) => AccessSettingsSectionMessage.TurnedSlow({ id, at })),
              ),
            ),
          );
        }
        // Once shown, it stays a moment, so a save that ends just after never flashes it.
        if (!saving && slow !== undefined) {
          return Subscription.make("access-settings-unslow", id, (id) =>
            Stream.fromEffect(
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) =>
                  Effect.sleep(Math.max(0, slow.since + SLOW_MIN_VISIBLE_MS - now)),
                ),
                Effect.as(AccessSettingsSectionMessage.EndedSlow({ id })),
              ),
            ),
          );
        }
        return null;
      }),
    ],
    update: {
      ReceivedCloudAuth: ($, { auth }) => $.evolve({ auth }),
      PressedSignIn: ($) => $.run(OpenCloudSignIn.make({})),
      ToggledSetting: ($, { id, on }) => {
        const m = messagesFor($.reads.i18n.locale);
        const entries = entriesOf($.model, $.queries, $.reads.cloud, m);
        if (isAccessSettingSaving(id, entries)) return $.model;
        const state = scopedSwitch(
          entries.flatMap((entry) => accessSettingTarget(id, entry) ?? []),
          m,
        );
        const environmentIds = state.writes(on).map(({ environmentId }) => environmentId);
        if (environmentIds.length === 0) return $.model;
        const question =
          id === "tunnel" && !on
            ? tunnelOffQuestion(
                entries.filter(({ environment }) =>
                  environmentIds.includes(environment.environmentId),
                ),
                m,
              )
            : null;
        if (question !== null) {
          return $.evolve({
            confirmTunnelOff: ConfirmDialog.opened(
              {
                title: question.title,
                description: question.message,
                confirmLabel: question.confirm,
                destructive: true,
              },
              { environmentIds },
            ),
          });
        }
        const started = startSave($.model, entries, id, on, environmentIds);
        return $.evolve(started.model).run(started.command);
      },
      ConfirmedTunnelOff: ($) => {
        const confirm = $.model.confirmTunnelOff;
        if (confirm === null || !confirm.open) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        const entries = entriesOf($.model, $.queries, $.reads.cloud, m);
        const started = startSave(
          { ...$.model, confirmTunnelOff: ConfirmDialog.closed(confirm) },
          entries,
          "tunnel",
          false,
          confirm.subject.environmentIds,
        );
        return $.evolve(started.model).run(started.command);
      },
      CancelledTunnelOff: ($) =>
        $.evolve({ confirmTunnelOff: (confirm) => ConfirmDialog.closed(confirm) }),
      CompletedSave: ($, { save, id, on, result }) => {
        const m = messagesFor($.reads.i18n.locale);
        const entries = entriesOf($.model, $.queries, $.reads.cloud, m);
        const next = $.evolve({
          pending: (pending) =>
            pending.flatMap((change) => {
              if (change.save !== save) return [change];
              const entry = entries.find(
                ({ environment }) => environment.environmentId === change.environmentId,
              );
              if (entry === undefined || !result.saved.includes(change.environmentId)) return [];
              const { pending: _, ...unpicked } = entry;
              const reported = accessSettingTarget(id, unpicked);
              return reported?.on === on
                ? []
                : [{ ...change, saving: false, settledOver: settingSource(id, entry) }];
            }),
        });
        const environment = (environmentId: EnvironmentId) =>
          entries.find((entry) => entry.environment.environmentId === environmentId)
            ?.environment ?? {
            environmentId,
            label: environmentId,
            machine: "server" as const,
            online: false,
          };
        const failure = environmentWriteFailure(
          {
            saved: result.saved.map(environment),
            failed: result.failed.map(({ environmentId, reason }) => ({
              environment: environment(environmentId),
              reason: (resolve) => resolveMarkedText(reason, resolve),
            })),
          },
          m,
        );
        return failure === null
          ? next
          : next.send(
              Toast.Owner,
              Toast.add({
                id: accessSettingRetryToastId({
                  id,
                  on,
                  environmentIds: result.failed.map(({ environmentId }) => environmentId),
                }),
                variant: "error",
                title: failure.title,
                description: failure.message,
              }),
            );
      },
      PressedRetryLinks: ($) => $.run(RetryLinks.make().pipe(Command.asNoop)),
      PressedRetrySave: ($, { toastId }) => {
        const retry = parseAccessSettingRetryToastId(toastId);
        if (retry === null) return $.model;
        const closed = $.send(Toast.Owner, Toast.close(toastId));
        const m = messagesFor($.reads.i18n.locale);
        const entries = entriesOf($.model, $.queries, $.reads.cloud, m);
        if (isAccessSettingSaving(retry.id, entries)) return closed;
        const started = startSave($.model, entries, retry.id, retry.on, retry.environmentIds);
        return closed.evolve(started.model).run(started.command);
      },
      TurnedSlow: ($, { id, at }) =>
        $.model.pending.some((change) => change.id === id && change.saving)
          ? $.evolve({ slow: (slow) => [...slow, { id, since: at }] })
          : $.model,
      EndedSlow: ($, { id }) =>
        $.evolve({ slow: (slow) => slow.filter((entry) => entry.id !== id) }),
      PressedShowPermissions: ($) => $.evolve({ permissionsOpen: true }),
      ClosedPermissions: ($) => $.evolve({ permissionsOpen: false }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const settings = entriesOf(model, h.queries, h.reads.cloud, m);
      const signedIn = model.auth?.status === "signed-in";
      const environments = settings.map(({ environment }) => environment);
      const summary = permissionsSummary(environments);
      return h.div.class("contents").children(
        environments.length === 0
          ? null
          : Settings.Section(h, {
              id: ACCESS_SETTINGS_SECTION_ID,
              title: m(msg("Settings")),
              description: m(
                msg("A change applies to every environment that is connected and allows it."),
              ),
              children: [
                ...ACCESS_SETTINGS.map(({ id }) => {
                  const title = m(TITLES[id]);
                  const presence = accessSettingPresence(id, settings);
                  if (presence === "hidden") return null;
                  if (id !== "approval" && id !== "preview" && !signedIn) {
                    return id === "tunnel"
                      ? Settings.Row(h, {
                          title,
                          description: m(DESCRIPTIONS[id]),
                          control: Button(h, {
                            size: "sm",
                            variant: "outline",
                            onPress: AccessSettingsSectionMessage.PressedSignIn(),
                          }).children(m(msg("Sign in"))),
                        }).key(id)
                      : null;
                  }
                  return AccessSwitch(
                    h,
                    id,
                    title,
                    presence === "checking" ? m(msg("Checking…")) : m(DESCRIPTIONS[id]),
                    settings,
                    model.slow.some((entry) => entry.id === id),
                    m,
                  ).key(id);
                }),
                ...tunnelProblems(settings, m).map(({ environmentId, label, message, helpUrl }) =>
                  Settings.Row(h, {
                    title: m(msg("Tunnel not working")),
                    description: label,
                    status: h.span.class("block whitespace-pre-line text-destructive").children(
                      `${message} `,
                      h.a
                        .attr("href", helpUrl)
                        .attr("target", "_blank")
                        .attr("rel", "noreferrer")
                        .class("underline underline-offset-2")
                        .children(m(msg("More info"))),
                    ),
                  }).key(`tunnel:${environmentId}`),
                ),
                ...settings.map(({ environment: { environmentId, label }, linkFailure }) =>
                  linkFailure === null
                    ? null
                    : Settings.Row(h, {
                        title: m(msg("Couldn't check T3 Connect")),
                        description: label,
                        status: h.span
                          .class("block text-destructive")
                          .children(
                            typeof linkFailure.error === "string"
                              ? linkFailure.error
                              : m(msg("The environment request failed.")),
                          ),
                        control: Button(h, {
                          size: "xs",
                          variant: "outline",
                          disabled: linkFailure.retrying,
                          onPress: AccessSettingsSectionMessage.PressedRetryLinks(),
                        }).children(
                          linkFailure.retrying ? m(msg("Checking…")) : m(msg("Try again")),
                        ),
                      }).key(`link:${environmentId}`),
                ),
                Settings.Row(h, {
                  title: m(msg("Your permissions")),
                  description: summary === null ? m(msg("Checking…")) : m(summary),
                  control: Button(h, {
                    size: "sm",
                    variant: "outline",
                    onPress: AccessSettingsSectionMessage.PressedShowPermissions(),
                  }).children(m(msg("Show"))),
                }).key("permissions"),
              ],
            }),
        model.permissionsOpen ? Permissions(h, environments, m) : null,
        ConfirmDialog.Root(h, {
          key: "access-settings-tunnel-off",
          m,
          state: model.confirmTunnelOff,
          onConfirm: AccessSettingsSectionMessage.ConfirmedTunnelOff(),
          onCancel: AccessSettingsSectionMessage.CancelledTunnelOff(),
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      GetAccessAcrossEnvironments.layer,
      GetAccessSettings.layer,
      GetCloudLinkStates.layer,
      SaveAccessSetting.layer,
      RetryLinks.layer,
      OpenCloudSignIn.layer,
    ]),
  );

function entriesOf(
  model: Model,
  queries: {
    readonly access: AsyncResult.AsyncResult<ReadonlyArray<AccessMember>, unknown>;
    readonly settings: AsyncResult.AsyncResult<ReadonlyArray<AccessSettingsMember>, unknown>;
    readonly links: AsyncResult.AsyncResult<ReadonlyArray<CloudLinkRead>, unknown>;
  },
  cloud: boolean,
  resolve: Messages,
) {
  return settingsEntries({
    members: Option.getOrElse(AsyncResult.value(queries.access), () => []),
    settings: Option.getOrElse(AsyncResult.value(queries.settings), () => []),
    links: queries.links,
    pending: model.pending,
    cloud,
    resolve,
  });
}

const AccessSwitch = (
  h: H,
  id: AccessSettingId,
  title: string,
  description: string,
  settings: ReadonlyArray<AccessSettingsEnvironment>,
  slow: boolean,
  m: Messages,
) => {
  const state = scopedSwitch(
    settings.flatMap((entry) => accessSettingTarget(id, entry) ?? []),
    m,
  );
  const saving = isAccessSettingSaving(id, settings);
  return Settings.Row(h, {
    title,
    description,
    status:
      state.note === null
        ? null
        : h.span
            .class("block whitespace-pre-line text-muted-foreground")
            .children(state.mixed ? state.note : (state.details ?? state.note)),
    control: h.div.class("flex items-center gap-2").children(
      h.span
        .class("flex size-4 items-center justify-center")
        .children(slow ? Spinner(h, { size: 16, resolve: m }) : null),
      Switch(h, {
        label: title,
        mixed: state.mixed,
        checked: state.value,
        disabled: state.disabled,
        element: h.button.attr("aria-busy", saving ? "true" : "false"),
        onCheckedChange: (on) =>
          saving ? undefined : AccessSettingsSectionMessage.ToggledSetting({ id, on }),
      }),
    ),
  });
};

const Permissions = (h: H, environments: ReadonlyArray<AccessEnvironment>, m: Messages) =>
  Dialog.Root(h, {
    key: "access-settings-permissions",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => AccessSettingsSectionMessage.ClosedPermissions() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "lg",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Your permissions"))),
            Dialog.Description(h, dialog).children(
              m(msg("What this client may do on each environment.")),
            ),
          ),
          Dialog.Panel(h).children(
            Table.Root(h)
              .attr("aria-label", m(msg("Your permissions")))
              .children(
                Table.Header(h).children(
                  Table.Row(h).children(
                    Table.Head(h)
                      .attr("scope", "col")
                      .children(m(msg("Permission"))),
                    ...environments.map(({ environmentId, label }) =>
                      Table.Head(h)
                        .key(environmentId)
                        .attr("scope", "col")
                        .children(h.span.attr("dir", textDirection(label)).children(label)),
                    ),
                  ),
                ),
                Table.Body(h).children(
                  permissionRows(environments, m).map((row) =>
                    Table.Row(h)
                      .key(row.key)
                      .children(
                        Table.Cell(h).children(row.name),
                        ...environments.map((environment) =>
                          Table.Cell(h)
                            .key(environment.environmentId)
                            .children(m(matrixStateLabel(matrixState(row, environment)))),
                        ),
                      ),
                  ),
                ),
              ),
          ),
        ],
      }),
  });
