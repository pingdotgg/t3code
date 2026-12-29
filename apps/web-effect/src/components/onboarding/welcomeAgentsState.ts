import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderAuthResponse,
  ProviderAuthState,
  ProviderInstallState,
} from "@t3tools/contracts/providerSetup";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProvider } from "@t3tools/contracts/server";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";

import * as OnboardingApi from "../../services/OnboardingApi.ts";
import { groupWelcomeAgents, setupCommand, welcomeAgentState } from "./welcomeLogic.ts";
import {
  isInstallRunning,
  openSetupAgent,
  ownInstallState,
  welcomeSetupStep,
  type WelcomeSetupStep,
} from "./welcomeSetupLogic.ts";

/** The computer being set up, as the parent Welcome page loads it. */
export const WelcomeAgentsEnvironment = Schema.Struct({
  label: Schema.String,
  os: Schema.String,
  cwd: Schema.String,
  providers: Schema.Array(ServerProvider),
  binaryPaths: Schema.Record(Schema.String, Schema.String),
  codexModes: Schema.Record(Schema.String, Schema.String),
  codexCliReady: Schema.Array(Schema.String),
  canManageProviders: Schema.Boolean,
  canOperateTerminal: Schema.Boolean,
});
export type WelcomeAgentsEnvironment = typeof WelcomeAgentsEnvironment.Type;

const Marks = Schema.Struct({
  /** The sign-in these marks belong to; a new one starts with none. */
  flowId: Schema.NullOr(Schema.String),
  opened: Schema.Boolean,
  copied: Schema.Boolean,
});

export const WelcomeAgentsModel = Schema.Struct({
  moreOpen: Schema.NullOr(Schema.Boolean),
  /** The agent whose install or sign-in command runs in the setup terminal. */
  terminalFor: Schema.NullOr(Schema.String),
  actionError: Schema.NullOr(Schema.String),
  /** The agents Set up and Set up all asked for, in order; the first that needs work is open. */
  queue: Schema.Array(ProviderInstanceId),
  /** Agents whose turn-on and install run now. */
  preparing: Schema.Array(Schema.String),
  /** What each agent's latest install start returned; rows show only the install started here. */
  installs: Schema.Record(Schema.String, ProviderInstallState),
  installErrors: Schema.Record(Schema.String, Schema.String),
  /** Each agent's install as the server reports it. */
  installLive: Schema.Record(Schema.String, ProviderInstallState),
  auth: Schema.Record(Schema.String, ProviderAuthState),
  /** Why an agent's sign-in state could not load; its sign-in waits for it. */
  authLoadErrors: Schema.Record(Schema.String, Schema.String),
  /** Agents whose sign-in already started for this Set up, or went to a terminal. */
  signInBegun: Schema.Array(Schema.String),
  startingSignIn: Schema.Array(Schema.String),
  signInErrors: Schema.Record(Schema.String, Schema.String),
  /** The sign-in method picked under Other ways to sign in. */
  methods: Schema.Record(Schema.String, Schema.String),
  marks: Schema.Record(Schema.String, Marks),
  /** A step's own failure, such as a code the provider refused. */
  stepErrors: Schema.Record(Schema.String, Schema.String),
  /** A sign-in page that could not open, which the user can copy instead. */
  unopened: Schema.Record(Schema.String, Schema.String),
  showCommand: Schema.Array(Schema.String),
  otherWaysOpen: Schema.Array(Schema.String),
  /** Agents with a code or credentials on the way to the provider. */
  sending: Schema.Array(Schema.String),
  codes: Schema.Record(Schema.String, Schema.String),
  credentials: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  copied: Schema.Array(Schema.String),
  /** Counts each agent's stopped sign-ins, so a start that answers after a stop is dropped. */
  attempts: Schema.Record(Schema.String, Schema.Number),
  /** A chat banner's Set up started once. */
  bannerStarted: Schema.Boolean,
});
export type WelcomeAgentsModel = typeof WelcomeAgentsModel.Type;

export const WelcomeAgentsMessage = UiSchema.TaggedEnum({
  ToggledMoreAgents: {},
  PressedSetUp: { instanceId: ProviderInstanceId },
  PressedSetUpAll: {},
  RequestedBannerSetUp: { instanceId: ProviderInstanceId },
  PressedCancel: { instanceId: ProviderInstanceId },
  PressedRetryInstall: { instanceId: ProviderInstanceId },
  ToggledShowCommand: { instanceId: ProviderInstanceId },
  StartedInstall: { instanceId: ProviderInstanceId, state: ProviderInstallState },
  FailedInstall: { instanceId: ProviderInstanceId, message: Schema.String },
  FinishedInstall: { instanceId: ProviderInstanceId },
  FailedTurnOn: { instanceId: ProviderInstanceId, message: Schema.String },
  FailedRunTerminal: { message: Schema.String },
  FinishedPrepare: { instanceId: ProviderInstanceId },
  ReceivedInstallState: { instanceId: ProviderInstanceId, state: ProviderInstallState },
  ReceivedAuthState: { instanceId: ProviderInstanceId, state: ProviderAuthState },
  FailedLoadAuthState: { instanceId: ProviderInstanceId, message: Schema.String },
  PressedRetryAuthState: { instanceId: ProviderInstanceId },
  ReachedSignInStep: { instanceId: ProviderInstanceId },
  FinishedAgents: { instanceIds: Schema.Array(ProviderInstanceId) },
  SucceededStartSignIn: {
    instanceId: ProviderInstanceId,
    attempt: Schema.Number,
    state: ProviderAuthState,
  },
  FailedStartSignIn: {
    instanceId: ProviderInstanceId,
    attempt: Schema.Number,
    message: Schema.String,
  },
  PressedStartAgain: { instanceId: ProviderInstanceId },
  ToggledOtherWays: { instanceId: ProviderInstanceId },
  PickedSignInMethod: { instanceId: ProviderInstanceId, methodId: Schema.String },
  PressedUseTerminal: { instanceId: ProviderInstanceId },
  PressedOpenPage: { instanceId: ProviderInstanceId, url: Schema.String },
  OpenedPage: { instanceId: ProviderInstanceId, opened: Schema.Boolean, url: Schema.String },
  PressedCopyText: {
    instanceId: ProviderInstanceId,
    text: Schema.String,
    mark: Schema.Literals(["opened", "copied"]),
  },
  CopiedText: { instanceId: ProviderInstanceId },
  ResetCopied: { instanceId: ProviderInstanceId },
  FailedCopyText: { instanceId: ProviderInstanceId, code: Schema.Boolean },
  ChangedCode: { instanceId: ProviderInstanceId, value: Schema.Redacted(Schema.String) },
  SubmittedCode: { instanceId: ProviderInstanceId },
  ChangedCredential: {
    instanceId: ProviderInstanceId,
    name: Schema.String,
    value: Schema.Redacted(Schema.String),
  },
  SubmittedCredentials: { instanceId: ProviderInstanceId },
  /** No keychain on the computer: whether the provider may save the sign-in in a plain file. */
  ChosePlaintextStorage: { instanceId: ProviderInstanceId, allow: Schema.Boolean },
  SucceededSendSignIn: { instanceId: ProviderInstanceId },
  FailedSendSignIn: { instanceId: ProviderInstanceId, message: Schema.String },
  StoppedSignIn: { instanceId: ProviderInstanceId, openTerminal: Schema.Boolean },
  FailedStopSignIn: { instanceId: ProviderInstanceId, message: Schema.String },
  PressedTurnOn: { instanceId: ProviderInstanceId },
  PressedRunTerminal: { instanceId: ProviderInstanceId },
  SucceededRunTerminal: { instanceId: ProviderInstanceId },
  RequestedCloseTerminal: {},
  PressedRecheck: {},
  /** One agent's settings, as apps/web's per-agent Settings link. */
  PressedOpenSettings: { instanceId: ProviderInstanceId },
  PressedBrowseAcp: {},
});
export type WelcomeAgentsMessage = typeof WelcomeAgentsMessage.Type;

/** The computer a command acts on; null is the app root's, the primary. */
const Environment = Schema.NullOr(EnvironmentId);

const apiFor = (environmentId: EnvironmentId | null) =>
  Effect.flatMap(OnboardingApi.forEnvironment, (apiIn) => apiIn(environmentId));

const errorText = OnboardingApi.onboardingErrorText;

// How long Set up waits for the agent's status to show a finished step before it stops.
const STEP_SETTLE_TIMEOUT = Duration.seconds(45);

/**
 * apps/web's useWelcomeSetup `prepare`: turns the agent on and installs it, one step a pass,
 * reporting each install it starts. A step the status does not move past in time ends the run.
 * Cancel interrupts it by its group.
 */
export class PrepareAgent extends Command.Service<PrepareAgent>()("onboarding/PrepareAgent", {
  args: {
    environmentId: Environment,
    instanceId: ProviderInstanceId,
    setupModeLocked: Schema.Boolean,
  },
  success: WelcomeAgentsMessage,
  stream: true,
  group: ["instanceId"],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId, instanceId, setupModeLocked }) =>
          Stream.callback<WelcomeAgentsMessage>((queue) => {
            const emit = (message: WelcomeAgentsMessage) => Queue.offer(queue, message);
            return Effect.gen(function* () {
              const api = yield* apiIn(environmentId);
              const stepIn = (welcome: OnboardingApi.WelcomeEnvironment) => {
                const provider = welcome.providers.find(
                  (candidate) => candidate.instanceId === instanceId,
                );
                return provider === undefined
                  ? null
                  : welcomeSetupStep(provider, welcome.codexModes[instanceId], setupModeLocked);
              };
              const nextStep = (done: (step: WelcomeSetupStep) => boolean) =>
                api.welcomeUpdates.pipe(
                  Stream.map(stepIn),
                  Stream.filter((step): step is WelcomeSetupStep => step !== null && done(step)),
                  Stream.runHead,
                  Effect.map(Option.getOrNull),
                );
              let step = yield* nextStep((candidate) => candidate !== "wait");
              for (let pass = 0; step !== null && pass < 4; pass += 1) {
                if (step === "turnOn") {
                  const turnedOn = yield* api.setUpProvider(instanceId).pipe(
                    Effect.as(true),
                    Effect.catch((error) =>
                      Effect.as(
                        emit(
                          WelcomeAgentsMessage.FailedTurnOn({
                            instanceId,
                            message: errorText(error),
                          }),
                        ),
                        false,
                      ),
                    ),
                  );
                  if (!turnedOn) break;
                } else if (step === "install") {
                  const installed = yield* install(api, instanceId, emit);
                  if (!installed) break;
                  yield* api.refreshProviders.pipe(Effect.ignore);
                } else {
                  break;
                }
                const previous = step;
                // The first status after a step can still be the old one, so wait for it to change.
                step = yield* nextStep(
                  (candidate) => candidate !== "wait" && candidate !== previous,
                ).pipe(Effect.timeoutOption(STEP_SETTLE_TIMEOUT), Effect.map(Option.getOrNull));
              }
            }).pipe(
              Effect.ignore,
              Effect.andThen(emit(WelcomeAgentsMessage.FinishedPrepare({ instanceId }))),
              Effect.andThen(Queue.end(queue)),
            );
          }),
    ),
  );
}

/** Starts the install and waits for this start's operation to end; true when it installed. */
const install = Effect.fn("WelcomeAgents.install")(function* (
  api: OnboardingApi.OnboardingApi["Service"],
  instanceId: ProviderInstanceId,
  emit: (message: WelcomeAgentsMessage) => Effect.Effect<boolean>,
) {
  const started = yield* api.startInstall(instanceId).pipe(Effect.result);
  if (started._tag === "Failure") {
    yield* emit(
      WelcomeAgentsMessage.FailedInstall({ instanceId, message: errorText(started.failure) }),
    );
    return false;
  }
  const state = started.success;
  yield* emit(WelcomeAgentsMessage.StartedInstall({ instanceId, state }));
  // Start can answer with a finished state, when there was nothing to run.
  let seen = false;
  const outcome = !isInstallRunning(state)
    ? state.phase === "succeeded" || state.phase === "idle"
    : yield* api.installUpdates(instanceId).pipe(
        Stream.map((current): boolean | null => {
          if (current.operationId === state.operationId) {
            seen = true;
            const own = ownInstallState(state, current);
            return isInstallRunning(own) ? null : own.phase === "succeeded" || own.phase === "idle";
          }
          // Antigravity's stream goes back to its managed runtime once this operation ends.
          return seen ? true : null;
        }),
        Stream.filter((outcome): outcome is boolean => outcome !== null),
        Stream.runHead,
        Effect.map(Option.getOrElse(() => false)),
        Effect.orElseSucceed(() => false),
      );
  if (outcome) yield* emit(WelcomeAgentsMessage.FinishedInstall({ instanceId }));
  return outcome;
});

export class CancelInstall extends Command.Service<CancelInstall>()("onboarding/CancelInstall", {
  args: { environmentId: Environment, instanceId: ProviderInstanceId, operationId: Schema.String },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId, instanceId, operationId }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            api.cancelInstall({ instanceId, operationId }).pipe(Effect.ignore),
          ).pipe(Effect.as(Component.noop)),
    ),
  );
}

export class StartSignIn extends Command.Service<StartSignIn>()("onboarding/StartSignIn", {
  args: {
    environmentId: Environment,
    instanceId: ProviderInstanceId,
    methodId: Schema.NullOr(Schema.String),
    attempt: Schema.Number,
    /** A sign-in still running stops first, since a new start would only return it. */
    stopFlowId: Schema.NullOr(Schema.String),
  },
  success: WelcomeAgentsMessage,
  group: ["instanceId"],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId, instanceId, methodId, attempt, stopFlowId }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            (stopFlowId === null
              ? Effect.void
              : api.cancelAuth({ instanceId, flowId: stopFlowId })
            ).pipe(
              Effect.andThen(api.startAuth({ instanceId, methodId })),
              Effect.match({
                onSuccess: (state) =>
                  WelcomeAgentsMessage.SucceededStartSignIn({ instanceId, attempt, state }),
                onFailure: (error) =>
                  WelcomeAgentsMessage.FailedStartSignIn({
                    instanceId,
                    attempt,
                    message: errorText(error),
                  }),
              }),
            ),
          ),
    ),
  );
}

export class StopSignIn extends Command.Service<StopSignIn>()("onboarding/StopSignIn", {
  args: {
    environmentId: Environment,
    instanceId: ProviderInstanceId,
    flowId: Schema.String,
    /** Hands the sign-in to a terminal once nothing runs in the app. */
    openTerminal: Schema.Boolean,
  },
  success: WelcomeAgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId, instanceId, flowId, openTerminal }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            api.cancelAuth({ instanceId, flowId }).pipe(
              Effect.match({
                onSuccess: () => WelcomeAgentsMessage.StoppedSignIn({ instanceId, openTerminal }),
                onFailure: (error) =>
                  WelcomeAgentsMessage.FailedStopSignIn({ instanceId, message: errorText(error) }),
              }),
            ),
          ),
    ),
  );
}

const SignInAnswer = Schema.Union([
  Schema.TaggedStruct("Complete", { code: Schema.Redacted(Schema.String) }),
  Schema.TaggedStruct("Respond", {
    interactionId: Schema.String,
    response: Schema.Redacted(ProviderAuthResponse),
  }),
]);
export type SignInAnswer = typeof SignInAnswer.Type;

/** Answers the sign-in: a pasted code, credentials, or consent to open the page. */
export class SendSignIn extends Command.Service<SendSignIn>()("onboarding/SendSignIn", {
  args: {
    environmentId: Environment,
    instanceId: ProviderInstanceId,
    flowId: Schema.String,
    answer: SignInAnswer,
  },
  success: WelcomeAgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId, instanceId, flowId, answer }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            (answer._tag === "Complete"
              ? api.completeAuth({ instanceId, flowId, callbackUrl: Redacted.value(answer.code) })
              : api.respondAuth({
                  instanceId,
                  flowId,
                  interactionId: answer.interactionId,
                  response: Redacted.value(answer.response),
                })
            ).pipe(
              Effect.match({
                onSuccess: () => WelcomeAgentsMessage.SucceededSendSignIn({ instanceId }),
                onFailure: (error) =>
                  WelcomeAgentsMessage.FailedSendSignIn({ instanceId, message: errorText(error) }),
              }),
            ),
          ),
    ),
  );
}

export class OpenSignInPage extends Command.Service<OpenSignInPage>()("onboarding/OpenSignInPage", {
  args: { environmentId: Environment, instanceId: ProviderInstanceId, url: Schema.String },
  success: WelcomeAgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId, instanceId, url }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            Effect.map(api.openSignInPage(url), (opened) =>
              WelcomeAgentsMessage.OpenedPage({ instanceId, opened, url }),
            ),
          ),
    ),
  );
}

export const CopySignInText = Command.make(
  "onboarding/CopySignInText",
  { args: { instanceId: ProviderInstanceId, text: Schema.String, code: Schema.Boolean } },
  ({ instanceId, text, code }) =>
    Effect.tryPromise({
      try: () => navigator.clipboard.writeText(text),
      catch: () => "clipboard",
    }).pipe(
      Effect.match({
        onSuccess: () => WelcomeAgentsMessage.CopiedText({ instanceId }),
        onFailure: () => WelcomeAgentsMessage.FailedCopyText({ instanceId, code }),
      }),
    ),
);

/** Clears a copy's check mark after a moment. */
export const WaitAfterCopy = Command.make(
  "onboarding/WaitAfterCopy",
  { args: { instanceId: ProviderInstanceId }, group: ["instanceId"], mode: "switch" },
  ({ instanceId }) =>
    Effect.as(
      Effect.sleep(Duration.millis(1500)),
      WelcomeAgentsMessage.ResetCopied({ instanceId }),
    ),
);

export class TurnOnAgent extends Command.Service<TurnOnAgent>()("onboarding/TurnOnAgent", {
  args: { environmentId: Environment, instanceId: ProviderInstanceId },
  success: WelcomeAgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId, instanceId }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            api.turnOnProvider(instanceId).pipe(
              Effect.as(WelcomeAgentsMessage.PressedRecheck()),
              Effect.catch((error) =>
                Effect.succeed(
                  WelcomeAgentsMessage.FailedTurnOn({ instanceId, message: errorText(error) }),
                ),
              ),
            ),
          ),
    ),
  );
}

export class RunSetupTerminal extends Command.Service<RunSetupTerminal>()(
  "onboarding/RunSetupTerminal",
  {
    args: {
      environmentId: Environment,
      instanceId: ProviderInstanceId,
      cwd: Schema.String,
      command: Schema.String,
    },
    success: WelcomeAgentsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId, instanceId, cwd, command }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            api.runSetupCommand({ cwd, command }).pipe(
              Effect.match({
                onSuccess: () => WelcomeAgentsMessage.SucceededRunTerminal({ instanceId }),
                onFailure: (error) =>
                  WelcomeAgentsMessage.FailedRunTerminal({ message: errorText(error) }),
              }),
            ),
          ),
    ),
  );
}

export const installUpdates = (
  environmentId: EnvironmentId | null,
  instanceId: ProviderInstanceId,
) =>
  Stream.unwrap(
    Effect.map(apiFor(environmentId), (api) =>
      api.installUpdates(instanceId).pipe(
        Stream.map((state) => WelcomeAgentsMessage.ReceivedInstallState({ instanceId, state })),
        Stream.catch(() => Stream.empty),
      ),
    ),
  );

export const authUpdates = (environmentId: EnvironmentId | null, instanceId: ProviderInstanceId) =>
  Stream.unwrap(
    Effect.map(apiFor(environmentId), (api) =>
      api.authUpdates(instanceId).pipe(
        Stream.map((state) => WelcomeAgentsMessage.ReceivedAuthState({ instanceId, state })),
        Stream.catch((error) =>
          Stream.make(
            WelcomeAgentsMessage.FailedLoadAuthState({ instanceId, message: errorText(error) }),
          ),
        ),
      ),
    ),
  );

/** What the page derives from the computer's agents and the Set up queue. */
export function deriveAgents(
  environment: WelcomeAgentsEnvironment | null,
  queue: ReadonlyArray<ProviderInstanceId>,
) {
  const providers = environment?.providers ?? [];
  const os = environment?.os ?? "darwin";
  const binaryPaths = environment?.binaryPaths ?? {};
  const codexModes = environment?.codexModes ?? {};
  // apps/web: Set up keeps a ChatGPT connection's mode unless it can move to the Codex CLI.
  const setupModeLocked = (provider: ServerProvider) =>
    environment?.codexCliReady.includes(provider.instanceId) !== true;
  const terminalCommand = (provider: ServerProvider) => setupCommand(provider, os, binaryPaths);
  const stepOf = (provider: ServerProvider): WelcomeSetupStep => {
    const step = welcomeSetupStep(
      provider,
      codexModes[provider.instanceId],
      setupModeLocked(provider),
    );
    // With no sign-in command to type, such as Antigravity on an older server, Settings signs in.
    return step === "terminalSignIn" && terminalCommand(provider) === null ? "done" : step;
  };
  // Other rows keep their instance's mode; only a guided row's Set up changes it.
  const terminalStepOf = (provider: ServerProvider) => {
    const step = welcomeSetupStep(provider, codexModes[provider.instanceId], true);
    return (step === "terminalInstall" || step === "terminalSignIn") &&
      terminalCommand(provider) !== null
      ? step
      : null;
  };
  const guided = groupWelcomeAgents(providers).guided;
  const toSetUp = guided.filter((provider) => stepOf(provider) !== "done");
  const needsWork = (instanceId: ProviderInstanceId) =>
    toSetUp.some((provider) => provider.instanceId === instanceId);
  const openId = openSetupAgent(queue, needsWork);
  return {
    guided,
    toSetUp,
    openId,
    stepOf,
    terminalStepOf,
    terminalCommand,
    setupModeLocked,
    needsWork,
    stateOf: welcomeAgentState,
    canSetUp: environment !== null && environment.canManageProviders,
  };
}
