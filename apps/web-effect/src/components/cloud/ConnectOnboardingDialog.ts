import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Check } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { managedTunnelCap } from "@t3tools/client-runtime/t3-connect-state";
import { CloudAuthState } from "../../services/CloudAuth.ts";
import { CloudLinkOutcome } from "../../services/T3Connect.ts";
import { Button, Checkbox, Dialog, LucideIcon, Switch, Toast } from "../../ui/index.ts";
import { OpenT3ConnectAccountPage } from "../clerk/accountPages.ts";
import { SaveServerSettings } from "../settings/AgentsProvidersCommands.ts";
import { CloudEnvironmentConnectRows } from "./CloudEnvironmentConnectList.ts";
import {
  ConnectOnboardingPrepared,
  OptOutOfConnectOnboarding,
  PrepareConnectOnboarding,
} from "./cloudConnectionCommands.ts";
import {
  cloudAuthSubscription,
  GetCloudLinkState,
  GetT3ChatLink,
  ReconcileCloudLink,
} from "./t3ConnectCommands.ts";
import { TunnelLimitAlert } from "./TunnelUsage.ts";

// Port of apps/web/src/components/cloud/ConnectOnboardingDialog.tsx: after a fresh sign-in,
// offer to publish this environment and connect the account's other machines.

const OnboardingStep = Schema.Literals(["publish", "devices"]);
type OnboardingStep = typeof OnboardingStep.Type;

const STEP_LABELS: Record<OnboardingStep, string> = {
  publish: msg("Publish"),
  devices: msg("Connect devices"),
};

const AccountPage = Schema.Literals(["t3-chat", "t3-connect"]);

const WizardMessage = UiSchema.TaggedEnum({
  RequestedCloseOnboarding: {},
  ReceivedLinkState: {},
  PressedStep: { step: OnboardingStep },
  ToggledExposeEnvironment: { checked: Schema.Boolean },
  ToggledPublishAgentActivity: { checked: Schema.Boolean },
  ToggledRequireApproval: { checked: Schema.Boolean },
  ToggledDontShowAgain: { checked: Schema.Boolean },
  PressedNotNow: {},
  PressedContinue: {},
  CompletedSaveApproval: { error: Schema.NullOr(Schema.String) },
  CompletedReconcileOnboarding: { outcome: CloudLinkOutcome },
  PressedDone: {},
  PressedOpenAccountPage: { page: AccountPage },
});
type Msg = typeof WizardMessage.Type;
type H = Html.H<Msg>;

const WizardEvents = UiSchema.TaggedEnum({
  /** `optOut`: "Don't show this again" was ticked. */
  RequestedClose: { optOut: Schema.Boolean },
  /** The account page is a Clerk modal, so the wizard closes before it opens. */
  RequestedAccountPage: { page: AccountPage, optOut: Schema.Boolean },
});

const WizardProps = Schema.Struct({
  accountId: Schema.String,
  prepared: ConnectOnboardingPrepared,
});
type WizardProps = typeof WizardProps.Type;

const WizardModel = Schema.Struct({
  step: OnboardingStep,
  exposeEnvironment: Schema.Boolean,
  publishAgentActivity: Schema.Boolean,
  requireApproval: Schema.Boolean,
  dontShowAgain: Schema.Boolean,
  applying: Schema.Boolean,
  /** Approval was turned on by this wizard, after `prepared` was read. */
  approvalSaved: Schema.Boolean,
  operationError: Schema.NullOr(Schema.String),
  tunnelLimit: Schema.NullOr(Schema.Number),
  /** The toggles took an existing link's choices, once its state was first read. */
  prefilled: Schema.Boolean,
});
type WizardModel = typeof WizardModel.Type;

/** The wizard's settings: what the sign-in prepared, with any approval it saved since. */
interface Open extends WizardModel {
  readonly accountId: string;
  readonly prepared: ConnectOnboardingPrepared;
}

type LinkResult = AsyncResult.AsyncResult<
  ConnectOnboardingPrepared["linkState"],
  ConnectOnboardingPrepared["linkError"] & {}
>;

/**
 * apps/web follows the link state live: the read at sign-in seeds it, and a slow or failed read
 * answers later, as the query reads again every 30 seconds.
 */
const openOf = (props: WizardProps, model: WizardModel, link: LinkResult | undefined): Open => {
  const live =
    link === undefined || AsyncResult.isInitial(link)
      ? {}
      : AsyncResult.isSuccess(link)
        ? { linkState: link.value, linkError: null }
        : AsyncResult.isFailure(link)
          ? Option.match(AsyncResult.error(link), {
              onNone: () => ({}),
              onSome: (error) => ({ linkError: error }),
            })
          : {};
  return {
    ...model,
    accountId: props.accountId,
    prepared: {
      ...props.prepared,
      ...live,
      ...(model.approvalSaved ? { approvalRequired: true } : {}),
    },
  };
};

/** An existing link for this account keeps its current choices. */
const prefillFrom = (accountId: string, link: ConnectOnboardingPrepared["linkState"]) =>
  link !== null && link.linked && link.linkRevoked !== true && link.cloudUserId === accountId
    ? {
        exposeEnvironment: link.managedTunnelActive ?? link.linked,
        publishAgentActivity: link.publishAgentActivity,
      }
    : null;

const HostMessage = UiSchema.TaggedEnum({
  ReceivedCloudAuth: { state: CloudAuthState },
  CompletedPrepareOnboarding: { accountId: Schema.String, prepared: ConnectOnboardingPrepared },
  ClosedWizard: { optOut: Schema.Boolean },
  RequestedAccountPage: { page: AccountPage, optOut: Schema.Boolean },
});

const HostModel = Schema.Struct({
  /** False until the first settled session, so an existing one never looks like a new sign-in. */
  observed: Schema.Boolean,
  account: Schema.NullOr(Schema.String),
  /** The wizard's account and what its sign-in prepared, while it is open. */
  open: Schema.NullOr(WizardProps),
});

const showPublishStep = (open: Open) =>
  open.prepared.canManageRelay && open.prepared.primaryId !== null;

const ToggleRow = (
  h: H,
  input: {
    readonly title: string;
    readonly description: string;
    readonly checked: boolean;
    readonly disabled: boolean;
    readonly onChange: (checked: boolean) => Msg;
  },
) =>
  h.div
    .class(
      "flex items-start justify-between gap-4 border-t border-border/60 px-4 py-3 first:border-t-0",
    )
    .children(
      h.div
        .class("min-w-0")
        .children(
          h.p.class("text-sm font-medium").children(input.title),
          h.p.class("mt-1 text-xs text-muted-foreground").children(input.description),
        ),
      Switch(h, {
        checked: input.checked,
        label: input.title,
        disabled: input.disabled,
        onCheckedChange: input.onChange,
      }),
    );

/** apps/web's WizardSteps, clickable while nothing is being applied. */
const Steps = (
  h: H,
  steps: ReadonlyArray<OnboardingStep>,
  current: OnboardingStep,
  disabled: boolean,
  m: M,
) => {
  const currentIndex = steps.indexOf(current);
  return h.ol
    .attr("role", "list")
    .attr("aria-label", m(msg("Setup progress")))
    .class(
      "grid auto-cols-fr grid-flow-col gap-1 rounded-xl bg-background p-1 ring-1 ring-black/5 dark:bg-white/4 dark:ring-white/5",
    )
    .children(
      steps.map((step, index) =>
        h.li
          .key(step)
          .class("min-w-0")
          .children(
            h.button
              .attr("type", "button")
              .attr("disabled", disabled ? "" : undefined)
              .attr("aria-current", index === currentIndex ? "step" : undefined)
              .attr(
                "aria-label",
                m(msg`${{ step: m(STEP_LABELS[step]) }}, step ${{ number: index + 1 }}`),
              )
              .class(
                "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent max-sm:justify-center max-sm:px-2",
                index === currentIndex &&
                  "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5 forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]! forced-colors:[&_*]:bg-transparent!",
              )
              .on("click", WizardMessage.PressedStep({ step }))
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "grid size-5 shrink-0 place-items-center rounded-full text-sm font-medium ring-1",
                    index < currentIndex
                      ? "bg-primary text-primary-foreground ring-primary"
                      : index === currentIndex
                        ? "bg-primary/10 text-primary ring-primary/30"
                        : "bg-card text-muted-foreground ring-black/10 dark:bg-white/5 dark:ring-white/10",
                  )
                  .children(
                    index < currentIndex ? LucideIcon(h, Check, { size: 16 }) : `${index + 1}`,
                  ),
                h.span
                  .class(
                    "min-w-0 truncate text-sm font-medium max-sm:hidden",
                    index === currentIndex ? "text-foreground" : "text-muted-foreground",
                  )
                  .children(m(STEP_LABELS[step])),
              ),
          ),
      ),
    );
};

/** What Continue does once any approval save is done (apps/web's applyPublishSelection). */
function publishPlan(open: Open): "devices" | "wait" | { readonly environmentId: EnvironmentId } {
  const environmentId = open.prepared.primaryId;
  if (!open.prepared.canManageRelay || environmentId === null) return "devices";
  if (open.prepared.linkState === null || open.prepared.linkError !== null) return "wait";
  // Onboarding only enables links; both toggles off must preserve existing links.
  return !open.exposeEnvironment && !open.publishAgentActivity ? "devices" : { environmentId };
}

const reconcile = (open: Open) => {
  const plan = publishPlan(open);
  return plan === "wait" || plan === "devices"
    ? plan
    : ReconcileCloudLink.make({
        environmentId: plan.environmentId,
        managedTunnel: open.exposeEnvironment,
        publish: open.publishAgentActivity,
      }).pipe(Command.map((outcome) => WizardMessage.CompletedReconcileOnboarding({ outcome })));
};

/** The setup wizard for one fresh sign-in; its host keys it by account. */
const ConnectOnboardingWizard = Html.component({
  name: "ConnectOnboardingWizard",
  props: WizardProps,
  model: WizardModel,
  message: WizardMessage,
  events: WizardEvents,
  reads: { i18n: I18n },
  queries: {
    link: {
      query: GetCloudLinkState,
      args: ({ props }) =>
        props.prepared.canManageRelay && props.prepared.primaryId !== null
          ? { environmentId: props.prepared.primaryId }
          : undefined,
      onChange: (result) => (result.waiting ? undefined : WizardMessage.ReceivedLinkState()),
    },
    t3Chat: {
      query: GetT3ChatLink,
      args: ({ props, model }) =>
        model.tunnelLimit !== null ? { accountId: props.accountId } : undefined,
    },
  },
  restore: false,
})
  .make({
    init: ({ props }): WizardModel => {
      const { accountId, prepared } = props;
      const prefill = prefillFrom(accountId, prepared.linkState);
      return {
        step: prepared.canManageRelay && prepared.primaryId !== null ? "publish" : "devices",
        exposeEnvironment: prefill?.exposeEnvironment ?? true,
        publishAgentActivity: prefill?.publishAgentActivity ?? true,
        prefilled: prepared.linkState !== null,
        requireApproval: false,
        dontShowAgain: false,
        applying: false,
        approvalSaved: false,
        operationError: null,
        tunnelLimit: null,
      };
    },
    update: {
      // The toggles take the link's choices once, the first time its state is read.
      ReceivedLinkState: ($) => {
        if ($.model.prefilled) return $.model;
        const link = $.queries.link;
        if (link === undefined || !AsyncResult.isSuccess(link)) return $.model;
        const prefill = prefillFrom($.props.accountId, link.value);
        return $.evolve({ prefilled: true, ...prefill });
      },
      RequestedCloseOnboarding: ($) =>
        $.model.applying
          ? $.model
          : $.emit(WizardEvents.RequestedClose({ optOut: $.model.dontShowAgain })),
      PressedStep: ($, { step }) => {
        if ($.model.applying) return $.model;
        if (step === "publish" && !showPublishStep(openOf($.props, $.model, $.queries.link)))
          return $.model;
        return $.evolve({ step });
      },
      ToggledExposeEnvironment: ($, { checked }) => $.evolve({ exposeEnvironment: checked }),
      ToggledPublishAgentActivity: ($, { checked }) => $.evolve({ publishAgentActivity: checked }),
      ToggledRequireApproval: ($, { checked }) => $.evolve({ requireApproval: checked }),
      ToggledDontShowAgain: ($, { checked }) => $.evolve({ dontShowAgain: checked }),
      PressedNotNow: ($) => $.evolve({ step: "devices" }),
      PressedContinue: ($) => {
        const open = openOf($.props, $.model, $.queries.link);
        if (open.applying) return $.model;
        // Onboarding only turns approval on; turning it off stays in Settings. Publishing waits
        // for the save, so a failed save cannot leave the machine reachable without approval.
        if (open.requireApproval && !open.prepared.approvalRequired) {
          return $.evolve({ applying: true, operationError: null }).run(
            SaveServerSettings.make({ patch: { requireConnectDeviceApproval: true } }).pipe(
              Command.map((error) => WizardMessage.CompletedSaveApproval({ error })),
            ),
          );
        }
        const next = reconcile(open);
        return next === "wait"
          ? $.model
          : next === "devices"
            ? $.evolve({ step: "devices" })
            : $.evolve({ applying: true, operationError: null }).run(next);
      },
      CompletedSaveApproval: ($, { error }) => {
        if (error !== null) return $.evolve({ applying: false, operationError: error });
        const saved = { ...$.model, applying: false, approvalSaved: true };
        const next = reconcile(openOf($.props, saved, $.queries.link));
        return next === "wait"
          ? $.set(saved)
          : next === "devices"
            ? $.set({ ...saved, step: "devices" })
            : $.set({ ...saved, applying: true }).run(next);
      },
      CompletedReconcileOnboarding: ($, { outcome }) => {
        const m = messagesFor($.reads.i18n.locale);
        if (!outcome.ok) {
          return $.evolve({
            applying: false,
            operationError: outcome.error === null ? null : resolveMarkedText(outcome.error, m),
            tunnelLimit: outcome.tunnelLimit,
          }).send(
            Toast.Owner,
            Toast.add({
              id: "connect-onboarding-error",
              variant: "error",
              title: m(msg("Could not update T3 Connect")),
              description:
                outcome.reason === null ? undefined : resolveMarkedText(outcome.reason, m),
            }),
          );
        }
        return $.evolve({
          applying: false,
          step: "devices",
          operationError: null,
          tunnelLimit: null,
        }).send(
          Toast.Owner,
          Toast.add({
            id: "connect-onboarding-enabled",
            variant: "success",
            title: m(msg("T3 Connect enabled")),
            description: $.model.exposeEnvironment
              ? m(msg("This environment is available to your other devices through T3 Connect."))
              : m(msg("This environment publishes agent activity to your mobile clients.")),
          }),
        );
      },
      PressedDone: ($) =>
        $.model.applying
          ? $.model
          : $.emit(WizardEvents.RequestedClose({ optOut: $.model.dontShowAgain })),
      PressedOpenAccountPage: ($, { page }) =>
        $.model.applying
          ? $.model
          : $.emit(WizardEvents.RequestedAccountPage({ page, optOut: $.model.dontShowAgain })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const open = openOf(h.props, model, h.queries.link);
      const steps: ReadonlyArray<OnboardingStep> = showPublishStep(open)
        ? ["publish", "devices"]
        : ["devices"];
      const publishDisabled =
        open.applying || !open.prepared.canManageRelay || open.prepared.linkState === null;
      const linkError =
        open.prepared.linkError === null ? null : resolveMarkedText(open.prepared.linkError, m);
      const operationError = open.operationError ?? linkError;
      const t3Chat = h.queries.t3Chat;
      const upgrade = AsyncResult.isSuccess(t3Chat) ? managedTunnelCap(t3Chat.value).upgrade : null;
      return Dialog.Root(h, {
        key: "connect-onboarding",
        props: { open: true },
        onEmit: Dialog.events(h, {
          onClose: () => WizardMessage.RequestedCloseOnboarding(),
        }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "xl",
            resolve: m,
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(m(msg("Set up T3 Connect"))),
                Dialog.Description(h, dialog).children(
                  m(
                    msg(
                      "Mesh your devices together. Publish this environment and connect the rest, all in one place.",
                    ),
                  ),
                ),
                steps.length > 1 ? Steps(h, steps, open.step, open.applying, m) : null,
              ),
              Dialog.Panel(h, { variant: "wizard" }).children(
                open.step === "publish"
                  ? h.div.class("space-y-3").children(
                      h.div.class("rounded-lg border").children(
                        ToggleRow(h, {
                          title: m(msg("Publish this environment")),
                          description: m(
                            msg(
                              "Make this environment available to your other devices through T3 Connect.",
                            ),
                          ),
                          checked: open.exposeEnvironment,
                          disabled: publishDisabled,
                          onChange: (checked) =>
                            WizardMessage.ToggledExposeEnvironment({ checked }),
                        }),
                        ToggleRow(h, {
                          title: m(msg("Publish agent activity")),
                          description: m(
                            msg(
                              "Send activity from this environment to your mobile clients for push notifications and Live Activities.",
                            ),
                          ),
                          checked: open.publishAgentActivity,
                          disabled: publishDisabled,
                          onChange: (checked) =>
                            WizardMessage.ToggledPublishAgentActivity({
                              checked,
                            }),
                        }),
                        open.prepared.canRequireApproval
                          ? ToggleRow(h, {
                              title: m(msg("Require approval for new devices")),
                              description: m(
                                msg(
                                  "Devices that sign in to your T3 Connect account wait until someone already connected here approves them.",
                                ),
                              ),
                              checked: open.requireApproval || open.prepared.approvalRequired,
                              disabled: publishDisabled || open.prepared.approvalRequired,
                              onChange: (checked) =>
                                WizardMessage.ToggledRequireApproval({
                                  checked,
                                }),
                            })
                          : null,
                      ),
                      operationError === null
                        ? null
                        : h.p
                            .attr("role", "alert")
                            .class("text-xs text-destructive")
                            .children(operationError),
                      open.tunnelLimit === null
                        ? null
                        : TunnelLimitAlert(h, {
                            upgrade,
                            onLinkT3Chat: WizardMessage.PressedOpenAccountPage({
                              page: "t3-chat",
                            }),
                            onManageTunnels: WizardMessage.PressedOpenAccountPage({
                              page: "t3-connect",
                            }),
                            m,
                          }),
                    )
                  : h.div.class("overflow-hidden rounded-lg border").children(
                      CloudEnvironmentConnectRows(h, {
                        props: {
                          showSavedEnvironments: true,
                          empty: "onboarding",
                          refreshWhileEmpty: true,
                        },
                      }),
                    ),
              ),
              Dialog.Footer(h, { variant: "bare", justify: "between" }).children(
                h.label
                  .class(
                    "flex cursor-pointer items-center gap-2 self-start text-xs text-muted-foreground sm:self-center",
                  )
                  .children(
                    Checkbox(h, {
                      key: "dont-show-again",
                      checked: open.dontShowAgain,
                      onCheckedChange: (checked) => WizardMessage.ToggledDontShowAgain({ checked }),
                    }),
                    m(msg("Don't show this again")),
                  ),
                h.div.class("flex flex-col-reverse gap-2 sm:flex-row").children(
                  open.step === "publish"
                    ? [
                        Button(h, {
                          variant: "ghost",
                          disabled: open.applying,
                          onPress: WizardMessage.PressedNotNow(),
                        }).children(m(msg("Not now"))),
                        Button(h, {
                          disabled: publishDisabled,
                          onPress: WizardMessage.PressedContinue(),
                        }).children(open.applying ? m(msg("Enabling…")) : m(msg("Continue"))),
                      ]
                    : [
                        Button(h, {
                          disabled: open.applying,
                          onPress: WizardMessage.PressedDone(),
                        }).children(m(msg("Done"))),
                      ],
                ),
              ),
            ],
          }),
      });
    },
  })
  .pipe(
    Component.provide([
      ReconcileCloudLink.layer,
      SaveServerSettings.layer,
      GetT3ChatLink.layer,
      GetCloudLinkState.layer,
    ]),
  );

export const ConnectOnboardingDialog = Html.component({
  name: "ConnectOnboardingDialog",
  props: Schema.Struct({}),
  model: HostModel,
  message: HostMessage,
  reads: { i18n: I18n },
  restore: (model) => ({ ...model, open: null }),
})
  .make({
    init: () => ({ observed: false, account: null, open: null }),
    subscriptions: () => [
      cloudAuthSubscription("connect-onboarding-auth", (state) =>
        HostMessage.ReceivedCloudAuth({ state }),
      ),
    ],
    update: {
      ReceivedCloudAuth: ($, { state }) => {
        if (state.status !== "signed-in" && state.status !== "signed-out") return $.model;
        const account = state.account?.accountId ?? null;
        const freshSignIn = $.model.observed && account !== null && account !== $.model.account;
        const next = $.evolve({
          observed: true,
          account,
          // A different account (or none) closes a wizard opened for the previous one.
          open: (open) => (open !== null && open.accountId !== account ? null : open),
        });
        return freshSignIn
          ? next.run(
              PrepareConnectOnboarding.make({ accountId: account }).pipe(
                Command.map((prepared) =>
                  HostMessage.CompletedPrepareOnboarding({ accountId: account, prepared }),
                ),
              ),
            )
          : next;
      },
      CompletedPrepareOnboarding: ($, { accountId, prepared }) =>
        prepared.skip || $.model.account !== accountId || $.model.open !== null
          ? $.model
          : $.evolve({ open: { accountId, prepared } }),
      ClosedWizard: ($, { optOut }) => {
        const open = $.model.open;
        if (open === null) return $.model;
        const closed = $.evolve({ open: null });
        return optOut
          ? closed.run(OptOutOfConnectOnboarding.make({ accountId: open.accountId }))
          : closed;
      },
      RequestedAccountPage: ($, { page, optOut }) => {
        const open = $.model.open;
        if (open === null) return $.model;
        const closed = $.evolve({ open: null }).run(
          OpenT3ConnectAccountPage.make({ page, locale: $.reads.i18n.locale }),
        );
        return optOut
          ? closed.run(OptOutOfConnectOnboarding.make({ accountId: open.accountId }))
          : closed;
      },
    },
    view: (h, model) =>
      model.open === null
        ? h.div.class("hidden")
        : ConnectOnboardingWizard(h, {
            key: model.open.accountId,
            props: model.open,
            onEmit: {
              RequestedClose: ({ optOut }) => HostMessage.ClosedWizard({ optOut }),
              RequestedAccountPage: ({ page, optOut }) =>
                HostMessage.RequestedAccountPage({ page, optOut }),
            },
          }),
  })
  .pipe(Component.provide([PrepareConnectOnboarding.layer, OpenT3ConnectAccountPage.layer]));
