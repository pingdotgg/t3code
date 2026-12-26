import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { managedRuntimeModeCeilingMessage } from "@t3tools/client-runtime/contract-labels";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  callConnectMcpApproval,
  ConnectMcpApprovalUnavailableError,
  type ConnectMcpApprovalCall,
} from "@t3tools/client-runtime/state/connectMcpApproval";
import {
  AuthMcpApprovalDecision,
  AuthMcpApprovalDetails,
  AuthMcpAuthorizationRequest,
  AuthMcpClientAccess,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import { Alert, Button, LinkButton, PlainButton, Spinner } from "../../ui/index.ts";
import {
  OpenCloudSignIn,
  SignOutOfCloud,
  cloudAuthSubscription,
} from "../cloud/t3ConnectCommands.ts";
import {
  ACCESS_CONFIG,
  agentRedirectUrl,
  resolveApprovalDecision,
  resolveMcpAccess,
} from "./ConnectAgentView.ts";
import { StandalonePage, StandalonePageHeader } from "./standalonePage.ts";
import { interleave, part as slot } from "../workflows/workflowUi.ts";

// Port of apps/web/src/components/auth/ApproveAgentSurface.tsx (/approve-agent, hosted app only):
// the owner signs in to T3 Connect and approves an agent sign-in with that session, so no
// sign-in code is needed. Calls go to the environment through T3 Connect (connectMcpApproval).

const ARM_DELAY = "700 millis";
const UNREACHABLE = msg("Could not reach this environment. Try again.");
const UNSAFE_REDIRECT = msg("The environment returned an address this page will not open.");
const isUnavailable = Schema.is(ConnectMcpApprovalUnavailableError);
const isConnectionTransientError = Schema.is(ConnectionTransientError);
const decodeAuthorization = Schema.decodeUnknownOption(AuthMcpAuthorizationRequest);

const Loaded = Schema.Union([
  Schema.TaggedStruct("Loading", {}),
  Schema.TaggedStruct("Invalid", {
    message: Schema.String,
    /** Set while the environment waits for its owner to approve this device. */
    deviceCode: Schema.optional(Schema.String),
  }),
  Schema.TaggedStruct("Ready", { details: AuthMcpApprovalDetails }),
]);

const ApproveEnvironment = Schema.Struct({ url: Schema.String, label: Schema.String });

/** The page's route search: the environment, and the agent's OAuth request. */
const ApproveAgentProps = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  request: Schema.Struct({
    response_type: Schema.optional(Schema.String),
    client_id: Schema.optional(Schema.String),
    redirect_uri: Schema.optional(Schema.String),
    code_challenge: Schema.optional(Schema.String),
    code_challenge_method: Schema.optional(Schema.String),
    state: Schema.optional(Schema.String),
    resource: Schema.optional(Schema.String),
  }),
});

/** The OAuth request as query fields, without the ones the URL did not carry. */
const queryOf = (request: typeof ApproveAgentProps.Type.request): Record<string, string> =>
  Object.fromEntries(
    Object.entries(request).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

const ApproveAgentModel = Schema.Struct({
  framed: Schema.Boolean,
  auth: Schema.NullOr(CloudAuth.CloudAuthState),
  signInOpened: Schema.Boolean,
  loadStarted: Schema.Boolean,
  loaded: Loaded,
  environment: Schema.NullOr(ApproveEnvironment),
  requestedAccess: Schema.NullOr(AuthMcpClientAccess),
  armed: Schema.Boolean,
  /** Which arm timer may arm Approve; a refocus starts a new one. */
  armToken: Schema.Number,
  pending: Schema.NullOr(Schema.Literals(["approve", "deny"])),
  error: Schema.NullOr(Schema.String),
});

export const ApproveAgentMessage = UiSchema.TaggedEnum({
  ReceivedCloudAuth: { auth: CloudAuth.CloudAuthState },
  PressedSignIn: {},
  PressedUseAnotherAccount: {},
  SucceededLoadApproval: { details: AuthMcpApprovalDetails, environment: ApproveEnvironment },
  FailedLoadApproval: { message: Schema.String, deviceCode: Schema.optional(Schema.String) },
  CompletedArm: { token: Schema.Number },
  RequestedRearm: {},
  SelectedAccess: { access: AuthMcpClientAccess },
  SubmittedApproval: {},
  PressedDeny: {},
  FailedDecision: { message: Schema.String, environment: Schema.NullOr(ApproveEnvironment) },
});
type ApproveAgentMessage = typeof ApproveAgentMessage.Type;

type Answer =
  | { readonly kind: "ok"; readonly details: AuthMcpApprovalDetails | null }
  | { readonly kind: "redirect"; readonly url: string }
  | { readonly kind: "error"; readonly message: string; readonly deviceCode?: string };

/** One approval call with this account's T3 Connect session; services are read when present. */
const makeSend = Effect.gen(function* () {
  const remote = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  const http = yield* Effect.serviceOption(HttpClient.HttpClient);
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  return (environmentId: EnvironmentId, call: ConnectMcpApprovalCall) => {
    if (Option.isNone(remote) || Option.isNone(http)) {
      return Effect.succeed({
        answer: { kind: "error", message: UNREACHABLE } as Answer,
        environment: null,
      });
    }
    const run = callConnectMcpApproval({ environmentId, call }).pipe(
      Effect.provideService(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
        remote.value,
      ),
      Effect.provideService(HttpClient.HttpClient, http.value),
    );
    return (
      Option.isSome(signer)
        ? run.pipe(Effect.provideService(ManagedRelay.ManagedRelayDpopSigner, signer.value))
        : run
    ).pipe(
      Effect.match({
        onFailure: (error) => ({
          answer: (isConnectionTransientError(error) && error.verificationCode !== undefined
            ? {
                kind: "error",
                message: error.i18nMessage?.[0] ?? error.detail,
                deviceCode: error.verificationCode,
              }
            : {
                kind: "error",
                message: isUnavailable(error) ? (error.i18nMessage[0] ?? UNREACHABLE) : UNREACHABLE,
              }) as Answer,
          environment: null,
        }),
        onSuccess: ({ answer, environmentUrl, environmentLabel }) => ({
          answer: (answer.kind === "details"
            ? { kind: "ok", details: answer.details }
            : answer.kind === "redirect"
              ? { kind: "redirect", url: answer.url }
              : { kind: "error", message: answer.message }) as Answer,
          environment: { url: environmentUrl, label: environmentLabel },
        }),
      }),
    );
  };
});

/** Sends the window to the agent, or says why it will not. */
const follow = (url: string) =>
  Effect.sync(() => {
    const safe = agentRedirectUrl(url);
    if (safe === null) return false;
    window.location.replace(safe);
    return true;
  });

export class LoadConnectApproval extends Command.Service<LoadConnectApproval>()(
  "t3-connect/LoadConnectApproval",
  {
    args: { environmentId: EnvironmentId, query: Schema.Record(Schema.String, Schema.String) },
    success: Schema.Union([ApproveAgentMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeSend,
      (send) =>
        ({ environmentId, query }) =>
          Effect.gen(function* () {
            const payload = decodeAuthorization(query);
            if (Option.isNone(payload)) {
              return ApproveAgentMessage.FailedLoadApproval({ message: UNREACHABLE });
            }
            const { answer, environment } = yield* send(environmentId, {
              kind: "approval",
              payload: payload.value,
            });
            if (answer.kind === "redirect") {
              return (yield* follow(answer.url))
                ? Component.noop
                : ApproveAgentMessage.FailedLoadApproval({ message: UNSAFE_REDIRECT });
            }
            return answer.kind === "ok" && answer.details !== null && environment !== null
              ? ApproveAgentMessage.SucceededLoadApproval({ details: answer.details, environment })
              : ApproveAgentMessage.FailedLoadApproval(
                  answer.kind === "error"
                    ? {
                        message: answer.message,
                        ...(answer.deviceCode === undefined
                          ? {}
                          : { deviceCode: answer.deviceCode }),
                      }
                    : { message: UNREACHABLE },
                );
          }),
    ),
  );
}

class DecideConnectApproval extends Command.Service<DecideConnectApproval>()(
  "t3-connect/DecideConnectApproval",
  {
    args: {
      environmentId: EnvironmentId,
      query: Schema.Record(Schema.String, Schema.String),
      decision: AuthMcpApprovalDecision,
    },
    success: Schema.Union([ApproveAgentMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeSend,
      (send) =>
        ({ environmentId, query, decision }) =>
          Effect.gen(function* () {
            const authorization = decodeAuthorization(query);
            if (Option.isNone(authorization)) {
              return ApproveAgentMessage.FailedDecision({
                message: UNREACHABLE,
                environment: null,
              });
            }
            const { answer, environment } = yield* send(environmentId, {
              kind: "decision",
              payload: { authorization: authorization.value, decision },
            });
            if (answer.kind === "redirect" && (yield* follow(answer.url))) return Component.noop;
            return ApproveAgentMessage.FailedDecision({
              message:
                answer.kind === "error"
                  ? answer.message
                  : answer.kind === "redirect"
                    ? UNSAFE_REDIRECT
                    : msg("The sign-in could not continue."),
              environment,
            });
          }),
    ),
  );
}

/** Keeps Approve off briefly after the page shows or regains focus. */
class ArmConnectApprove extends Command.Service<ArmConnectApprove>()(
  "t3-connect/ArmConnectApprove",
  { args: { token: Schema.Number }, success: ApproveAgentMessage },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ token }) =>
      Effect.as(Effect.sleep(ARM_DELAY), ApproveAgentMessage.CompletedArm({ token })),
    ),
  );
}

const ceilingReason = (
  details: AuthMcpApprovalDetails,
  access: AuthMcpClientAccess,
  resolve: M,
) => {
  const ceiling = details.runtimeModeCeiling;
  return ceiling === undefined ||
    access === "read-only" ||
    !isRuntimeModeAbove(access, ceiling.maxRuntimeMode)
    ? undefined
    : managedRuntimeModeCeilingMessage(ceiling.organization, ceiling.maxRuntimeMode, resolve);
};

/** The level a page that requires a choice approves: none until one is picked. */
const chosenAccess = (model: typeof ApproveAgentModel.Type, details: AuthMcpApprovalDetails) =>
  model.requestedAccess === null
    ? null
    : resolveMcpAccess(model.requestedAccess, details.runtimeModeCeiling, false);

export const ApproveAgentView = Html.component({
  name: "ApproveAgentView",
  props: ApproveAgentProps,
  model: ApproveAgentModel,
  message: ApproveAgentMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      // Another site could frame this page and steer a click onto Approve.
      framed: typeof window !== "undefined" && window.top !== window.self,
      auth: null,
      signInOpened: false,
      loadStarted: false,
      loaded: { _tag: "Loading" },
      environment: null,
      requestedAccess: null,
      armed: false,
      armToken: 0,
      pending: null,
      error: null,
    }),
    subscriptions: ({ model }) => [
      cloudAuthSubscription("approve-agent-auth", (auth) =>
        ApproveAgentMessage.ReceivedCloudAuth({ auth }),
      ),
      ...(model.loaded._tag === "Ready"
        ? [
            HtmlSubscription.onWindow("focus", ApproveAgentMessage.RequestedRearm()),
            HtmlSubscription.onVisibility(ApproveAgentMessage.RequestedRearm()),
          ]
        : []),
    ],
    update: {
      ReceivedCloudAuth: ($, { auth }) => {
        const step = $.evolve({ auth });
        const { environmentId } = $.props;
        if (auth.status === "signed-out" && !$.model.signInOpened && !$.model.framed) {
          return step.evolve({ signInOpened: true }).run(OpenCloudSignIn.make({}));
        }
        if (auth.status !== "signed-in" || environmentId === null || $.model.framed) return step;
        return $.model.loadStarted
          ? step
          : step
              .evolve({ loadStarted: true })
              .run(LoadConnectApproval.make({ environmentId, query: queryOf($.props.request) }));
      },
      PressedSignIn: ($) => $.run(OpenCloudSignIn.make({})),
      PressedUseAnotherAccount: ($) => $.run(SignOutOfCloud.make({})),
      SucceededLoadApproval: ($, { details, environment }) => {
        const token = $.model.armToken + 1;
        return $.evolve({
          loaded: { _tag: "Ready", details },
          environment,
          armed: false,
          armToken: token,
        }).run(ArmConnectApprove.make({ token }));
      },
      FailedLoadApproval: ($, { message, deviceCode }) =>
        $.evolve({
          loaded: { _tag: "Invalid", message, ...(deviceCode === undefined ? {} : { deviceCode }) },
          pending: null,
        }),
      CompletedArm: ($, { token }) =>
        token === $.model.armToken ? $.evolve({ armed: true }) : $.model,
      RequestedRearm: ($) => {
        const token = $.model.armToken + 1;
        return $.evolve({ armed: false, armToken: token }).run(ArmConnectApprove.make({ token }));
      },
      SelectedAccess: ($, { access }) => $.evolve({ requestedAccess: access }),
      SubmittedApproval: ($) => {
        const { loaded } = $.model;
        const { environmentId } = $.props;
        if (loaded._tag !== "Ready" || environmentId === null) return $.model;
        if (!$.model.armed || $.model.pending !== null) return $.model;
        const access = chosenAccess($.model, loaded.details);
        if (access === null) return $.model;
        const decision = resolveApprovalDecision({ code: "", access, details: loaded.details });
        if (decision === null) return $.model;
        return $.evolve({ pending: "approve", error: null }).run(
          DecideConnectApproval.make({
            environmentId,
            query: queryOf($.props.request),
            decision,
          }),
        );
      },
      PressedDeny: ($) => {
        const { environmentId } = $.props;
        if (environmentId === null || $.model.pending !== null) return $.model;
        return $.evolve({ pending: "deny", error: null }).run(
          DecideConnectApproval.make({
            environmentId,
            query: queryOf($.props.request),
            decision: { _tag: "deny" },
          }),
        );
      },
      FailedDecision: ($, { message, environment }) =>
        $.evolve({
          pending: null,
          error: message,
          environment: environment ?? $.model.environment,
        }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const context = m(msg("Agent sign-in"));
      const signInButton = (label: string) =>
        h.div
          .class("mt-6")
          .children(
            Button(h, { type: "button", onPress: ApproveAgentMessage.PressedSignIn() }).children(
              label,
            ),
          );
      const message = (title: string, description: string, action: string | null = null) =>
        StandalonePage(h, [
          StandalonePageHeader(h, { context, title, description }),
          action === null ? null : signInButton(action),
        ]);
      if (h.props.environmentId === null) {
        return message(
          m(msg("This sign-in link is incomplete")),
          m(msg("Close this page and start the sign-in again from your agent.")),
        );
      }
      if (model.framed) {
        return message(
          m(msg("Open this page in its own window")),
          m(msg("For your safety, agent sign-ins cannot be approved inside another site.")),
        );
      }
      const status = model.auth?.status;
      if (status === "failed") {
        return message(
          m(msg("Could not load sign-in")),
          m(msg("T3 Connect sign-in did not load. Check your connection, then try again.")),
          m(msg("Retry sign-in")),
        );
      }
      if (status === undefined || status === "loading" || status === "disabled") {
        return StandalonePage(h, [
          StandalonePageHeader(h, {
            context,
            title: m(msg("Connecting to T3 Connect")),
            description: m(msg("One moment while your account loads.")),
          }),
          h.div.class("mt-6 text-muted-foreground").children(Spinner(h, { size: 20 })),
        ]);
      }
      if (status === "signed-out") {
        return message(
          m(msg("Sign in to approve")),
          m(msg("Sign in to T3 Connect with the account this environment is linked to.")),
          m(msg("Sign in")),
        );
      }

      const search = new URLSearchParams(queryOf(h.props.request));
      const environment = model.environment;
      const footer = h.div.class("mt-6 flex flex-wrap gap-2").children(
        environment
          ? LinkButton(h, {
              href: `${new URL("/connect-agent", environment.url).toString()}?${search.toString()}`,
              external: false,
              variant: "link",
              size: "sm",
            }).children(m(msg("Use a sign-in code instead")))
          : null,
        Button(h, {
          type: "button",
          variant: "link",
          size: "sm",
          onPress: ApproveAgentMessage.PressedUseAnotherAccount(),
        }).children(m(msg("Use another account"))),
      );

      const loaded = model.loaded;
      if (loaded._tag === "Loading") {
        return StandalonePage(h, [
          StandalonePageHeader(h, {
            context,
            title: m(msg("Checking the sign-in request")),
            description: m(msg("One moment while this environment verifies the agent's request.")),
          }),
          h.div.class("mt-6 text-muted-foreground").children(Spinner(h, { size: 20 })),
        ]);
      }
      if (loaded._tag === "Invalid") {
        return StandalonePage(h, [
          StandalonePageHeader(h, {
            context,
            title:
              loaded.deviceCode === undefined
                ? m(msg("This sign-in cannot continue"))
                : m(msg("Waiting for approval")),
            description: m(loaded.message),
          }),
          h.p.class("mt-4 text-sm text-muted-foreground").children(
            loaded.deviceCode === undefined
              ? m(msg("Close this page and start the sign-in again from your agent."))
              : interleave(
                  m(
                    msg`On a device already connected to this environment, open Settings → Sharing & access and approve the code. Or run ${{ command: slot("command") }} on the environment's machine. Then reload this page.`,
                  ),
                  {
                    command: h.code.children(`t3 auth connect-device approve ${loaded.deviceCode}`),
                  },
                ),
          ),
          footer,
        ]);
      }
      const { details } = loaded;
      const access = chosenAccess(model, details);
      const canApprove =
        model.armed &&
        model.pending === null &&
        access !== null &&
        resolveApprovalDecision({ code: "", access, details }) !== null;
      const toThisComputer = isLoopbackHost(
        URL.parse(`http://${details.redirectHost}`)?.hostname ?? "",
      );
      return StandalonePage(h, [
        StandalonePageHeader(h, {
          context,
          title: m(msg`Connect ${{ app: details.clientName }}`),
          description: environment
            ? m(
                msg`This agent wants to use the threads in every project on ${{ environmentLabel: environment.label }} (${{ environmentHost: details.environmentHost }}).`,
              )
            : m(
                msg`This agent wants to use the threads in every project on ${{ environmentHost: details.environmentHost }}.`,
              ),
        }),
        h.dl
          .class("mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm")
          .children(
            h.dt
              .class("text-muted-foreground")
              .children(m(msg({ context: "the app requesting access" })`App`)),
            h.dd
              .class("min-w-0 break-words")
              .children(m(msg`${{ clientName: details.clientName }} · name set by the app`)),
            h.dt.class("text-muted-foreground").children(m(msg("Access goes to"))),
            h.dd
              .class("min-w-0 font-medium break-words")
              .children(
                toThisComputer
                  ? m(
                      msg`${{ redirectHost: details.redirectHost }} on the computer that opened this page`,
                    )
                  : m(
                      msg`${{ redirectHost: details.redirectHost }} · whoever runs it gets this access`,
                    ),
              ),
          ),
        h.p
          .class("mt-2 text-xs text-muted-foreground")
          .children(m(msg("Only approve a sign-in you just started."))),
        h.form
          .class("mt-6 space-y-5")
          .on("submit", ApproveAgentMessage.SubmittedApproval())
          .children(
            h.div.class("space-y-2").children(
              h.span
                .attr("id", "approve-agent-access-label")
                .class("text-sm font-medium")
                .children(m(msg("What it may do"))),
              h.div
                .attr("role", "radiogroup")
                .attr("aria-labelledby", "approve-agent-access-label")
                .class("flex flex-col gap-2")
                .children(
                  AuthMcpClientAccess.literals.map((option) => {
                    const selected = option === access;
                    const disabledReason = ceilingReason(details, option, m);
                    return PlainButton(h, {
                      onPress: ApproveAgentMessage.SelectedAccess({ access: option }),
                      props: { disabled: disabledReason !== undefined },
                    })
                      .key(option)
                      .attr("role", "radio")
                      .attr("aria-checked", selected ? "true" : "false")
                      .class(
                        "flex items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition disabled:opacity-50",
                        selected
                          ? "border-primary bg-primary/10"
                          : "border-border hover:bg-surface-raised/50",
                      )
                      .children(
                        h.span
                          .attr("aria-hidden", "true")
                          .class(
                            "mt-1 size-3 shrink-0 rounded-full border-2",
                            selected ? "border-primary bg-primary" : "border-muted-foreground/50",
                          ),
                        h.span
                          .class("min-w-0")
                          .children(
                            h.span
                              .class("block text-sm font-medium text-foreground")
                              .children(m(ACCESS_CONFIG[option].label)),
                            h.span
                              .class("block text-xs text-muted-foreground")
                              .children(disabledReason ?? m(ACCESS_CONFIG[option].description)),
                          ),
                      );
                  }),
                ),
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  m(
                    msg(
                      "Beyond read only, it can start, message and stop threads, and none of them can run with more than the mode you pick.",
                    ),
                  ),
                ),
            ),
            model.error === null
              ? null
              : Alert(h, { variant: "error", size: "sm" }).children(m(model.error)),
            h.div.class("flex flex-wrap gap-2").children(
              Button(h, {
                variant: "default",
                size: "sm",
                type: "submit",
                disabled: !canApprove,
              }).children(
                model.pending === "approve"
                  ? m(msg("Approving…"))
                  : access === null
                    ? m(msg("Choose what it may do"))
                    : m(msg`Approve ${{ level: m(ACCESS_CONFIG[access].label) }}`),
              ),
              Button(h, {
                variant: "outline",
                size: "sm",
                onPress: ApproveAgentMessage.PressedDeny(),
                disabled: model.pending !== null,
              }).children(model.pending === "deny" ? m(msg("Denying…")) : m(msg("Deny"))),
            ),
          ),
        footer,
      ]);
    },
  })
  .pipe(
    Component.provide([
      OpenCloudSignIn.layer,
      SignOutOfCloud.layer,
      LoadConnectApproval.layer,
      DecideConnectApproval.layer,
      ArmConnectApprove.layer,
    ]),
  );
