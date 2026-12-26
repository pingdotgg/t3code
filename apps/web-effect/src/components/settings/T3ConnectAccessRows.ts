import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import {
  connectReachabilityHelpUrl,
  type EnvironmentCloudLinkStateResult,
  formatConnectReachable,
} from "@t3tools/contracts/environmentHttp";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ClientServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  cloudChangeReplacesLink,
  isManagedTunnelActive,
  resolveT3ConnectTurnOn,
} from "@t3tools/client-runtime/t3-connect-state";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import { CloudLinkOutcome } from "../../services/T3Connect.ts";
import { Button, Settings, Switch, Toast, Tooltip } from "../../ui/index.ts";
import { T3ConnectTunnelUsage } from "../cloud/TunnelUsage.ts";
import {
  GetCloudLinkAccess,
  GetCloudLinkState,
  MarkedTextSchema,
  OpenCloudSignIn,
  ReconcileCloudLink,
  RelayDiscoveryView,
  cloudAuthSubscription,
  relayDiscoverySubscription,
  relayProviderKind,
} from "../cloud/t3ConnectCommands.ts";
import { agentsResult } from "./agentsResult.ts";
import { settingsEntries } from "./AccessSettingsSection.ts";
import { accessSettingTarget, tunnelOffQuestion } from "@t3tools/client-runtime/access-settings";
import {
  type AccessMember,
  GetAccessAcrossEnvironments,
} from "../../queries/settings/GetAccessAcrossEnvironments.ts";
import {
  type AccessSettingsMember,
  GetAccessSettings,
} from "../../queries/settings/GetAccessSettings.ts";
import { CloudConfigured } from "../../cloud/publicConfig.ts";
import { ConfirmDialog } from "../../ui/index.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import * as Effect from "effect/Effect";

// Port of apps/web's CloudLinkRow / ConfiguredCloudLinkRow (settings/SavedEnvironmentRows.tsx):
// the T3 Connect, Publish agent activity, Hold webhooks and device approval rows of Sharing &
// access, with sign-in in place of the switches while signed out.

const Change = Schema.Literals(["tunnel", "publish", "webhooks"]);

class SaveServerSettings extends Command.Service<SaveServerSettings>()(
  "settings/T3ConnectAccessRows/SaveServerSettings",
  {
    args: { patch: ClientServerSettingsPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.saveServerSettings(patch).pipe(Effect.asVoid);
    }),
  );
}

const T3ConnectAccessRowsMessage = UiSchema.TaggedEnum({
  ReceivedCloudAuth: { auth: CloudAuth.CloudAuthState },
  ReceivedDiscovery: { discovery: RelayDiscoveryView },
  PressedSignIn: {},
  ToggledCloudLink: { change: Change, enabled: Schema.Boolean },
  ConfirmedTunnelOff: {},
  CancelledTunnelOff: {},
  CompletedReconcile: { change: Change, enabled: Schema.Boolean, outcome: CloudLinkOutcome },
  ToggledDeviceApproval: { enabled: Schema.Boolean },
  CompletedSaveDeviceApproval: { error: Schema.NullOr(Schema.String) },
});
type Msg = typeof T3ConnectAccessRowsMessage.Type;
type H = Html.H<Msg>;

const T3ConnectAccessRowsProps = Schema.Struct({
  environmentId: EnvironmentId,
  /** Null on servers without device approval; the row then stays hidden. */
  requireConnectDeviceApproval: Schema.NullOr(Schema.Boolean),
});

const T3ConnectAccessRowsModel = Schema.Struct({
  auth: Schema.NullOr(CloudAuth.CloudAuthState),
  discovery: Schema.NullOr(RelayDiscoveryView),
  busy: Schema.Boolean,
  operationError: Schema.NullOr(MarkedTextSchema),
  tunnelLimit: Schema.NullOr(Schema.Number),
  confirmTunnelOff: ConfirmDialog.State(Schema.Struct({})),
});

const successToast = (change: typeof Change.Type, enabled: boolean, publish: boolean) => {
  switch (change) {
    case "tunnel":
      return enabled
        ? {
            title: msg("T3 Connect linked"),
            description: msg("This environment is available through T3 Connect."),
          }
        : publish
          ? {
              title: msg("T3 Connect tunnel disabled"),
              description: msg(
                "The managed tunnel was removed. Agent activity publishing stays on.",
              ),
            }
          : {
              title: msg("T3 Connect unlinked"),
              description: msg("This environment is no longer available through T3 Connect."),
            };
    case "publish":
      return enabled
        ? {
            title: msg("Agent activity enabled"),
            description: msg("This environment publishes agent activity to your mobile clients."),
          }
        : {
            title: msg("Agent activity disabled"),
            description: msg("This environment will stop publishing agent activity."),
          };
    case "webhooks":
      return enabled
        ? {
            title: msg("Webhooks held while offline"),
            description: msg(
              "T3 Connect keeps webhook requests for up to 24 hours while this environment is offline.",
            ),
          }
        : {
            title: msg("Webhooks no longer held"),
            description: msg(
              "Requests to an offline environment now fail. Anything already held is still delivered.",
            ),
          };
  }
};

const CloudLinkSwitch = (
  h: H,
  key: string,
  options: {
    readonly checked: boolean;
    readonly disabled: boolean;
    readonly disabledReason: string | null;
    readonly label: string;
    readonly onCheckedChange: (enabled: boolean) => Msg;
    /** A managed policy's reason: the control stays inert and says why. */
    readonly managed?: string | undefined;
  },
) => {
  const reason = options.managed ?? options.disabledReason;
  const control = {
    checked: options.checked,
    disabled: options.disabled || options.managed !== undefined,
    label: options.label,
    onCheckedChange: options.onCheckedChange,
  };
  return reason === null
    ? Switch(h, control)
    : Tooltip.Trigger(h, {
        key,
        label: reason,
        render: (trigger) =>
          Switch(h, { ...control, focusableWhenDisabled: true, element: trigger(h.button) }),
      });
};

const reachabilityStatus = (
  h: H,
  reachability: EnvironmentCloudLinkStateResult["reachability"],
  m: M,
) => {
  if (reachability?.status === "reachable") return formatConnectReachable(reachability);
  if (reachability?.status !== "unreachable") return null;
  return h.span.class("block text-destructive").children(
    `${[reachability.reason, reachability.hint, m(msg`Fix: ${{ fix: reachability.fix }}`)]
      .filter(Boolean)
      .join(" ")} `,
    h.a
      .attr("href", connectReachabilityHelpUrl(reachability.cause))
      .attr("target", "_blank")
      .attr("rel", "noreferrer")
      .class("underline underline-offset-2")
      .children(m(msg("More info"))),
  );
};

type RowQueries = {
  readonly accessMembers: AsyncResult.AsyncResult<ReadonlyArray<AccessMember>, unknown>;
  readonly accessSettings: AsyncResult.AsyncResult<ReadonlyArray<AccessSettingsMember>, unknown>;
  readonly linkState: AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult | null, unknown>;
};

/** This environment as the Sharing & access switches see it, once everything has answered. */
const accessEntryOf = (queries: RowQueries, environmentId: EnvironmentId, m: M) => {
  const link = Option.getOrNull(AsyncResult.value(queries.linkState));
  return settingsEntries({
    members: Option.getOrElse(AsyncResult.value(queries.accessMembers), () => []).filter(
      (member) => member.environmentId === environmentId,
    ),
    settings: Option.getOrElse(AsyncResult.value(queries.accessSettings), () => []),
    links: AsyncResult.success([{ environmentId, link, failure: null }]),
    pending: [],
    cloud: true,
    resolve: m,
  })[0];
};

const tunnelOffQuestionOf = (queries: RowQueries, environmentId: EnvironmentId, locale: string) => {
  const m = messagesFor(locale);
  const entry = accessEntryOf(queries, environmentId, m);
  return entry === undefined ? null : tunnelOffQuestion([entry], m);
};

const reconcileCommand = (
  $: {
    readonly props: { readonly environmentId: EnvironmentId };
    readonly model: { readonly discovery: RelayDiscoveryView | null };
    readonly queries: RowQueries;
    readonly reads: { readonly i18n: { readonly locale: string } };
  },
  change: typeof Change.Type,
  enabled: boolean,
) => {
  const linkState = Option.getOrNull(AsyncResult.value($.queries.linkState));
  if (linkState === null) return null;
  const providerKind = relayProviderKind($.model.discovery, $.props.environmentId);
  const throughTunnel =
    accessEntryOf($.queries, $.props.environmentId, messagesFor($.reads.i18n.locale))?.connection
      .throughTunnel === true;
  return ReconcileCloudLink.make({
    environmentId: $.props.environmentId,
    managedTunnel: change === "tunnel" ? enabled : isManagedTunnelActive(linkState, providerKind),
    publish: change === "publish" ? enabled : (linkState.publishAgentActivity ?? false),
    ...(change === "webhooks" ? { holdWebhooksWhileOffline: enabled } : {}),
    ...(change === "tunnel" && !enabled && throughTunnel ? { throughTunnel: true } : {}),
  }).pipe(
    Command.map((outcome) =>
      T3ConnectAccessRowsMessage.CompletedReconcile({ change, enabled, outcome }),
    ),
  );
};

export const T3ConnectAccessRows = Html.component({
  name: "T3ConnectAccessRows",
  props: T3ConnectAccessRowsProps,
  model: T3ConnectAccessRowsModel,
  message: T3ConnectAccessRowsMessage,
  reads: { i18n: I18n, cloud: CloudConfigured },
  queries: {
    accessMembers: { query: GetAccessAcrossEnvironments, args: () => ({ connected: [] }) },
    accessSettings: {
      query: GetAccessSettings,
      args: ({ props }) => ({ connected: [props.environmentId] }),
    },
    linkState: {
      query: GetCloudLinkState,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    access: {
      query: GetCloudLinkAccess,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
})
  .make({
    init: () => ({
      auth: null,
      discovery: null,
      busy: false,
      operationError: null,
      tunnelLimit: null,
      confirmTunnelOff: null,
    }),
    subscriptions: () => [
      cloudAuthSubscription("t3-connect-auth", (auth) =>
        T3ConnectAccessRowsMessage.ReceivedCloudAuth({ auth }),
      ),
      relayDiscoverySubscription("t3-connect-discovery", (discovery) =>
        T3ConnectAccessRowsMessage.ReceivedDiscovery({ discovery }),
      ),
    ],
    update: {
      ReceivedCloudAuth: ($, { auth }) => $.evolve({ auth }),
      ReceivedDiscovery: ($, { discovery }) => $.evolve({ discovery }),
      PressedSignIn: ($) => $.run(OpenCloudSignIn.make({})),
      ToggledCloudLink: ($, { change, enabled }) => {
        if ($.model.busy) return $.model;
        const question =
          change === "tunnel" && !enabled
            ? tunnelOffQuestionOf($.queries, $.props.environmentId, $.reads.i18n.locale)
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
              {},
            ),
          });
        }
        const command = reconcileCommand($, change, enabled);
        return command === null
          ? $.model
          : $.evolve({ busy: true, operationError: null, tunnelLimit: null }).run(command);
      },
      ConfirmedTunnelOff: ($) => {
        const confirm = $.model.confirmTunnelOff;
        const command = reconcileCommand($, "tunnel", false);
        if (confirm === null || !confirm.open || $.model.busy || command === null) return $.model;
        return $.evolve({
          busy: true,
          operationError: null,
          tunnelLimit: null,
          confirmTunnelOff: ConfirmDialog.closed(confirm),
        }).run(command);
      },
      CancelledTunnelOff: ($) =>
        $.evolve({ confirmTunnelOff: (confirm) => ConfirmDialog.closed(confirm) }),
      CompletedReconcile: ($, { change, enabled, outcome }) => {
        const m = messagesFor($.reads.i18n.locale);
        const next = $.evolve({
          busy: false,
          operationError: outcome.error,
          tunnelLimit: outcome.tunnelLimit,
        });
        if (outcome.ok) {
          const publish =
            Option.getOrNull(AsyncResult.value($.queries.linkState))?.publishAgentActivity ?? false;
          const copy = successToast(change, enabled, publish);
          return next.send(
            Toast.Owner,
            Toast.add({
              id: `t3-connect:${change}`,
              variant: "success",
              title: m(copy.title),
              description: m(copy.description),
            }),
          );
        }
        if (outcome.error === null) return next;
        return next.send(
          Toast.Owner,
          Toast.add({
            id: `t3-connect:${change}`,
            variant: "error",
            title: m(msg("Could not update T3 Connect")),
            description: resolveMarkedText(outcome.reason ?? outcome.error, m),
          }),
        );
      },
      ToggledDeviceApproval: ($, { enabled }) =>
        $.run(
          SaveServerSettings.make({ patch: { requireConnectDeviceApproval: enabled } }).pipe(
            agentsResult((error) =>
              T3ConnectAccessRowsMessage.CompletedSaveDeviceApproval({ error }),
            ),
          ),
        ),
      CompletedSaveDeviceApproval: ($, { error }) =>
        error === null
          ? $.model
          : $.send(
              Toast.Owner,
              Toast.add({ id: "t3-connect:device-approval", variant: "error", title: error }),
            ),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const rows = (...children: Array<View.Input<Msg>>) =>
        h.div.class("contents *:rounded-none! *:border-t *:border-border/50").children(...children);
      const access = Option.getOrNull(AsyncResult.value(h.queries.access));
      if (!h.reads.cloud || access === null || model.auth?.status === "disabled") {
        return rows();
      }
      if (!access.canReadRelay) {
        return rows(
          Settings.Row(h, {
            title: "T3 Connect",
            description: m(
              msg(
                "To edit these settings, pair this connection with both View relay and Manage relay permissions.",
              ),
            ),
          }),
        );
      }
      const linkResult = h.queries.linkState;
      const linkState = Option.getOrNull(AsyncResult.value(linkResult));
      const linkError = AsyncResult.isFailure(linkResult)
        ? Option.match(AsyncResult.error(linkResult), {
            onNone: () => m(msg("Could not read T3 Connect link state.")),
            onSome: (text) => resolveMarkedText(text, m),
          })
        : null;
      const providerKind = relayProviderKind(model.discovery, h.props.environmentId);
      const linkRevoked = linkState?.linkRevoked ?? false;
      const managedTunnelActive = linkState
        ? isManagedTunnelActive(linkState, providerKind)
        : false;
      const managedTunnelOutOfSync =
        linkState !== null && !managedTunnelActive && isManagedTunnelActive(linkState, undefined);
      const publishAgentActivity = linkState?.publishAgentActivity ?? false;
      const holdWebhooksWhileOffline = linkState?.holdWebhooksWhileOffline ?? false;
      const connectDenial = managedCapabilityDenial(
        access.managedPolicy ?? undefined,
        "connect",
        m,
      );
      const turnOn = resolveT3ConnectTurnOn({
        // Unknown while loading and on older servers, which keep the switch in Settings.
        linkableHere: linkState?.linkableHere ?? true,
        cloudConfigured: true,
        canReadRelay: access.canReadRelay,
        canWriteRelay: access.canWriteRelay && access.canConfigureRelay,
        connectDenial,
      });
      // Turning on needs relay configuration permission; turning off works from anywhere.
      const showSwitch = turnOn.kind !== "on-host" || managedTunnelActive;
      const canManageRelay = access.canWriteRelay;
      const disabledReason = canManageRelay
        ? null
        : m(msg("Your session does not have permission to manage T3 Connect access."));
      const status = model.auth?.status ?? "loading";
      // Unknown until Clerk loads; signed out, rows show sign-in instead of switches.
      const signedOut = status === "signed-out" || status === "failed";
      const isSignedIn = status === "signed-in";
      const switchDisabled =
        !canManageRelay ||
        !isSignedIn ||
        linkState === null ||
        AsyncResult.isWaiting(linkResult) ||
        model.busy;
      const accessEntry = accessEntryOf(h.queries, h.props.environmentId, m);
      const tunnelOffBlocked =
        accessEntry?.connection.throughTunnel === true
          ? (accessSettingTarget("tunnel", accessEntry)?.blocked.off ?? null)
          : null;
      const configureReason = m(
        msg("This connection needs the relay configuration permission to configure T3 Connect."),
      );
      const needsConfigure = (desired: { managedTunnel: boolean; publish: boolean }) =>
        !access.canConfigureRelay &&
        linkState !== null &&
        cloudChangeReplacesLink(linkState, providerKind, desired);
      const tunnelNeedsConfigure = needsConfigure({
        managedTunnel: !managedTunnelActive,
        publish: publishAgentActivity,
      });
      const publishNeedsConfigure = needsConfigure({
        managedTunnel: managedTunnelActive,
        publish: !publishAgentActivity,
      });
      const signInButton = (key: string) =>
        Button(h, {
          size: "sm",
          variant: "outline",
          onPress: T3ConnectAccessRowsMessage.PressedSignIn(),
        })
          .key(key)
          .children(m(msg("Sign in")));
      const reachability = managedTunnelActive ? linkState?.reachability : undefined;
      const operationError =
        model.operationError === null ? null : resolveMarkedText(model.operationError, m);
      const accountId = model.auth?.account?.accountId ?? null;

      const t3ConnectRow = showSwitch
        ? Settings.Row(h, {
            id: "t3-connect",
            title: "T3 Connect",
            description:
              connectDenial !== undefined && !managedTunnelActive
                ? connectDenial
                : signedOut
                  ? m(
                      msg(
                        "Sign in to make this environment available to your other devices through T3 Connect.",
                      ),
                    )
                  : linkRevoked
                    ? m(
                        msg(
                          "This environment was removed from T3 Connect. Turn it on to link it again.",
                        ),
                      )
                    : managedTunnelActive
                      ? reachability?.status === "unreachable"
                        ? m(
                            msg(
                              "T3 Connect is on, but other devices cannot reach this environment.",
                            ),
                          )
                        : reachability?.status === "reachable"
                          ? m(
                              msg(
                                "This environment is available to your other devices through T3 Connect.",
                              ),
                            )
                          : m(msg("T3 Connect is on. Reachability has not been checked yet."))
                      : managedTunnelOutOfSync
                        ? m(
                            msg(
                              "T3 Connect is out of sync. This environment is linked only to publish agent activity, so other devices cannot connect. Turn T3 Connect on to repair it.",
                            ),
                          )
                        : m(
                            msg(
                              "Make this environment available to your other devices through T3 Connect.",
                            ),
                          ),
            status: operationError ?? linkError ?? reachabilityStatus(h, reachability, m),
            control: signedOut
              ? signInButton("sign-in-tunnel")
              : CloudLinkSwitch(h, "tunnel-switch", {
                  checked: managedTunnelActive,
                  disabled:
                    switchDisabled ||
                    tunnelNeedsConfigure ||
                    (managedTunnelActive && tunnelOffBlocked !== null),
                  disabledReason:
                    disabledReason ??
                    (tunnelNeedsConfigure
                      ? configureReason
                      : managedTunnelActive && tunnelOffBlocked !== null
                        ? m(tunnelOffBlocked)
                        : null),
                  label: m(msg("Enable T3 Connect")),
                  managed: managedTunnelActive ? undefined : connectDenial,
                  onCheckedChange: (enabled) =>
                    T3ConnectAccessRowsMessage.ToggledCloudLink({ change: "tunnel", enabled }),
                }),
          })
        : Settings.Row(h, {
            id: "t3-connect",
            title: "T3 Connect",
            description: linkRevoked
              ? m(
                  msg(
                    "This environment was removed from T3 Connect. Run `t3 connect link` on the host to link it again.",
                  ),
                )
              : m(msg("Run `t3 connect link` on the host, then restart T3 Code there.")),
          });

      // Under the T3 Connect row, as apps/web's row children; no divider between them.
      const tunnelUsage =
        showSwitch && !signedOut && connectDenial === undefined && accountId !== null
          ? h.div
              .class("-mt-3 border-t-0! px-3 sm:px-4")
              .children(
                T3ConnectTunnelUsage(h, { props: { accountId, tunnelLimit: model.tunnelLimit } }),
              )
          : null;
      return h.div.class("contents *:rounded-none! *:border-t *:border-border/50").children(
        t3ConnectRow,
        tunnelUsage,
        signedOut && showSwitch
          ? null
          : Settings.Row(h, {
              id: "publish-agent-activity",
              title: m(msg("Publish agent activity")),
              description: signedOut
                ? m(msg("Sign in to send activity to mobile notifications and Live Activities."))
                : m(
                    msg(
                      "Send activity to mobile notifications and Live Activities without T3 Connect.",
                    ),
                  ),
              control: signedOut
                ? signInButton("sign-in-publish")
                : CloudLinkSwitch(h, "publish-switch", {
                    checked: publishAgentActivity,
                    disabled: switchDisabled || publishNeedsConfigure,
                    disabledReason:
                      disabledReason ?? (publishNeedsConfigure ? configureReason : null),
                    label: m(msg("Publish agent activity to mobile clients")),
                    managed: connectDenial,
                    onCheckedChange: (enabled) =>
                      T3ConnectAccessRowsMessage.ToggledCloudLink({ change: "publish", enabled }),
                  }),
            }),
        managedTunnelActive && !signedOut
          ? Settings.Row(h, {
              id: "hold-webhooks-while-offline",
              title: m(msg("Hold webhooks while offline")),
              description: m(
                msg(
                  "Keep webhook requests for up to 24 hours while this environment is offline, then deliver them. Off: T3 Connect only forwards requests and stores nothing.",
                ),
              ),
              control: CloudLinkSwitch(h, "webhooks-switch", {
                checked: holdWebhooksWhileOffline,
                disabled: switchDisabled,
                disabledReason,
                label: m(msg("Hold webhook requests while this environment is offline")),
                managed: connectDenial,
                onCheckedChange: (enabled) =>
                  T3ConnectAccessRowsMessage.ToggledCloudLink({ change: "webhooks", enabled }),
              }),
            })
          : null,
        managedTunnelActive && h.props.requireConnectDeviceApproval !== null
          ? Settings.Row(h, {
              id: "connect-device-approval",
              title: m(msg("Require approval for new devices")),
              description: m(
                msg(
                  "Devices that sign in to your T3 Connect account wait until someone already connected here approves them.",
                ),
              ),
              control: CloudLinkSwitch(h, "approval-switch", {
                checked: h.props.requireConnectDeviceApproval,
                disabled: !access.canManageAccess,
                disabledReason: access.canManageAccess
                  ? null
                  : m(msg("Your session does not have permission to manage access.")),
                label: m(msg("Require approval for new T3 Connect devices")),
                managed: connectDenial,
                onCheckedChange: (enabled) =>
                  T3ConnectAccessRowsMessage.ToggledDeviceApproval({ enabled }),
              }),
            })
          : null,
        ConfirmDialog.Root(h, {
          key: "t3-connect-tunnel-off",
          m,
          state: model.confirmTunnelOff,
          onConfirm: T3ConnectAccessRowsMessage.ConfirmedTunnelOff(),
          onCancel: T3ConnectAccessRowsMessage.CancelledTunnelOff(),
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      GetCloudLinkState.layer,
      GetCloudLinkAccess.layer,
      GetAccessAcrossEnvironments.layer,
      GetAccessSettings.layer,
      ReconcileCloudLink.layer,
      OpenCloudSignIn.layer,
      SaveServerSettings.layer,
    ]),
  );
