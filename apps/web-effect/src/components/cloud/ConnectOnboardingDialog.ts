import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { Check } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { managedTunnelCap } from "../../cloud/t3ConnectState.ts";
import { CloudAuthState } from "../../services/CloudAuth.ts";
import { CloudLinkOutcome } from "../../services/T3Connect.ts";
import { Button, Checkbox, Dialog, LucideIcon, Switch, Toast } from "../../ui/index.ts";
import { OpenT3ConnectAccountPage } from "../clerk/accountPages.ts";
import { SaveServerSettings } from "../settings/AgentsProvidersCommands.ts";
import { CloudEnvironmentConnectRows } from "./CloudEnvironmentConnectList.ts";
import {
  ConnectOnboardingPrepared,
  connectOnboardingOptOut,
  PrepareConnectOnboarding,
} from "./cloudConnectionCommands.ts";
import { cloudAuthSubscription, GetT3ChatLink, ReconcileCloudLink } from "./t3ConnectCommands.ts";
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

const ConnectOnboardingDialogMessage = UiSchema.TaggedEnum({
  ReceivedCloudAuth: { state: CloudAuthState },
  CompletedPrepareOnboarding: { accountId: Schema.String, prepared: ConnectOnboardingPrepared },
  RequestedCloseOnboarding: {},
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
type Msg = typeof ConnectOnboardingDialogMessage.Type;
type H = Html.H<Msg>;

const Open = Schema.Struct({
  accountId: Schema.String,
  prepared: ConnectOnboardingPrepared,
  step: OnboardingStep,
  exposeEnvironment: Schema.Boolean,
  publishAgentActivity: Schema.Boolean,
  requireApproval: Schema.Boolean,
  dontShowAgain: Schema.Boolean,
  applying: Schema.Boolean,
  operationError: Schema.NullOr(Schema.String),
  tunnelLimit: Schema.NullOr(Schema.Number),
});
type Open = typeof Open.Type;

const Model = Schema.Struct({
  /** False until the first settled session, so an existing one never looks like a new sign-in. */
  observed: Schema.Boolean,
  account: Schema.NullOr(Schema.String),
  open: Schema.NullOr(Open),
});
type Model = typeof Model.Type;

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
  m: MFunctionType,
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
                m(msg("{step}, step {number}", { step: m(STEP_LABELS[step]), number: index + 1 })),
              )
              .class(
                "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent max-sm:justify-center max-sm:px-2",
                index === currentIndex &&
                  "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5",
              )
              .on("click", ConnectOnboardingDialogMessage.PressedStep({ step }))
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

/** The opt-out list with `open`'s account added, when "Don't show this again" is ticked. */
function optOutAfterClose(open: Open): ReadonlyArray<string> | null {
  if (!open.dontShowAgain) return null;
  const stored = Option.getOrElse(connectOnboardingOptOut.read(), () => ({
    optOutAccounts: [] as ReadonlyArray<string>,
  }));
  return stored.optOutAccounts.includes(open.accountId)
    ? null
    : [...stored.optOutAccounts, open.accountId];
}

export const ConnectOnboardingDialog = Html.component({
  name: "ConnectOnboardingDialog",
  props: Schema.Struct({}),
  model: Model,
  message: ConnectOnboardingDialogMessage,
  reads: { i18n: I18n },
  queries: {
    t3Chat: {
      query: GetT3ChatLink,
      args: ({ model }) =>
        model.open !== null && model.open.tunnelLimit !== null
          ? { accountId: model.open.accountId }
          : undefined,
    },
  },
  restore: (model) => ({ ...model, open: null }),
})
  .make({
    init: () => ({ observed: false, account: null, open: null }),
    subscriptions: () => [
      cloudAuthSubscription("connect-onboarding-auth", (state) =>
        ConnectOnboardingDialogMessage.ReceivedCloudAuth({ state }),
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
                  ConnectOnboardingDialogMessage.CompletedPrepareOnboarding({
                    accountId: account,
                    prepared,
                  }),
                ),
              ),
            )
          : next;
      },
      CompletedPrepareOnboarding: ($, { accountId, prepared }) => {
        if (prepared.optedOut || $.model.account !== accountId || $.model.open !== null) {
          return $.model;
        }
        const link = prepared.linkState;
        // An existing link for this account keeps its current choices.
        const prefilled =
          link !== null &&
          link.linked &&
          link.linkRevoked !== true &&
          link.cloudUserId === accountId;
        const open: Open = {
          accountId,
          prepared,
          step: prepared.canManageRelay && prepared.primaryId !== null ? "publish" : "devices",
          exposeEnvironment: prefilled ? (link.managedTunnelActive ?? link.linked) : true,
          publishAgentActivity: prefilled ? link.publishAgentActivity : true,
          requireApproval: false,
          dontShowAgain: false,
          applying: false,
          operationError: null,
          tunnelLimit: null,
        };
        return $.evolve({ open });
      },
      RequestedCloseOnboarding: ($) => {
        const open = $.model.open;
        if (open === null || open.applying) return $.model;
        const optOut = optOutAfterClose(open);
        const closed = $.evolve({ open: null });
        return optOut === null
          ? closed
          : closed.run(connectOnboardingOptOut.save({ optOutAccounts: optOut }));
      },
      PressedStep: ($, { step }) => {
        const open = $.model.open;
        if (open === null || open.applying) return $.model;
        if (step === "publish" && !showPublishStep(open)) return $.model;
        return $.evolve({ open: { ...open, step } });
      },
      ToggledExposeEnvironment: ($, { checked }) =>
        $.evolve({
          open: (open) => (open === null ? null : { ...open, exposeEnvironment: checked }),
        }),
      ToggledPublishAgentActivity: ($, { checked }) =>
        $.evolve({
          open: (open) => (open === null ? null : { ...open, publishAgentActivity: checked }),
        }),
      ToggledRequireApproval: ($, { checked }) =>
        $.evolve({
          open: (open) => (open === null ? null : { ...open, requireApproval: checked }),
        }),
      ToggledDontShowAgain: ($, { checked }) =>
        $.evolve({ open: (open) => (open === null ? null : { ...open, dontShowAgain: checked }) }),
      PressedNotNow: ($) =>
        $.evolve({ open: (open) => (open === null ? null : { ...open, step: "devices" }) }),
      PressedContinue: ($) => {
        const open = $.model.open;
        if (open === null || open.applying) return $.model;
        // Onboarding only turns approval on; turning it off stays in Settings. Publishing waits
        // for the save, so a failed save cannot leave the machine reachable without approval.
        if (open.requireApproval && !open.prepared.approvalRequired) {
          return $.evolve({ open: { ...open, applying: true, operationError: null } }).run(
            SaveServerSettings.make({ patch: { requireConnectDeviceApproval: true } }).pipe(
              Command.map((error) =>
                ConnectOnboardingDialogMessage.CompletedSaveApproval({ error }),
              ),
            ),
          );
        }
        const plan = publishPlan(open);
        return plan === "wait"
          ? $.model
          : plan === "devices"
            ? $.evolve({ open: { ...open, step: "devices" } })
            : $.evolve({ open: { ...open, applying: true, operationError: null } }).run(
                ReconcileCloudLink.make({
                  environmentId: plan.environmentId,
                  managedTunnel: open.exposeEnvironment,
                  publish: open.publishAgentActivity,
                }).pipe(
                  Command.map((outcome) =>
                    ConnectOnboardingDialogMessage.CompletedReconcileOnboarding({ outcome }),
                  ),
                ),
              );
      },
      CompletedSaveApproval: ($, { error }) => {
        const open = $.model.open;
        if (open === null) return $.model;
        if (error !== null) {
          return $.evolve({ open: { ...open, applying: false, operationError: error } });
        }
        const saved: Open = {
          ...open,
          applying: false,
          prepared: { ...open.prepared, approvalRequired: true },
        };
        const plan = publishPlan(saved);
        return plan === "wait"
          ? $.evolve({ open: saved })
          : plan === "devices"
            ? $.evolve({ open: { ...saved, step: "devices" } })
            : $.evolve({ open: { ...saved, applying: true } }).run(
                ReconcileCloudLink.make({
                  environmentId: plan.environmentId,
                  managedTunnel: saved.exposeEnvironment,
                  publish: saved.publishAgentActivity,
                }).pipe(
                  Command.map((outcome) =>
                    ConnectOnboardingDialogMessage.CompletedReconcileOnboarding({ outcome }),
                  ),
                ),
              );
      },
      CompletedReconcileOnboarding: ($, { outcome }) => {
        const open = $.model.open;
        if (open === null) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        if (!outcome.ok) {
          return $.evolve({
            open: {
              ...open,
              applying: false,
              operationError: outcome.error === null ? null : resolveMarkedText(outcome.error, m),
              tunnelLimit: outcome.tunnelLimit,
            },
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
          open: {
            ...open,
            applying: false,
            step: "devices",
            operationError: null,
            tunnelLimit: null,
          },
        }).send(
          Toast.Owner,
          Toast.add({
            id: "connect-onboarding-enabled",
            variant: "success",
            title: m(msg("T3 Connect enabled")),
            description: open.exposeEnvironment
              ? m(msg("This environment is available to your other devices through T3 Connect."))
              : m(msg("This environment publishes agent activity to your mobile clients.")),
          }),
        );
      },
      PressedDone: ($) => {
        const open = $.model.open;
        if (open === null || open.applying) return $.model;
        const optOut = optOutAfterClose(open);
        const closed = $.evolve({ open: null });
        return optOut === null
          ? closed
          : closed.run(connectOnboardingOptOut.save({ optOutAccounts: optOut }));
      },
      PressedOpenAccountPage: ($, { page }) => {
        const open = $.model.open;
        if (open === null || open.applying) return $.model;
        // The account page is a Clerk modal, so close this dialog before it opens.
        const optOut = optOutAfterClose(open);
        const closed = $.evolve({ open: null }).run(
          OpenT3ConnectAccountPage.make({ page, locale: $.reads.i18n.locale }),
        );
        return optOut === null
          ? closed
          : closed.run(connectOnboardingOptOut.save({ optOutAccounts: optOut }));
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const open = model.open;
      if (open === null) return h.div.class("hidden");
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
          onClose: () => ConnectOnboardingDialogMessage.RequestedCloseOnboarding(),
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
              h.div
                .attr("data-slot", "dialog-panel")
                .class(
                  "min-w-0 space-y-4 bg-background/80 px-6 py-5 ring-1 ring-black/5 dark:bg-white/2 dark:ring-white/5",
                )
                .children(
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
                              ConnectOnboardingDialogMessage.ToggledExposeEnvironment({ checked }),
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
                              ConnectOnboardingDialogMessage.ToggledPublishAgentActivity({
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
                                  ConnectOnboardingDialogMessage.ToggledRequireApproval({
                                    checked,
                                  }),
                              })
                            : null,
                        ),
                        operationError === null
                          ? null
                          : h.p.class("text-xs text-destructive").children(operationError),
                        open.tunnelLimit === null
                          ? null
                          : TunnelLimitAlert(h, {
                              upgrade,
                              onLinkT3Chat: ConnectOnboardingDialogMessage.PressedOpenAccountPage({
                                page: "t3-chat",
                              }),
                              onManageTunnels:
                                ConnectOnboardingDialogMessage.PressedOpenAccountPage({
                                  page: "t3-connect",
                                }),
                              m,
                            }),
                      )
                    : h.div.class("overflow-hidden rounded-lg border").children(
                        CloudEnvironmentConnectRows(h, {
                          props: { showSavedEnvironments: true, empty: "onboarding" },
                        }),
                      ),
                ),
              Dialog.Footer(h, { variant: "bare" })
                .class("sm:justify-between")
                .children(
                  h.label
                    .class(
                      "flex cursor-pointer items-center gap-2 self-start text-xs text-muted-foreground sm:self-center",
                    )
                    .children(
                      Checkbox(h, {
                        key: "dont-show-again",
                        checked: open.dontShowAgain,
                        onCheckedChange: (checked) =>
                          ConnectOnboardingDialogMessage.ToggledDontShowAgain({ checked }),
                      }),
                      m(msg("Don't show this again")),
                    ),
                  h.div.class("flex flex-col-reverse gap-2 sm:flex-row").children(
                    open.step === "publish"
                      ? [
                          Button(h, {
                            variant: "ghost",
                            disabled: open.applying,
                            onPress: ConnectOnboardingDialogMessage.PressedNotNow(),
                          }).children(m(msg("Not now"))),
                          Button(h, {
                            disabled: publishDisabled,
                            onPress: ConnectOnboardingDialogMessage.PressedContinue(),
                          }).children(open.applying ? m(msg("Enabling…")) : m(msg("Continue"))),
                        ]
                      : [
                          Button(h, {
                            disabled: open.applying,
                            onPress: ConnectOnboardingDialogMessage.PressedDone(),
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
      PrepareConnectOnboarding.layer,
      ReconcileCloudLink.layer,
      SaveServerSettings.layer,
      GetT3ChatLink.layer,
      OpenT3ConnectAccountPage.layer,
    ]),
  );
