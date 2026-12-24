import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { ChatGptHandoffInput, ChatGptTransferredProfile } from "@t3tools/contracts/providerSetup";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { codexAuthHandoffUrl } from "@t3tools/shared/codexAuthHandoff";
import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronRight, ExternalLink } from "lucide";

import { AgentsAuthState, AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import {
  AgentsChatGptHandoff,
  AgentsInstallState,
} from "../../domain/settings/AgentsProvidersModel.ts";
import { I18n } from "../../i18n/I18n.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import {
  Button,
  Dialog,
  Input,
  LinkButton,
  LucideIcon,
  RadioGroup,
  Settings,
} from "../../ui/index.ts";
import {
  isInstallRunning,
  isSavedProfile,
  pickerSelection,
  settleAuthorizationPage,
  settleProviderInstall,
} from "./AgentsCodexSetupLogic.ts";

// apps/web's ManagedCodexSetup (settings presentation): T3 Code's own Codex runtime, signed in
// with a ChatGPT account. Auth and install state are pushed per instance, so they are queries.

const Target = { environmentId: Schema.NullOr(EnvironmentId), instanceId: ProviderInstanceId };

export class LiveCodexAuth extends Query.StreamService<LiveCodexAuth>()(
  "settings-agents/LiveCodexAuth",
  { args: Target, success: AgentsAuthState, error: SettingsAgentsApi.SettingsAgentsError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) =>
        ({ instanceId }) =>
          Stream.concat(
            Stream.fromEffect(api.providerAuthState(instanceId)),
            api.providerAuthUpdates(instanceId),
          ),
    ),
  );
}

export class LiveCodexInstall extends Query.StreamService<LiveCodexInstall>()(
  "settings-agents/LiveCodexInstall",
  { args: Target, success: AgentsInstallState, error: SettingsAgentsApi.SettingsAgentsError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) =>
        ({ instanceId }) =>
          api.providerInstallUpdates(instanceId),
    ),
  );
}

const Failure = SettingsAgentsApi.SettingsAgentsError;

class StartCodexInstall extends Command.Service<StartCodexInstall>()(
  "settings/AgentsCodexSetup/StartCodexInstall",
  { args: { instanceId: ProviderInstanceId }, success: AgentsInstallState, error: Failure },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) =>
        ({ instanceId }) =>
          api.startProviderInstall(instanceId),
    ),
  );
}

class CancelCodexInstall extends Command.Service<CancelCodexInstall>()(
  "settings/AgentsCodexSetup/CancelCodexInstall",
  {
    args: { instanceId: ProviderInstanceId, operationId: Schema.String },
    success: Schema.Void,
    error: Failure,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) => (input) => api.cancelProviderInstall(input).pipe(Effect.asVoid),
    ),
  );
}

const StartedSignIn = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("flow"),
    state: AgentsAuthState,
    /** The server can't receive the redirect; this client (the desktop app or the user) does. */
    clientCallback: Schema.Boolean,
    /** A browser away from the environment can't receive the callback; the user pastes it. */
    remoteWeb: Schema.Boolean,
    returnUrl: Schema.String,
  }),
  // A local primary environment signs in for this remote one and hands the profile over.
  Schema.Struct({
    kind: Schema.Literal("handoff"),
    primaryEnvironmentId: EnvironmentId,
    input: ChatGptHandoffInput,
  }),
]);

/** apps/web's signIn, routed as its readSignInRouting decides when the sign-in starts. */
class StartCodexSignIn extends Command.Service<StartCodexSignIn>()(
  "settings/AgentsCodexSetup/StartCodexSignIn",
  {
    args: { instanceId: ProviderInstanceId, methodId: Schema.String },
    success: StartedSignIn,
    error: Failure,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) =>
      Effect.fn("AgentsCodexSetup.startSignIn")(function* ({ instanceId, methodId }) {
        const routing = yield* api.signInRouting;
        const returnUrl = yield* api.signInReturnUrl(instanceId);
        if (routing.primaryAuthEnvironmentId !== null) {
          const profile = yield* api.chatGptReconnectProfile({ instanceId, methodId });
          const attemptId = yield* Effect.sync(() => SecureRandom.uuidV4Unsafe());
          return {
            kind: "handoff" as const,
            primaryEnvironmentId: routing.primaryAuthEnvironmentId,
            input: {
              instanceId,
              environmentId: routing.environmentId,
              attemptId,
              returnUrl,
              profile,
            },
          };
        }
        const state = yield* api.startProviderAuthMethod({
          instanceId,
          methodId,
          returnUrl,
          callbackMode: routing.clientCallback ? "client" : "server",
        });
        return {
          kind: "flow" as const,
          state,
          clientCallback: routing.clientCallback,
          remoteWeb: routing.remoteWeb,
          returnUrl,
        };
      }),
    ),
  );
}

/** Hands the profile the primary environment signed in to over to this instance. */
class ImportCodexProfile extends Command.Service<ImportCodexProfile>()(
  "settings/AgentsCodexSetup/ImportCodexProfile",
  {
    args: {
      instanceId: ProviderInstanceId,
      profile: ChatGptTransferredProfile,
    },
    success: Schema.Void,
    error: Failure,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) => (input) => api.chatGptImportProfile(input).pipe(Effect.asVoid),
    ),
  );
}

type CaughtCallback = typeof CaughtCallback.Type;
const CaughtCallback = Schema.Union([
  /** No desktop bridge: the page opened like any other link. */
  Schema.Struct({ kind: Schema.Literal("opened"), opened: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("completed"), error: Schema.NullOr(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("failed") }),
]);

/**
 * apps/web's openPage on desktop: the app opens the page and catches the provider's redirect
 * itself, then completes the flow. `switch`: a new page stops catching the previous one, and
 * an interrupted catch tells the bridge to let go of its page.
 */
class CatchCodexCallback extends Command.Service<CatchCodexCallback>()(
  "settings/AgentsCodexSetup/CatchCodexCallback",
  {
    args: { instanceId: ProviderInstanceId, flowId: Schema.String, url: Schema.String },
    success: CaughtCallback,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      const host = yield* DesktopHost.DesktopHost;
      const opened = (url: string): Effect.Effect<CaughtCallback> =>
        Effect.map(api.openSignInPage(url), (ok) => ({ kind: "opened", opened: ok }));
      const complete = (input: {
        readonly instanceId: ProviderInstanceId;
        readonly flowId: string;
        readonly callbackUrl: string;
      }): Effect.Effect<CaughtCallback> =>
        api.completeProviderAuth(input).pipe(
          Effect.match({
            onFailure: (error): CaughtCallback => ({ kind: "completed", error: errorText(error) }),
            onSuccess: (): CaughtCallback => ({ kind: "completed", error: null }),
          }),
        );
      return ({ instanceId, flowId, url }) =>
        host.receiveProviderAuthCallback(url).pipe(
          Effect.onInterrupt(() => Effect.ignore(host.cancelProviderAuthCallback(url))),
          Effect.matchEffect({
            onFailure: (error): Effect.Effect<CaughtCallback> =>
              error._tag === "DesktopHostUnavailableError"
                ? opened(url)
                : Effect.succeed({ kind: "failed" }),
            onSuccess: (callbackUrl) => complete({ instanceId, flowId, callbackUrl }),
          }),
        );
    }),
  );
}

class CancelCodexSignIn extends Command.Service<CancelCodexSignIn>()(
  "settings/AgentsCodexSetup/CancelCodexSignIn",
  {
    args: { instanceId: ProviderInstanceId, flowId: Schema.String },
    success: Schema.Void,
    error: Failure,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) => (input) => api.cancelProviderAuth(input).pipe(Effect.asVoid),
    ),
  );
}

class CompleteCodexSignIn extends Command.Service<CompleteCodexSignIn>()(
  "settings/AgentsCodexSetup/CompleteCodexSignIn",
  {
    args: { instanceId: ProviderInstanceId, flowId: Schema.String, callbackUrl: Schema.String },
    success: Schema.Void,
    error: Failure,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) => (input) => api.completeProviderAuth(input).pipe(Effect.asVoid),
    ),
  );
}

class DisconnectCodex extends Command.Service<DisconnectCodex>()(
  "settings/AgentsCodexSetup/DisconnectCodex",
  {
    args: { instanceId: ProviderInstanceId },
    success: Schema.Void,
    error: Failure,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) =>
        ({ instanceId }) =>
          api.logoutProvider(instanceId).pipe(Effect.asVoid),
    ),
  );
}

class RemoveCodexAccount extends Command.Service<RemoveCodexAccount>()(
  "settings/AgentsCodexSetup/RemoveCodexAccount",
  {
    args: { instanceId: ProviderInstanceId, methodId: Schema.String },
    success: Schema.Void,
    error: Failure,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) => (input) => api.removeProviderAuthMethod(input).pipe(Effect.asVoid),
    ),
  );
}

/** The server doesn't refresh the provider when a flow succeeds, so the page asks it to. */
class RefreshCodexProvider extends Command.Service<RefreshCodexProvider>()(
  "settings/AgentsCodexSetup/RefreshCodexProvider",
  {
    args: { instanceId: ProviderInstanceId },
    success: Schema.Void,
    error: Failure,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) =>
        ({ instanceId }) =>
          api.refreshProviders(instanceId),
    ),
  );
}

/** apps/web's openPage: the system browser on desktop, a new tab otherwise. */
class OpenCodexSignInPage extends Command.Service<OpenCodexSignInPage>()(
  "settings/AgentsCodexSetup/OpenCodexSignInPage",
  { args: { url: Schema.String }, success: Schema.Boolean },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) =>
        ({ url }) =>
          api.openSignInPage(url),
    ),
  );
}

export const CodexProviderFacts = Schema.Struct({
  authenticated: Schema.Boolean,
  email: Schema.NullOr(Schema.String),
  canInstall: Schema.Boolean,
  canAuthenticate: Schema.Boolean,
});
export type CodexProviderFacts = typeof CodexProviderFacts.Type;

/** What the setup reads from the fetched provider row. */
export const codexProviderFacts = (row: {
  readonly live?:
    | {
        readonly authStatus: string;
        readonly authEmail: string | null;
        readonly canInstall?: boolean | undefined;
        readonly canAuthenticate: boolean;
      }
    | undefined;
}): CodexProviderFacts | null =>
  row.live === undefined
    ? null
    : {
        authenticated: row.live.authStatus === "authenticated",
        email: row.live.authEmail,
        canInstall: row.live.canInstall === true,
        canAuthenticate: row.live.canAuthenticate,
      };

export const CodexSetupProps = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  instanceId: ProviderInstanceId,
  provider: Schema.NullOr(CodexProviderFacts),
  enabled: Schema.Boolean,
  readOnly: Schema.Boolean,
  /** The add-account dialog starts setup as soon as the new instance can install. */
  autoStart: Schema.Boolean,
  allowExistingCli: Schema.Boolean,
});

export const CodexSetupEvents = UiSchema.TaggedEnum({
  RequestedExistingCli: {},
  CancelledSignIn: {},
});

const CodexSetupMessage = UiSchema.TaggedEnum({
  ReceivedAuth: { state: AgentsAuthState },
  ReceivedInstall: { state: AgentsInstallState },
  PressedConnect: {},
  PressedDifferentAccount: {},
  PressedExistingCli: {},
  PressedChangeAccount: {},
  ClosedPicker: {},
  ChangedPickerSelection: { value: Schema.String },
  PressedPickerContinue: {},
  PressedRemoveConnection: { methodId: Schema.String },
  PressedDisconnect: {},
  PressedUpdateCodex: {},
  PressedCancelSignIn: {},
  PressedCancelInstall: {},
  PressedOpenPage: {},
  ToggledCallbackHelp: {},
  ChangedCallbackUrl: { value: Schema.String },
  SubmittedCallbackUrl: {},
  StartedInstall: {
    methodId: Schema.NullOr(Schema.String),
    state: Schema.NullOr(AgentsInstallState),
    error: Schema.NullOr(Schema.String),
  },
  StartedSignIn: { started: Schema.NullOr(StartedSignIn), error: Schema.NullOr(Schema.String) },
  CompletedCallback: { flowId: Schema.String, error: Schema.NullOr(Schema.String) },
  CompletedRun: { error: Schema.NullOr(Schema.String) },
  OpenedPage: { opened: Schema.Boolean },
  CaughtCallback: { url: Schema.String, result: CaughtCallback },
  ReceivedHandoff: { state: AgentsChatGptHandoff },
  FailedHandoff: {},
  PressedRetryTransfer: {},
  CompletedImport: { error: Schema.NullOr(Schema.String) },
});
type CodexSetupMessage = typeof CodexSetupMessage.Type;
const Msg = CodexSetupMessage;

const CodexSetupModel = Schema.Struct({
  pending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /** This client started a sign-in (or a handoff) and waits for the provider to report it. */
  awaiting: Schema.NullOr(Schema.Literals(["sign-in", "handoff"])),
  pickerOpen: Schema.Boolean,
  pickerSelection: Schema.NullOr(Schema.String),
  requestedMethodId: Schema.String,
  callbackHelpOpen: Schema.Boolean,
  /** The pasted redirect URL carries the authorization code; `restore` clears it. */
  callbackDraft: Schema.Struct({ flowId: Schema.String, value: Schema.String }),
  autoStartHandled: Schema.Boolean,
  remoteWeb: Schema.Boolean,
  clientCallback: Schema.Boolean,
  returnUrl: Schema.NullOr(Schema.String),
  /** The primary environment's sign-in running for this instance. */
  handoff: Schema.NullOr(
    Schema.Struct({ primaryEnvironmentId: EnvironmentId, input: ChatGptHandoffInput }),
  ),
  /** What the handoff last reported; a finished one carries credentials, so `restore` clears it. */
  handoffState: Schema.NullOr(AgentsChatGptHandoff),
  handoffOpened: Schema.Boolean,
  importedAttempt: Schema.NullOr(Schema.String),
  transferFailed: Schema.Boolean,
  /** The sign-in page whose redirect the desktop app is catching. */
  receiving: Schema.NullOr(Schema.String),
  /** An install this client started, to sign in with `methodId` once it lands. */
  afterInstall: Schema.NullOr(
    Schema.Struct({ started: AgentsInstallState, methodId: Schema.String }),
  ),
  /** The flow whose page opens once it waits on the browser. */
  openFlow: Schema.NullOr(Schema.String),
  refreshedFlow: Schema.NullOr(Schema.String),
});
type CodexSetupModel = typeof CodexSetupModel.Type;

type H = Html.H<CodexSetupMessage>;

const errorText = (error: SettingsAgentsApi.SettingsAgentsError) =>
  SettingsAgentsApi.settingsAgentsErrorText(error);

const toRun = Command.match({
  onSuccess: () => Msg.CompletedRun({ error: null }),
  onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
    Msg.CompletedRun({ error: errorText(error) }),
});

const authOf = (result: AsyncResult.AsyncResult<AgentsAuthState, unknown>) =>
  AsyncResult.isSuccess(result) ? result.value : null;
const installOf = (result: AsyncResult.AsyncResult<AgentsInstallState, unknown>) =>
  AsyncResult.isSuccess(result) ? result.value : null;

const CodexSetupDefinition = Html.component({
  name: "CodexSetup",
  props: CodexSetupProps,
  model: CodexSetupModel,
  message: CodexSetupMessage,
  events: CodexSetupEvents,
  reads: { i18n: I18n },
  queries: {
    auth: {
      query: LiveCodexAuth,
      args: ({ props }) => ({ environmentId: props.environmentId, instanceId: props.instanceId }),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? Msg.ReceivedAuth({ state: result.value }) : undefined,
    },
    install: {
      query: LiveCodexInstall,
      args: ({ props }) => ({ environmentId: props.environmentId, instanceId: props.instanceId }),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? Msg.ReceivedInstall({ state: result.value }) : undefined,
    },
  },
  // A pasted redirect URL carries the authorization code; in-flight steps wait on nothing after Back.
  restore: (model) => ({
    ...model,
    callbackDraft: { flowId: "", value: "" },
    pending: false,
    afterInstall: null,
    openFlow: null,
    handoff: null,
    handoffState: null,
    receiving: null,
  }),
});

/** The derived state apps/web's ManagedCodexSetup reads on each render. */
function derive(
  props: typeof CodexSetupProps.Type,
  model: CodexSetupModel,
  queries: {
    readonly auth: AsyncResult.AsyncResult<AgentsAuthState, unknown>;
    readonly install: AsyncResult.AsyncResult<AgentsInstallState, unknown>;
  },
) {
  // A handoff's own sign-in stands in for this instance's until the profile arrives.
  const auth =
    model.handoffState?.phase === "auth" ? model.handoffState.state : authOf(queries.auth);
  const installation = installOf(queries.install);
  const authenticated = props.provider?.authenticated === true;
  const installed = installation?.installedVersion != null;
  const updateAvailable =
    installed &&
    installation?.source !== "local" &&
    installation?.version != null &&
    installation.version !== installation.installedVersion;
  const awaiting =
    model.awaiting !== null &&
    !authenticated &&
    auth?.phase !== "failed" &&
    auth?.phase !== "cancelled";
  const finishingSignIn = awaiting && (auth?.phase === "succeeded" || model.awaiting === "handoff");
  const startingAutomatically = props.autoStart && !model.autoStartHandled;
  const waitingForAuthState =
    awaiting && model.awaiting === "sign-in" && (auth === null || auth.phase === "idle");
  const authInProgress =
    finishingSignIn ||
    waitingForAuthState ||
    model.handoff !== null ||
    auth?.phase === "starting" ||
    auth?.phase === "waiting" ||
    auth?.phase === "verifying";
  const installActive = isInstallRunning(installation);
  const authActive = startingAutomatically || authInProgress || (model.pending && !installActive);
  const queryFailed = AsyncResult.isFailure(queries.auth) || AsyncResult.isFailure(queries.install);
  const unavailable = props.readOnly || !props.enabled || model.pending || queryFailed;
  const busy = model.pending || authInProgress || installActive;
  const methods = auth?.methods ?? [];
  return {
    auth,
    installation,
    authenticated,
    installed,
    updateAvailable,
    finishingSignIn,
    startingAutomatically,
    authInProgress,
    installActive,
    authActive,
    queryFailed,
    unavailable,
    busy,
    methods,
    hasSavedAccount: methods.some((method) => isSavedProfile(method.id)),
    reconnectEmail: methods.find((method) => method.id === "chatgpt")?.accountEmail ?? null,
    requestedAccountEmail:
      methods.find((method) => method.id === model.requestedMethodId)?.accountEmail ?? null,
  };
}

type Step = Component.Update<
  CodexSetupModel,
  CodexSetupMessage,
  typeof CodexSetupEvents.Type,
  typeof CodexSetupProps.Type
>;

const openPlain = (url: string) =>
  OpenCodexSignInPage.make({ url }).pipe(Command.map((opened) => Msg.OpenedPage({ opened })));

/**
 * apps/web's openPage: with a client callback the desktop app catches the redirect (a second
 * press while it waits only reopens the page); otherwise the page opens like a link.
 */
const openPage = (
  $: Step,
  url: string,
  flowId: string | null,
  viaClientCallback: boolean,
  patch: Partial<CodexSetupModel> = {},
) =>
  viaClientCallback && flowId !== null && $.model.receiving !== url
    ? $.evolve({ ...patch, receiving: url }).run(
        CatchCodexCallback.make({ instanceId: $.props.instanceId, flowId, url }).pipe(
          Command.map((result) => Msg.CaughtCallback({ url, result })),
        ),
      )
    : $.evolve(patch).run(openPlain(url));

/** apps/web's transferProfile: import the handoff's profile into this instance. */
const transfer = (
  $: Step,
  profile: ChatGptTransferredProfile,
  patch: Partial<CodexSetupModel> = {},
) =>
  $.model.pending
    ? $.evolve(patch)
    : $.evolve({ ...patch, pending: true, error: null }).run(
        ImportCodexProfile.make({ instanceId: $.props.instanceId, profile }).pipe(
          Command.match({
            onSuccess: () => Msg.CompletedImport({ error: null }),
            onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
              Msg.CompletedImport({ error: errorText(error) }),
          }),
        ),
      );

const signIn = ($: Step, methodId: string, patch: Partial<CodexSetupModel>) =>
  $.evolve({ ...patch, pending: true, error: null, requestedMethodId: methodId }).run(
    StartCodexSignIn.make({ instanceId: $.props.instanceId, methodId }).pipe(
      Command.match({
        onSuccess: (started) => Msg.StartedSignIn({ started, error: null }),
        onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
          Msg.StartedSignIn({ started: null, error: errorText(error) }),
      }),
    ),
  );

/** apps/web's setup: install or update the runtime first, then sign in with `methodId`. */
const setup = (
  $: Step,
  view: ReturnType<typeof derive>,
  methodId: string,
  patch: Partial<CodexSetupModel> = {},
) => {
  if (view.unavailable || view.busy) return patch.pickerOpen === false ? $.evolve(patch) : $.model;
  if (view.installed && !view.updateAvailable) return signIn($, methodId, patch);
  return $.evolve({ ...patch, pending: true, error: null }).run(
    StartCodexInstall.make({ instanceId: $.props.instanceId }).pipe(
      Command.match({
        onSuccess: (state) => Msg.StartedInstall({ methodId, state, error: null }),
        onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
          Msg.StartedInstall({ methodId, state: null, error: errorText(error) }),
      }),
    ),
  );
};

const CodexSetupNoDeps = CodexSetupDefinition.make({
  init: () => ({
    pending: false,
    error: null,
    awaiting: null,
    pickerOpen: false,
    pickerSelection: null,
    requestedMethodId: "chatgpt",
    callbackHelpOpen: false,
    callbackDraft: { flowId: "", value: "" },
    autoStartHandled: false,
    remoteWeb: false,
    clientCallback: false,
    returnUrl: null,
    handoff: null,
    handoffState: null,
    handoffOpened: false,
    importedAttempt: null,
    transferFailed: false,
    receiving: null,
    afterInstall: null,
    openFlow: null,
    refreshedFlow: null,
  }),
  update: {
    ReceivedAuth: ($, { state }) => {
      const failed = state.phase === "failed" || state.phase === "cancelled";
      const awaiting = failed ? null : $.model.awaiting;
      const refresh =
        awaiting !== null && state.phase === "succeeded" && state.flowId !== $.model.refreshedFlow;
      const page =
        $.model.openFlow === null ? undefined : settleAuthorizationPage(state, $.model.openFlow);
      const patch = {
        awaiting,
        refreshedFlow: refresh ? state.flowId : $.model.refreshedFlow,
        openFlow: page === undefined ? $.model.openFlow : null,
      };
      const next =
        typeof page === "string"
          ? openPage($, page, state.flowId, $.model.clientCallback, patch)
          : $.evolve(patch);
      // apps/web fires this refresh and moves on; the pushed provider shows the result.
      return refresh
        ? next.run(
            RefreshCodexProvider.make({ instanceId: $.props.instanceId }).pipe(
              Command.match({ onSuccess: () => Component.noop, onFailure: () => Component.noop }),
            ),
          )
        : next;
    },
    ReceivedInstall: ($, { state }) => {
      const after = $.model.afterInstall;
      const ready = after === null ? undefined : settleProviderInstall(after.started, state);
      if (after !== null && ready !== undefined) {
        return ready
          ? signIn($, after.methodId, { afterInstall: null })
          : $.evolve({ afterInstall: null });
      }
      // apps/web's auto-start: once the new instance can install, set it up unasked.
      const view = derive($.props, $.model, $.queries);
      return $.props.autoStart &&
        !$.model.autoStartHandled &&
        !view.unavailable &&
        !view.busy &&
        $.props.provider?.canInstall === true
        ? setup($, view, "chatgpt", { autoStartHandled: true })
        : $.model;
    },
    PressedConnect: ($) => {
      const view = derive($.props, $.model, $.queries);
      return view.hasSavedAccount
        ? $.evolve({ pickerOpen: true, pickerSelection: null })
        : setup($, view, "chatgpt");
    },
    PressedDifferentAccount: ($) =>
      setup($, derive($.props, $.model, $.queries), "chatgpt-change-account"),
    PressedExistingCli: ($) => $.emit(CodexSetupEvents.RequestedExistingCli()),
    PressedChangeAccount: ($) => $.evolve({ pickerOpen: true, pickerSelection: null }),
    ClosedPicker: ($) => $.evolve({ pickerOpen: false }),
    ChangedPickerSelection: ($, { value }) => $.evolve({ pickerSelection: value }),
    PressedPickerContinue: ($) => {
      const view = derive($.props, $.model, $.queries);
      const methodId = pickerSelection(view.methods, $.model.pickerSelection);
      return setup(
        $,
        view,
        view.methods.some((method) => method.id === methodId) ? methodId : "chatgpt-change-account",
        { pickerOpen: false },
      );
    },
    PressedRemoveConnection: ($, { methodId }) =>
      $.model.pending
        ? $.model
        : $.evolve({ pending: true, error: null }).run(
            RemoveCodexAccount.make({ instanceId: $.props.instanceId, methodId }).pipe(toRun),
          ),
    PressedDisconnect: ($) =>
      $.model.pending
        ? $.model
        : $.evolve({ pending: true, error: null }).run(
            DisconnectCodex.make({ instanceId: $.props.instanceId }).pipe(toRun),
          ),
    PressedUpdateCodex: ($) =>
      $.model.pending
        ? $.model
        : $.evolve({ pending: true, error: null }).run(
            StartCodexInstall.make({ instanceId: $.props.instanceId }).pipe(toRun),
          ),
    PressedCancelSignIn: ($) => {
      if ($.model.handoff !== null) {
        return $.evolve({
          awaiting: null,
          handoff: null,
          handoffState: null,
          afterInstall: null,
          openFlow: null,
        }).emit(CodexSetupEvents.CancelledSignIn());
      }
      const flowId = authOf($.queries.auth)?.flowId;
      if (!flowId || $.model.pending) return $.model;
      return $.evolve({
        awaiting: null,
        afterInstall: null,
        openFlow: null,
        receiving: null,
        pending: true,
        error: null,
      })
        .run(
          Command.interrupt(CatchCodexCallback),
          CancelCodexSignIn.make({ instanceId: $.props.instanceId, flowId }).pipe(toRun),
        )
        .emit(CodexSetupEvents.CancelledSignIn());
    },
    PressedCancelInstall: ($) => {
      const operationId = installOf($.queries.install)?.operationId;
      if (!operationId || $.model.pending) return $.model;
      return $.evolve({ afterInstall: null, openFlow: null, pending: true, error: null }).run(
        CancelCodexInstall.make({ instanceId: $.props.instanceId, operationId }).pipe(toRun),
      );
    },
    PressedOpenPage: ($) => {
      const auth = derive($.props, $.model, $.queries).auth;
      return auth?.url
        ? openPage($, auth.url, auth.flowId, $.model.handoff === null && $.model.clientCallback)
        : $.model;
    },
    ToggledCallbackHelp: ($) => $.evolve({ callbackHelpOpen: !$.model.callbackHelpOpen }),
    ChangedCallbackUrl: ($, { value }) =>
      $.evolve({ callbackDraft: { flowId: authOf($.queries.auth)?.flowId ?? "", value } }),
    SubmittedCallbackUrl: ($) => {
      const flowId = authOf($.queries.auth)?.flowId;
      const value =
        $.model.callbackDraft.flowId === flowId ? $.model.callbackDraft.value.trim() : "";
      if (!flowId || value.length === 0 || $.model.pending) return $.model;
      return $.evolve({ pending: true, error: null }).run(
        CompleteCodexSignIn.make({
          instanceId: $.props.instanceId,
          flowId,
          callbackUrl: value,
        }).pipe(
          Command.match({
            onSuccess: () => Msg.CompletedCallback({ flowId, error: null }),
            onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
              Msg.CompletedCallback({ flowId, error: errorText(error) }),
          }),
        ),
      );
    },
    StartedInstall: ($, { methodId, state, error }) => {
      if (state === null || methodId === null) return $.evolve({ pending: false, error });
      const ready = settleProviderInstall(state, installOf($.queries.install));
      return ready === undefined
        ? $.evolve({ pending: false, error, afterInstall: { started: state, methodId } })
        : ready
          ? signIn($, methodId, {})
          : $.evolve({ pending: false, error });
    },
    StartedSignIn: ($, { started, error }) => {
      if (started === null) return $.evolve({ pending: false, error });
      if (started.kind === "handoff") {
        return $.evolve({
          pending: false,
          transferFailed: false,
          handoff: { primaryEnvironmentId: started.primaryEnvironmentId, input: started.input },
          handoffState: null,
          handoffOpened: false,
          returnUrl: started.input.returnUrl,
        });
      }
      const flowId = started.state.flowId;
      // A remote browser can't receive the callback, so the user opens the page from the card.
      const page =
        started.remoteWeb || flowId === null
          ? null
          : settleAuthorizationPage(started.state, flowId);
      const patch = {
        pending: false,
        awaiting: "sign-in" as const,
        transferFailed: false,
        remoteWeb: started.remoteWeb,
        clientCallback: started.clientCallback,
        returnUrl: started.returnUrl,
        openFlow: page === undefined ? flowId : null,
      };
      return typeof page === "string"
        ? openPage($, page, flowId, started.clientCallback, patch)
        : $.evolve(patch);
    },
    ReceivedHandoff: ($, { state }) => {
      const handoff = $.model.handoff;
      if (handoff === null) return $.model;
      if (state.phase === "finished") {
        const attemptId = handoff.input.attemptId;
        if ($.model.importedAttempt === attemptId) return $.evolve({ handoffState: state });
        return transfer($, state.profile, { handoffState: state, importedAttempt: attemptId });
      }
      if (state.state.phase === "failed" || state.state.phase === "cancelled") {
        return $.evolve({
          handoff: null,
          handoffState: null,
          error:
            state.state.message ??
            messagesFor($.reads.i18n.locale)(msg("ChatGPT sign-in could not finish. Try again.")),
        });
      }
      const page = settleAuthorizationPage(state.state, null);
      return typeof page === "string" && !$.model.handoffOpened
        ? $.evolve({ handoffState: state, handoffOpened: true }).run(openPlain(page))
        : $.evolve({ handoffState: state });
    },
    FailedHandoff: ($) =>
      $.model.handoff === null
        ? $.model
        : $.evolve({
            handoff: null,
            handoffState: null,
            error: messagesFor($.reads.i18n.locale)(
              msg("ChatGPT sign-in on the primary environment was interrupted. Try again."),
            ),
          }),
    PressedRetryTransfer: ($) =>
      $.model.handoffState?.phase === "finished" && $.model.transferFailed
        ? transfer($, $.model.handoffState.profile)
        : $.model,
    CompletedImport: ($, { error }) =>
      error === null
        ? $.evolve({
            pending: false,
            awaiting: "handoff",
            handoff: null,
            handoffState: null,
            transferFailed: false,
          })
        : $.evolve({ pending: false, error, transferFailed: true }),
    CaughtCallback: ($, { url, result }) => {
      const receiving = $.model.receiving === url ? null : $.model.receiving;
      const failed = messagesFor($.reads.i18n.locale)(
        msg("Could not finish sign-in on this computer. Try again."),
      );
      return result.kind === "opened"
        ? $.evolve({ receiving, error: result.opened ? $.model.error : failed })
        : result.kind === "failed"
          ? $.evolve({ receiving, error: failed })
          : $.evolve({ receiving, error: result.error ?? $.model.error });
    },
    CompletedCallback: ($, { flowId, error }) =>
      $.evolve({
        pending: false,
        error,
        callbackDraft: error === null ? { flowId, value: "" } : $.model.callbackDraft,
      }),
    CompletedRun: ($, { error }) => $.evolve({ pending: false, error }),
    OpenedPage: ($, { opened }) =>
      opened
        ? $.model
        : $.evolve({
            error: messagesFor($.reads.i18n.locale)(
              msg("Could not finish sign-in on this computer. Try again."),
            ),
          }),
  },
  // The primary environment's sign-in runs while a handoff is open; OAuth isn't replayed, so the
  // subscription lives only as long as its attempt.
  subscriptions: ({ model }) => {
    const handoff = model.handoff;
    return [
      handoff === null
        ? null
        : Subscription.make(
            `chatgpt-handoff:${handoff.input.attemptId}`,
            Stream.unwrap(
              Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) =>
                api.chatGptHandoffUpdates(handoff.primaryEnvironmentId, handoff.input).pipe(
                  Stream.map((state) => Msg.ReceivedHandoff({ state })),
                  Stream.catch(() => Stream.make(Msg.FailedHandoff())),
                ),
              ),
            ),
          ),
    ];
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const props = h.props;
    const view = derive(props, model, h.queries);
    const { auth, installation } = view;
    const url = auth?.url ?? null;
    const needsManualCallback = model.remoteWeb;
    const megabytes = (bytes: number) =>
      new Intl.NumberFormat(localeOf(m), {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }).format(bytes / 1_000_000);
    const runtimeDescription =
      installation?.phase === "downloading"
        ? installation.totalBytes === null
          ? m(msg`Downloading ${{ downloaded: megabytes(installation.downloadedBytes) }} MB.`)
          : m(
              msg`Downloading ${{ downloaded: megabytes(installation.downloadedBytes) }} of ${{ total: megabytes(installation.totalBytes) }} MB.`,
            )
        : installation?.phase === "extracting"
          ? m(msg("Installing Codex."))
          : installation?.phase === "verifying"
            ? m(msg("Checking Codex."))
            : view.installed
              ? installation?.installedVersion
                ? installation.source === "local"
                  ? m(
                      msg`Using your installed Codex · v${{ version: installation.installedVersion }}.`,
                    )
                  : m(msg`Managed by T3 Code · v${{ version: installation.installedVersion }}.`)
                : installation?.source === "local"
                  ? m(msg("Using your installed Codex."))
                  : m(msg("Managed by T3 Code."))
              : (installation?.message ?? m(msg("T3 Code downloads and manages Codex for you.")));
    const accountDescription = view.finishingSignIn
      ? m(msg("Finishing sign-in..."))
      : view.installActive
        ? runtimeDescription
        : view.authActive || auth?.phase === "failed" || auth?.phase === "cancelled"
          ? auth?.phase === "waiting" && view.requestedAccountEmail
            ? m(msg`Continue as ${{ email: view.requestedAccountEmail }} on OpenAI.`)
            : (auth?.message ?? m(msg("Finish signing in in your browser.")))
          : view.authenticated
            ? props.provider?.email?.trim()
              ? m(msg`Signed in as ${{ email: props.provider.email.trim() }}.`)
              : m(msg("Signed in with ChatGPT."))
            : (view.reconnectEmail ?? m(msg("Use your ChatGPT subscription.")));

    const handoffFinished = model.handoffState?.phase === "finished";
    const waitingControl = handoffFinished
      ? Button(h, {
          size: "sm",
          variant: model.remoteWeb ? "default" : "outline",
          disabled: model.pending || !model.transferFailed,
          onPress: Msg.PressedRetryTransfer(),
        }).children(
          model.transferFailed ? m(msg("Retry connection")) : m(msg("Finishing sign-in...")),
        )
      : LinkButton(h, {
          href: url ?? "#",
          size: "sm",
          variant: model.remoteWeb ? "default" : "outline",
        })
          .attr("aria-disabled", !url || auth?.phase !== "waiting" ? "true" : undefined)
          .class(!url || auth?.phase !== "waiting" ? "pointer-events-none opacity-64" : "")
          .on("click", Msg.PressedOpenPage(), { preventDefault: true })
          .children(
            view.finishingSignIn
              ? m(msg("Finishing sign-in..."))
              : auth?.phase === "waiting"
                ? model.remoteWeb
                  ? m(msg("Open ChatGPT sign-in"))
                  : m(msg("Open sign-in page"))
                : m(msg("Signing in...")),
          );

    const callbackUrl =
      model.callbackDraft.flowId === auth?.flowId ? model.callbackDraft.value : "";
    const returnUrl = model.returnUrl;
    const handoffUrl =
      needsManualCallback &&
      url &&
      auth?.flowId &&
      returnUrl !== null &&
      props.environmentId !== null &&
      providerAuthReturnUrl(returnUrl)
        ? codexAuthHandoffUrl(
            {
              authorizationUrl: url,
              returnUrl,
              environmentId: props.environmentId,
              instanceId: props.instanceId,
              flowId: auth.flowId,
            },
            import.meta.env.DEV,
          )
        : null;
    const callbackCompletion =
      model.handoff === null && auth?.phase === "waiting" && url
        ? h.div
            .class("flex w-full flex-col gap-3 text-xs leading-relaxed text-muted-foreground")
            .children(
              h.p.children(
                m(
                  msg(
                    "If sign-in doesn't return to T3 Code, paste the URL from the final localhost page.",
                  ),
                ),
              ),
              h.form
                .class("flex flex-col gap-2 sm:flex-row sm:items-center")
                .on("submit", Msg.SubmittedCallbackUrl(), { preventDefault: true })
                .children(
                  h.div.class("min-w-0 flex-1").children(
                    Input(h, {
                      value: callbackUrl,
                      disabled: model.pending || props.readOnly,
                      onUpdate: (value) => Msg.ChangedCallbackUrl({ value }),
                    })
                      .attr("type", "password")
                      .attr("autocomplete", "off")
                      .attr("maxlength", "16384")
                      .attr("aria-label", m(msg("ChatGPT sign-in redirect URL")))
                      .attr("placeholder", m(msg("Paste the URL from the sign-in tab"))),
                  ),
                  Button(h, {
                    variant: "outline",
                    type: "submit",
                    disabled: model.pending || props.readOnly || callbackUrl.trim().length === 0,
                  }).children(m(msg("Connect"))),
                ),
              !model.remoteWeb
                ? h.div.children(
                    LinkButton(h, { href: url, size: "xs", variant: "ghost-muted" }).children(
                      m(msg("Try sign-in in your browser")),
                      LucideIcon(h, ExternalLink, { size: 14 }),
                    ),
                  )
                : null,
              handoffUrl
                ? h.details.children(
                    h.summary.class("cursor-pointer").children(m(msg("Other ways to connect"))),
                    LinkButton(h, {
                      href: handoffUrl,
                      size: "sm",
                      variant: "outline",
                      external: false,
                    })
                      .class("mt-2")
                      .children(m(msg("Use T3 desktop for automatic return"))),
                  )
                : null,
            )
        : null;
    const callbackHelpId = `codex-callback-help-${props.instanceId}`;
    const callbackFallback = needsManualCallback
      ? callbackCompletion
      : callbackCompletion
        ? h.div.class("space-y-3 text-xs leading-relaxed text-muted-foreground").children(
            h.button
              .attr("type", "button")
              .attr("aria-label", m(msg("Having trouble signing in?")))
              .attr("aria-expanded", model.callbackHelpOpen ? "true" : "false")
              .attr("aria-controls", callbackHelpId)
              .class(
                "inline-flex items-center gap-1.5 rounded-sm text-left leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              )
              .on("click", Msg.ToggledCallbackHelp())
              .children(
                m(msg("Having trouble signing in?")),
                h.span
                  .attr("aria-hidden", "true")
                  .class("inline-flex shrink-0", model.callbackHelpOpen ? "rotate-90" : "")
                  .children(LucideIcon(h, ChevronRight, { size: 12 })),
              ),
            model.callbackHelpOpen
              ? h.div
                  .attr("id", callbackHelpId)
                  .class("w-full border-t border-border/50 pt-3")
                  .children(callbackCompletion)
              : null,
          )
        : null;

    const connectButton = (label: string, disabled: boolean, onPress: CodexSetupMessage) =>
      Button(h, { size: "sm", disabled, onPress }).children(
        ProviderIcon(h, { driver: "codex", displayName: "ChatGPT", size: 16 }),
        label,
      );

    const controls = view.authActive
      ? [
          waitingControl,
          view.finishingSignIn
            ? null
            : Button(h, {
                size: "sm",
                variant: "ghost",
                disabled: model.pending || props.readOnly,
                onPress: Msg.PressedCancelSignIn(),
              }).children(m(msg("Cancel"))),
        ]
      : view.installActive
        ? [
            Button(h, {
              size: "sm",
              variant: "ghost",
              disabled: model.pending || props.readOnly,
              onPress: Msg.PressedCancelInstall(),
            }).children(m(msg("Cancel"))),
          ]
        : view.authenticated
          ? [
              view.updateAvailable
                ? Button(h, {
                    size: "sm",
                    variant: "outline",
                    disabled: view.unavailable || view.busy,
                    onPress: Msg.PressedUpdateCodex(),
                  }).children(m(msg("Update Codex")))
                : null,
              Button(h, {
                size: "sm",
                variant: "outline",
                disabled: view.unavailable || view.busy,
                onPress: Msg.PressedChangeAccount(),
              }).children(m(msg("Change account"))),
              Button(h, {
                size: "sm",
                variant: "ghost",
                disabled: view.unavailable || view.busy,
                onPress: Msg.PressedDisconnect(),
              }).children(m(msg("Disconnect"))),
            ]
          : [
              connectButton(
                model.pending
                  ? m(msg("Setting up..."))
                  : view.hasSavedAccount
                    ? m(msg("Reconnect account"))
                    : m(msg("Continue with ChatGPT")),
                view.unavailable ||
                  view.busy ||
                  (!view.installed
                    ? props.provider?.canInstall !== true
                    : props.provider?.canAuthenticate !== true),
                Msg.PressedConnect(),
              ),
              view.hasSavedAccount
                ? Button(h, {
                    size: "sm",
                    variant: "ghost",
                    disabled: view.unavailable || view.busy,
                    onPress: Msg.PressedDifferentAccount(),
                  }).children(m(msg("Use a different account")))
                : null,
              props.allowExistingCli
                ? Button(h, {
                    size: "sm",
                    variant: "ghost",
                    disabled: props.readOnly || view.busy,
                    onPress: Msg.PressedExistingCli(),
                  }).children(m(msg("Use existing CLI")))
                : null,
            ];

    const logoutWarning =
      auth?.phase === "idle" && auth.message?.startsWith("Signed out locally.")
        ? auth.message
        : null;
    const failure =
      model.error ??
      (installation?.phase === "failed"
        ? installation.message
        : view.queryFailed
          ? m(msg("Could not read Codex setup status. Reconnect and try again."))
          : null);

    return h.section
      .attr("aria-label", m(msg("Codex setup")))
      .class("divide-y divide-border/50")
      .children(
        AccountPicker(h, m, {
          open: model.pickerOpen,
          methods: view.methods,
          selection: model.pickerSelection,
          disabled: view.unavailable || view.busy,
          canRemove: !props.readOnly,
          error: model.error,
        }),
        Settings.Row(h, {
          title: m(msg("ChatGPT account")),
          description: accountDescription,
          control: h.div
            .class("flex max-w-88 flex-wrap items-center justify-end gap-2")
            .children(controls),
        }),
        view.authenticated
          ? h.div.class("flex justify-end px-3 py-1 sm:px-4").children(
              LinkButton(h, {
                href: CHATGPT_USAGE_URL,
                variant: "ghost-muted",
                size: "sm",
              }).children(m(msg("Manage usage")), LucideIcon(h, ExternalLink, { size: 14 })),
            )
          : null,
        logoutWarning
          ? h.p
              .attr("role", "alert")
              .class("px-3 py-2 text-xs text-muted-foreground sm:px-4")
              .children(logoutWarning)
          : null,
        callbackFallback ? h.div.class("px-3 py-3 sm:px-4").children(callbackFallback) : null,
        failure
          ? h.p
              .attr("role", "alert")
              .class("px-3 py-2 text-xs text-destructive sm:px-4")
              .children(failure)
          : null,
      );
  },
});

/** apps/web's ChatGptAccountPicker: reconnect a saved ChatGPT profile or use another account. */
function AccountPicker(
  h: H,
  m: M,
  options: {
    readonly open: boolean;
    readonly methods: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly canRemove: boolean;
    }>;
    readonly selection: string | null;
    readonly disabled: boolean;
    readonly canRemove: boolean;
    readonly error: string | null;
  },
) {
  const profiles = options.methods.filter((method) => isSavedProfile(method.id));
  const selected = pickerSelection(options.methods, options.selection);
  const choices = [
    ...profiles.map((profile) => ({ value: profile.id, label: profile.name })),
    { value: "chatgpt-change-account", label: m(msg("Use a different account")) },
  ];
  return Dialog.Root(h, {
    key: "chatgpt-account-picker",
    props: { open: options.open },
    onEmit: Dialog.events(h, { onClose: () => Msg.ClosedPicker() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Reconnect ChatGPT"))),
            Dialog.Description(h, dialog).children(
              m(msg("On OpenAI, sign in with the account you choose here.")),
            ),
          ),
          h.div.class("px-6 pb-6").children(
            RadioGroup.Root(h, {
              key: "chatgpt-account",
              props: {
                value: selected,
                items: choices.map((choice) => ({
                  value: choice.value,
                  disabled: options.disabled,
                })),
                disabled: options.disabled,
              },
              onEmit: ({ value }) => Msg.ChangedPickerSelection({ value }),
              view: (radioGroup) =>
                radioGroup
                  .root(h.div.attr("data-slot", "radio-group").class("flex flex-col gap-2"))
                  .attr("aria-label", m(msg("ChatGPT account to connect")))
                  .children(
                    choices.map((choice) =>
                      h.label
                        .key(choice.value)
                        .class(
                          "flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-3 text-sm",
                        )
                        .children(
                          RadioGroup.Item(h, radioGroup, {
                            value: choice.value,
                            label: choice.label,
                          }),
                          h.span
                            .class(
                              choice.value === "chatgpt-change-account"
                                ? "font-medium"
                                : "min-w-0 break-all font-medium",
                            )
                            .children(choice.label),
                        ),
                    ),
                  ),
            }),
          ),
          options.error
            ? h.p
                .attr("role", "alert")
                .class("px-6 pb-3 text-sm text-destructive")
                .children(options.error)
            : null,
          Dialog.Footer(h).children(
            profiles.find((profile) => profile.id === selected)?.canRemove
              ? Button(h, {
                  variant: "ghost",
                  disabled: options.disabled || !options.canRemove,
                  onPress: Msg.PressedRemoveConnection({ methodId: selected }),
                }).children(m(msg("Remove connection")))
              : null,
            Button(h, {
              disabled: options.disabled,
              onPress: Msg.PressedPickerContinue(),
            }).children(
              ProviderIcon(h, { driver: "codex", displayName: "ChatGPT", size: 16 }),
              m(msg("Continue with ChatGPT")),
            ),
          ),
        ],
      }),
  });
}

export const CodexSetupLayers = Layer.mergeAll(
  LiveCodexAuth.layer,
  LiveCodexInstall.layer,
  StartCodexInstall.layer,
  CancelCodexInstall.layer,
  StartCodexSignIn.layer,
  CancelCodexSignIn.layer,
  CompleteCodexSignIn.layer,
  DisconnectCodex.layer,
  RemoveCodexAccount.layer,
  RefreshCodexProvider.layer,
  OpenCodexSignInPage.layer,
  ImportCodexProfile.layer,
  CatchCodexCallback.layer,
);

export const CodexSetup = CodexSetupNoDeps.pipe(Component.provide(CodexSetupLayers));

const CodexRuntimeMessage = UiSchema.TaggedEnum({ ToggledOpen: {} });

/** apps/web's CodexManagedRuntimeFields, folded under Runtime as its FoldedSettingsSection. */
export const CodexManagedRuntime = Html.component({
  name: "CodexManagedRuntime",
  props: Schema.Struct({
    environmentId: Schema.NullOr(EnvironmentId),
    instanceId: ProviderInstanceId,
    homePath: Schema.NullOr(Schema.String),
    shadowHomePath: Schema.NullOr(Schema.String),
    /** False until the server reports the instance's runtime paths. */
    pathsKnown: Schema.Boolean,
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: CodexRuntimeMessage,
  reads: { i18n: I18n },
  queries: {
    install: {
      query: LiveCodexInstall,
      args: ({ props }) => ({ environmentId: props.environmentId, instanceId: props.instanceId }),
      restore: false,
    },
  },
})
  .make({
    init: () => ({ open: false }),
    update: { ToggledOpen: ($) => $.evolve({ open: !$.model.open }) },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const install = h.queries.install;
      const executablePath = installOf(install)?.executablePath ?? "";
      const unavailable = m(msg({ context: "path cannot be read" })`Unavailable`);
      const pathInput = (label: string, value: string, placeholder: string) =>
        h.div.class("w-full sm:w-80").children(
          Input(h, { value, disabled: true })
            .attr("dir", "ltr")
            .attr("aria-label", label)
            .attr("title", value || undefined)
            .attr("placeholder", placeholder),
        );
      return h.section
        .attr("id", `provider-instance-${h.props.instanceId}-runtime`)
        .class("outline-none")
        .children(
          h.div.class("space-y-2.5").children(
            h.div.class("flex min-h-7 items-start justify-between gap-4 px-3 sm:px-4").children(
              h.h2.children(
                h.button
                  .attr("type", "button")
                  .attr("aria-expanded", model.open ? "true" : "false")
                  .class(
                    "flex min-h-7 items-center gap-2 rounded-md text-sm font-normal text-foreground/70 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  )
                  .on("click", CodexRuntimeMessage.ToggledOpen())
                  .children(
                    m(msg("Runtime")),
                    h.span
                      .attr("aria-hidden", "true")
                      .class(
                        "inline-flex shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                        model.open ? "rotate-90" : "",
                      )
                      .children(LucideIcon(h, ChevronRight, { size: 16 })),
                  ),
              ),
            ),
            model.open
              ? h.div.class("overflow-hidden rounded-2xl border bg-card").children(
                  Settings.Row(h, {
                    title: m(msg("Binary path")),
                    description: m(msg("Selected by T3 Code.")),
                    control: pathInput(
                      m(msg("Codex binary path")),
                      executablePath,
                      AsyncResult.isFailure(install)
                        ? m(msg("Could not read runtime path"))
                        : m(msg("Not installed")),
                    ),
                  }),
                  Settings.Row(h, {
                    title: m(msg("CODEX_HOME path")),
                    description: m(msg("Shared Codex config, sessions, and state.")),
                    control: pathInput(
                      m(msg("Codex home path")),
                      h.props.homePath ?? "",
                      unavailable,
                    ),
                  }),
                  Settings.Row(h, {
                    title: m(msg("Shadow home path")),
                    description: h.props.shadowHomePath
                      ? m(msg("Account-specific home sharing the Codex state above."))
                      : m(msg("This instance uses the shared Codex home directly.")),
                    control: pathInput(
                      m(msg("Codex shadow home path")),
                      h.props.shadowHomePath ?? "",
                      h.props.pathsKnown ? m(msg("Not used")) : unavailable,
                    ),
                  }),
                )
              : null,
          ),
        );
    },
  })
  .pipe(Component.provide(LiveCodexInstall.layer));
